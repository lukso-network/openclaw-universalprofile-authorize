#!/usr/bin/env node

/**
 * cross-chain-deploy-data.js
 *
 * Retrieves the LSP23 deployment data of an EXISTING Universal Profile,
 * enabling cross-chain redeployment at the same address.
 *
 * A profile keeps the LSP23 factory it was created with, forever: its address
 * depends on that factory. The factory and the exact deployment calldata are
 * read from the profile's original `DeployedERC1167Proxies` event (both the V1
 * and V2 factories are queried; the log's `address` is the factory) and stored
 * write-once in the skill's config. A stored record always wins; a "current
 * default" factory is never substituted. A legacy record without a factory is V1.
 *
 * Usage:
 *   node cross-chain-deploy-data.js <upAddress> [--chain lukso|lukso-testnet] [--verify] [--json]
 *
 * The --verify flag checks every target chain (LUKSO, Base, Ethereum): the
 * profile's own factory, implementations and post-deployment module must exist,
 * and if code already exists at the profile address it must pass the adoption
 * check (byte-exact primary init calldata + `pendingOwner() == 0`).
 */

import { ethers } from 'ethers';
import { LSP23 } from '../lib/constants.js';
import { loadConfig, getDeploymentRecord, saveDeploymentRecord } from '../lib/config.js';

// ── Constants ──────────────────────────────────────────────────────

/** LSP23 factory V1: existing profiles only. */
const LSP23_FACTORY_V1 = LSP23.FACTORY_V1;
/** LSP23 factory V2: new profiles. */
const LSP23_FACTORY_V2 = LSP23.FACTORY_V2;
/** @deprecated V1 address, kept for backwards compatibility. Use the profile's stored factory. */
const LSP23_FACTORY = LSP23_FACTORY_V1;

const LSP23_FACTORIES = [LSP23_FACTORY_V1, LSP23_FACTORY_V2];

const EVENTS = {
  DeployedERC1167Proxies: LSP23.DEPLOYED_ERC1167_PROXIES_TOPIC,
  DeployedContracts: '0x1ea27dabd8fd1508e844ab51c2fd3d9081f2684346857f9187da6d4a1aa7d3e6',
};

const DEPLOY_SELECTOR = '0x6a66a753'; // deployERC1167Proxies

const PRIMARY_INIT = 'tuple(bytes32 salt, uint256 fundingAmount, address implementationContract, bytes initializationCalldata)';
const SECONDARY_INIT = 'tuple(uint256 fundingAmount, address implementationContract, bytes initializationCalldata, bool addPrimaryContractAddress, bytes extraInitializationParams)';

const LSP23_INTERFACE = new ethers.Interface([
  `event DeployedERC1167Proxies(address indexed primaryContract, address indexed secondaryContract, ${PRIMARY_INIT} primaryContractDeploymentInit, ${SECONDARY_INIT} secondaryContractDeploymentInit, address postDeploymentModule, bytes postDeploymentModuleCalldata)`,
  `function deployERC1167Proxies(${PRIMARY_INIT} primaryContractDeploymentInit, ${SECONDARY_INIT} secondaryContractDeploymentInit, address postDeploymentModule, bytes postDeploymentModuleCalldata) payable returns (address, address)`,
]);

const PENDING_OWNER_ABI = ['function pendingOwner() view returns (address)'];

/** Canonical primary init calldata: initialize(<UniversalProfileInitPostDeploymentModule>) */
const CANONICAL_PRIMARY_INIT_CALLDATA = new ethers.Interface([
  'function initialize(address initialOwner)',
]).encodeFunctionData('initialize', [LSP23.UP_INIT_POST_DEPLOYMENT_MODULE]);

// ERC1167 minimal proxy creation code (OpenZeppelin Clones), split around the implementation
const ERC1167_PREFIX = '0x3d602d80600a3d3981f3363d3d373d3d3d363d73';
const ERC1167_SUFFIX = '5af43d82803e903d91602b57fd5bf3';

const RPCS = {
  lukso: 'https://rpc.mainnet.lukso.network',
  'lukso-testnet': 'https://rpc.testnet.lukso.network',
  base: 'https://mainnet.base.org',
  ethereum: 'https://eth.llamarpc.com',
};

const CHAIN_IDS = { lukso: 42, 'lukso-testnet': 4201, base: 8453, ethereum: 1 };

// ── Pure helpers ───────────────────────────────────────────────────

const sameAddress = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const sameBytes = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * Return the version of a known LSP23 factory, or throw.
 */
function getFactoryVersion(factoryAddress) {
  if (sameAddress(factoryAddress, LSP23_FACTORY_V1)) return 'v1';
  if (sameAddress(factoryAddress, LSP23_FACTORY_V2)) return 'v2';
  throw new Error(`Unknown LSP23 factory: ${factoryAddress}`);
}

/**
 * Compute the primary proxy salt exactly like the given factory does.
 * V2 commits to the primary initialization calldata, V1 does not.
 */
function computePrimaryProxySalt(factoryAddress, params) {
  const { primaryContractDeploymentInit: p, secondaryContractDeploymentInit: s } = params;
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const tail = [
    s.implementationContract,
    s.initializationCalldata,
    s.addPrimaryContractAddress,
    s.extraInitializationParams,
    params.postDeploymentModule,
    params.postDeploymentModuleCalldata,
  ];
  const tailTypes = ['address', 'bytes', 'bool', 'bytes', 'address', 'bytes'];

  if (getFactoryVersion(factoryAddress) === 'v2') {
    return ethers.keccak256(coder.encode(['bytes32', 'bytes', ...tailTypes], [p.salt, p.initializationCalldata, ...tail]));
  }
  return ethers.keccak256(coder.encode(['bytes32', ...tailTypes], [p.salt, ...tail]));
}

function predictERC1167Address(implementation, salt, deployer) {
  const initCode = ERC1167_PREFIX + implementation.slice(2).toLowerCase() + ERC1167_SUFFIX;
  return ethers.getCreate2Address(deployer, salt, ethers.keccak256(initCode));
}

/**
 * Compute the UP (primary) and Key Manager (secondary) addresses that the given
 * factory deploys for the given deployERC1167Proxies parameters.
 */
function computeERC1167Addresses(factoryAddress, params) {
  const upAddress = predictERC1167Address(
    params.primaryContractDeploymentInit.implementationContract,
    computePrimaryProxySalt(factoryAddress, params),
    factoryAddress
  );
  const keyManagerAddress = predictERC1167Address(
    params.secondaryContractDeploymentInit.implementationContract,
    ethers.keccak256(ethers.solidityPacked(['address'], [upAddress])),
    factoryAddress
  );
  return { upAddress, keyManagerAddress };
}

function toParams(primary, secondary, postDeploymentModule, postDeploymentModuleCalldata) {
  return {
    primaryContractDeploymentInit: {
      salt: primary.salt,
      fundingAmount: BigInt(primary.fundingAmount),
      implementationContract: ethers.getAddress(primary.implementationContract),
      initializationCalldata: ethers.hexlify(primary.initializationCalldata),
    },
    secondaryContractDeploymentInit: {
      fundingAmount: BigInt(secondary.fundingAmount),
      implementationContract: ethers.getAddress(secondary.implementationContract),
      initializationCalldata: ethers.hexlify(secondary.initializationCalldata),
      addPrimaryContractAddress: secondary.addPrimaryContractAddress,
      extraInitializationParams: ethers.hexlify(secondary.extraInitializationParams),
    },
    postDeploymentModule: ethers.getAddress(postDeploymentModule),
    postDeploymentModuleCalldata: ethers.hexlify(postDeploymentModuleCalldata),
  };
}

function encodeDeploymentCalldata(params) {
  return LSP23_INTERFACE.encodeFunctionData('deployERC1167Proxies', [
    params.primaryContractDeploymentInit,
    params.secondaryContractDeploymentInit,
    params.postDeploymentModule,
    params.postDeploymentModuleCalldata,
  ]);
}

function decodeDeploymentCalldata(calldata) {
  if (!calldata?.toLowerCase().startsWith(DEPLOY_SELECTOR)) {
    throw new Error(`Deployment calldata is not a deployERC1167Proxies call (expected selector ${DEPLOY_SELECTOR})`);
  }
  const [primary, secondary, module, moduleCalldata] = LSP23_INTERFACE.decodeFunctionData('deployERC1167Proxies', calldata);
  return toParams(primary, secondary, module, moduleCalldata);
}

/** msg.value required by the factory: primary + secondary funding (else InvalidValueSum). */
function deploymentValue(params) {
  return params.primaryContractDeploymentInit.fundingAmount + params.secondaryContractDeploymentInit.fundingAmount;
}

/**
 * Decode a DeployedERC1167Proxies log. The factory is the log's `address`.
 */
function decodeDeploymentLog(log) {
  const factoryAddress = ethers.getAddress(log.address);
  getFactoryVersion(factoryAddress); // throws for unknown emitters
  const parsed = LSP23_INTERFACE.parseLog({ topics: log.topics, data: log.data });
  if (!parsed || parsed.name !== 'DeployedERC1167Proxies') {
    throw new Error('Log is not a DeployedERC1167Proxies event');
  }
  return {
    factoryAddress,
    upAddress: ethers.getAddress(parsed.args.primaryContract),
    keyManagerAddress: ethers.getAddress(parsed.args.secondaryContract),
    params: toParams(
      parsed.args.primaryContractDeploymentInit,
      parsed.args.secondaryContractDeploymentInit,
      parsed.args.postDeploymentModule,
      parsed.args.postDeploymentModuleCalldata
    ),
  };
}

/**
 * Build a deployment record (factory + exact calldata) from the original event.
 * The addresses recomputed with that factory must match the event.
 */
function buildDeploymentRecord(log, meta = {}) {
  const decoded = decodeDeploymentLog(log);
  const computed = computeERC1167Addresses(decoded.factoryAddress, decoded.params);
  if (!sameAddress(computed.upAddress, decoded.upAddress) || !sameAddress(computed.keyManagerAddress, decoded.keyManagerAddress)) {
    throw new Error(
      `Deployment event does not reproduce ${decoded.upAddress} with factory ${decoded.factoryAddress}. Refusing to use it.`
    );
  }
  return {
    upAddress: decoded.upAddress,
    keyManagerAddress: decoded.keyManagerAddress,
    factoryAddress: decoded.factoryAddress,
    calldata: encodeDeploymentCalldata(decoded.params),
    value: deploymentValue(decoded.params).toString(),
    ...(meta.sourceChainId !== undefined && { sourceChainId: meta.sourceChainId }),
    txHash: log.transactionHash,
    blockNumber: typeof log.blockNumber === 'string' ? parseInt(log.blockNumber, 16) : log.blockNumber,
  };
}

/**
 * Resolve a stored deployment record for use. Never rewrites the record.
 * A missing factory (legacy record) means V1, derived here at read time.
 * Throws if the factory + calldata do not reproduce the stored addresses.
 */
function resolveDeploymentRecord(record) {
  if (!record?.upAddress || !record.calldata) {
    throw new Error('Deployment record requires upAddress and calldata');
  }
  const factoryAddress = ethers.getAddress(record.factoryAddress || LSP23_FACTORY_V1);
  const factoryVersion = getFactoryVersion(factoryAddress);
  const params = decodeDeploymentCalldata(record.calldata);
  const computed = computeERC1167Addresses(factoryAddress, params);

  if (!sameAddress(computed.upAddress, record.upAddress)) {
    throw new Error(
      `Stored deployment data with factory ${factoryAddress} produces ${computed.upAddress}, not ${record.upAddress}. Refusing to use it.`
    );
  }
  if (record.keyManagerAddress && !sameAddress(computed.keyManagerAddress, record.keyManagerAddress)) {
    throw new Error(
      `Stored deployment data with factory ${factoryAddress} produces Key Manager ${computed.keyManagerAddress}, not ${record.keyManagerAddress}.`
    );
  }

  const value = deploymentValue(params);
  if (record.value !== undefined && BigInt(record.value) !== value) {
    throw new Error(`Stored value ${record.value} does not match the calldata funding amounts (${value}).`);
  }

  return {
    ...record,
    upAddress: computed.upAddress,
    keyManagerAddress: computed.keyManagerAddress,
    factoryAddress,
    factoryVersion,
    factorySource: record.factoryAddress ? 'record' : 'legacy-record-v1',
    value: value.toString(),
    params,
  };
}

/**
 * Contracts that must exist on a target chain to replay this deployment:
 * the profile's own factory, implementations and post-deployment module.
 */
function getRequiredContracts(resolved) {
  return {
    LSP23LinkedContractsFactory: resolved.factoryAddress,
    PrimaryImplementation: resolved.params.primaryContractDeploymentInit.implementationContract,
    SecondaryImplementation: resolved.params.secondaryContractDeploymentInit.implementationContract,
    PostDeploymentModule: resolved.params.postDeploymentModule,
  };
}

// ── Chain access ───────────────────────────────────────────────────

function getProvider(chainOrProvider) {
  if (typeof chainOrProvider !== 'string') return chainOrProvider;
  const rpcUrl = RPCS[chainOrProvider];
  if (!rpcUrl) throw new Error(`Unknown chain: ${chainOrProvider}`);
  // Static network: no endless network-detection retries when an RPC is down
  const network = ethers.Network.from(CHAIN_IDS[chainOrProvider]);
  return new ethers.JsonRpcProvider(rpcUrl, network, { staticNetwork: network });
}

/**
 * Find the DeployedERC1167Proxies logs of a UP on BOTH LSP23 factories.
 */
async function findDeploymentLogs(upAddress, provider) {
  return provider.getLogs({
    address: LSP23_FACTORIES,
    topics: [EVENTS.DeployedERC1167Proxies, ethers.zeroPadValue(upAddress, 32)],
    fromBlock: 0,
    toBlock: 'latest',
  });
}

/**
 * Find the original deployment of a UP and return its deployment record, or null.
 */
async function findDeploymentRecord(upAddress, provider, meta = {}) {
  const logs = await findDeploymentLogs(upAddress, provider);
  if (logs.length > 1) {
    throw new Error(`Found ${logs.length} LSP23 deployment events for ${upAddress}. Refusing to guess.`);
  }
  if (logs.length === 1) return buildDeploymentRecord(logs[0], meta);

  const fullDeployments = await provider.getLogs({
    address: LSP23_FACTORIES,
    topics: [EVENTS.DeployedContracts, ethers.zeroPadValue(upAddress, 32)],
    fromBlock: 0,
    toBlock: 'latest',
  });
  if (fullDeployments.length > 0) {
    throw new Error(
      `${upAddress} was deployed with LSP23 deployContracts (not ERC1167 proxies). Cross-chain replay is not supported by this command.`
    );
  }
  return null;
}

/**
 * Check which contracts required for the deployment exist on a chain.
 */
async function verifyBaseContracts(provider, chainName, resolved) {
  const results = {};
  let allPresent = true;

  for (const [name, address] of Object.entries(getRequiredContracts(resolved))) {
    const code = await provider.getCode(address);
    const present = code !== '0x' && code.length > 2;
    const byteSize = present ? (code.length - 2) / 2 : 0;
    results[name] = { address, present, byteSize };
    if (!present) allPresent = false;
  }

  return { chain: chainName, allPresent, contracts: results };
}

function takenMessage(resolved, chainName, reason) {
  return (
    `The address ${resolved.upAddress} is already taken on ${chainName} by a deployment that ` +
    `does not match (or could not be verified to match) your profile: ${reason}. ` +
    `Do not use this address on ${chainName}.`
  );
}

/**
 * Adoption check for code that already exists at the profile address on a target chain.
 * Requires the target's DeployedERC1167Proxies event to come from the profile's factory,
 * with a primary initialization calldata byte-identical to both the canonical
 * initialize(<PostDeploymentModule>) and the source deployment, and pendingOwner() == 0.
 * Anything else (including RPC failures) is "taken".
 */
async function checkAdoption(resolved, provider) {
  let logs;
  try {
    logs = await findDeploymentLogs(resolved.upAddress, provider);
  } catch (err) {
    return { ok: false, reason: `its deployment event could not be read (${err.shortMessage || err.message})` };
  }
  if (logs.length !== 1) {
    return { ok: false, reason: `expected exactly one LSP23 deployment event, found ${logs.length}` };
  }

  let target;
  try {
    target = decodeDeploymentLog(logs[0]);
  } catch (err) {
    return { ok: false, reason: `its deployment event could not be decoded (${err.message})` };
  }

  if (!sameAddress(target.factoryAddress, resolved.factoryAddress)) {
    return { ok: false, reason: `it was deployed by factory ${target.factoryAddress}, not ${resolved.factoryAddress}` };
  }
  if (!sameAddress(target.keyManagerAddress, resolved.keyManagerAddress)) {
    return { ok: false, reason: `its Key Manager is ${target.keyManagerAddress}, not ${resolved.keyManagerAddress}` };
  }

  const targetInit = target.params.primaryContractDeploymentInit.initializationCalldata;
  if (!sameBytes(targetInit, CANONICAL_PRIMARY_INIT_CALLDATA)) {
    return { ok: false, reason: 'its primary initialization calldata is not initialize(<UniversalProfileInitPostDeploymentModule>)' };
  }
  if (!sameBytes(targetInit, resolved.params.primaryContractDeploymentInit.initializationCalldata)) {
    return { ok: false, reason: 'its primary initialization calldata differs from your profile\'s original deployment' };
  }

  let pendingOwner;
  try {
    pendingOwner = await new ethers.Contract(resolved.upAddress, PENDING_OWNER_ABI, provider).pendingOwner();
  } catch (err) {
    return { ok: false, reason: `pendingOwner() could not be read (${err.shortMessage || err.message})` };
  }
  if (!sameAddress(pendingOwner, ethers.ZeroAddress)) {
    return { ok: false, reason: `it has a pending owner (${pendingOwner})` };
  }

  return { ok: true };
}

/**
 * Check a target chain for a cross-chain deployment of a resolved record.
 * status: 'deployable' | 'missing-contracts' | 'already-deployed' | 'taken'
 * (getCrossChainDeployData adds 'unverified' when the chain cannot be checked)
 */
async function checkTargetChain(resolved, provider, chainName) {
  const base = await verifyBaseContracts(provider, chainName, resolved);
  const upCode = await provider.getCode(resolved.upAddress);
  const kmCode = await provider.getCode(resolved.keyManagerAddress);

  if (upCode === '0x' && kmCode === '0x') {
    if (base.allPresent) {
      return { ...base, status: 'deployable', message: `Ready to deploy on ${chainName}.` };
    }
    const factoryMissing = !base.contracts.LSP23LinkedContractsFactory.present;
    return {
      ...base,
      status: 'missing-contracts',
      message: factoryMissing && resolved.factoryVersion === 'v2'
        ? `The LSP23 factory V2 is not deployed on ${chainName} yet. Anyone can deploy it at the same address ` +
          '(see packages/lsp23-contracts/README.md in lukso-network/lsp-smart-contracts). Do not use V1 instead.'
        : `Required contracts are missing on ${chainName}.`,
    };
  }

  const adoption = await checkAdoption(resolved, provider);
  if (adoption.ok) {
    return {
      ...base,
      status: 'already-deployed',
      message: `Your profile is already deployed on ${chainName} with matching initialization. Nothing to send.`,
    };
  }
  return { ...base, status: 'taken', reason: adoption.reason, message: takenMessage(resolved, chainName, adoption.reason) };
}

/**
 * Full retrieval: stored record (wins) or original event + optional verification.
 *
 * @param {string} upAddress
 * @param {Object} [options]
 * @param {string} [options.chain='lukso'] - Source chain
 * @param {boolean} [options.verify] - Verify target chains
 * @param {Object} [options.storedRecord] - Record from the skill's saved state
 * @param {Object} [options.provider] - Source chain provider (tests)
 * @param {Object} [options.targetProviders] - { chainName: provider } (tests)
 */
async function getCrossChainDeployData(upAddress, options = {}) {
  const chain = options.chain || 'lukso';
  const provider = options.provider || getProvider(chain);

  let record = options.storedRecord || null;
  let source = 'stored';
  let eventCheck = 'matched';

  let onChain = null;
  try {
    onChain = await findDeploymentRecord(upAddress, provider, { sourceChainId: CHAIN_IDS[chain] });
  } catch (err) {
    // RPC failures (ethers errors carry a `code`) do not block a stored record,
    // which is self-verified below. Any other error (mismatch, ambiguity) does.
    if (!record || !err?.code) throw err;
    eventCheck = `unavailable (${err.shortMessage || err.message})`;
  }

  if (record) {
    const stored = resolveDeploymentRecord(record);
    if (!onChain && eventCheck === 'matched') eventCheck = `no deployment event on ${chain}`;
    if (onChain &&(!sameAddress(onChain.factoryAddress, stored.factoryAddress) || !sameBytes(onChain.calldata, stored.calldata))) {
      throw new Error(
        `The stored deployment record for ${upAddress} differs from its deployment event on ${chain}. ` +
          'Refusing to continue; the stored record was not changed.'
      );
    }
  } else {
    if (!onChain) {
      throw new Error(
        `No LSP23 deployment found for ${upAddress} on ${chain}. ` +
          'This UP may have been deployed via legacy lsp-factory (pre-LSP23).'
      );
    }
    record = onChain;
    source = 'event';
  }

  const resolved = resolveDeploymentRecord(record);

  // A genuine profile is initialized with initialize(<PostDeploymentModule>). Anything
  // else (e.g. a front-run V1 address on this chain) is never used or saved.
  if (!sameBytes(resolved.params.primaryContractDeploymentInit.initializationCalldata, CANONICAL_PRIMARY_INIT_CALLDATA)) {
    throw new Error(
      `The LSP23 deployment of ${resolved.upAddress} on ${chain} does not use the standard initialization ` +
        `(initialize(${LSP23.UP_INIT_POST_DEPLOYMENT_MODULE})). The address may have been taken by someone else ` +
        `on ${chain}. Its deployment data is not used or saved.`
    );
  }

  const result = {
    upAddress: resolved.upAddress,
    keyManagerAddress: resolved.keyManagerAddress,
    sourceChain: chain,
    recordSource: source,
    ...(source === 'stored' && { eventCheck }),
    deploymentType: 'proxy',
    blockNumber: resolved.blockNumber,
    txHash: resolved.txHash,
    factoryAddress: resolved.factoryAddress,
    factoryVersion: resolved.factoryVersion,
    factorySource: resolved.factorySource,
    functionSelector: resolved.calldata.slice(0, 10),
    calldataLength: (resolved.calldata.length - 2) / 2,
    calldata: resolved.calldata,
    value: resolved.value,
    record,
  };

  if (options.verify) {
    const targetChains = ['lukso', 'base', 'ethereum'].filter((c) => c !== chain);
    result.targetChainVerification = {};
    for (const target of targetChains) {
      try {
        const targetProvider = options.targetProviders?.[target] || getProvider(target);
        result.targetChainVerification[target] = await checkTargetChain(resolved, targetProvider, target);
      } catch (err) {
        result.targetChainVerification[target] = {
          chain: target,
          allPresent: false,
          contracts: {},
          status: 'unverified',
          message: `Could not check ${target} (${err.shortMessage || err.message}). Do not deploy there until it can be verified.`,
        };
      }
    }
  }

  return result;
}

// ── CLI ────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const upAddress = args.find((a) => a.startsWith('0x'));
  const chain = args.includes('--chain') ? args[args.indexOf('--chain') + 1] : 'lukso';
  const verify = args.includes('--verify');
  const jsonOutput = args.includes('--json');

  if (!upAddress) {
    console.error('Usage: cross-chain-deploy-data.js <upAddress> [--chain lukso] [--verify] [--json]');
    process.exit(1);
  }

  try {
    const storedRecord = getDeploymentRecord(await loadConfig(), upAddress);
    const result = await getCrossChainDeployData(upAddress, { chain, verify, storedRecord });

    // Store factory + calldata with the profile (write-once, never overwritten)
    if (result.recordSource === 'event') {
      result.recordSaved = await saveDeploymentRecord(result.record);
    }

    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log('\n🔗 LSP23 Cross-Chain Deployment Data');
    console.log('════════════════════════════════════════');
    console.log(`UP Address:       ${result.upAddress}`);
    console.log(`KeyManager:       ${result.keyManagerAddress}`);
    console.log(`Source Chain:     ${result.sourceChain}`);
    console.log(`Record:           ${result.recordSource === 'stored' ? 'stored deployment record' : 'original deployment event'}${result.recordSaved ? ' (saved)' : ''}`);
    if (result.eventCheck) console.log(`Event check:      ${result.eventCheck}`);
    console.log(`Block:            ${result.blockNumber}`);
    console.log(`TX Hash:          ${result.txHash}`);
    console.log(`Factory:          ${result.factoryAddress} (LSP23 ${result.factoryVersion.toUpperCase()}, the factory this profile was created with)`);
    console.log(`Selector:         ${result.functionSelector}`);
    console.log(`Calldata Size:    ${result.calldataLength} bytes`);
    console.log(`Value:            ${result.value} wei`);
    console.log('\n📦 Calldata:');
    console.log(result.calldata);

    if (result.targetChainVerification) {
      console.log('\n🌐 Target Chain Verification:');
      for (const [chainName, info] of Object.entries(result.targetChainVerification)) {
        const status = info.status === 'deployable' || info.status === 'already-deployed' ? '✅' : '❌';
        console.log(`\n  ${status} ${chainName}: ${info.message}`);
        for (const [name, contract] of Object.entries(info.contracts)) {
          const icon = contract.present ? '✅' : '❌';
          const size = contract.present ? `${contract.byteSize.toLocaleString()} bytes` : 'missing';
          console.log(`    ${icon} ${name} ${contract.address}: ${size}`);
        }
      }
    }

    console.log('\n💡 To redeploy on another chain, send exactly this calldata with');
    console.log(`   value ${result.value} wei to ${result.factoryAddress} on the target chain.`);
    console.log('   Never send it to a different LSP23 factory: the address would differ.');
    console.log('   Run with --verify first; do not use a chain reported as taken.\n');
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
}

export {
  getCrossChainDeployData,
  findDeploymentLogs,
  findDeploymentRecord,
  buildDeploymentRecord,
  resolveDeploymentRecord,
  decodeDeploymentLog,
  decodeDeploymentCalldata,
  encodeDeploymentCalldata,
  computePrimaryProxySalt,
  computeERC1167Addresses,
  checkAdoption,
  checkTargetChain,
  verifyBaseContracts,
  getRequiredContracts,
  CANONICAL_PRIMARY_INIT_CALLDATA,
  RPCS,
  LSP23_FACTORY,
  LSP23_FACTORY_V1,
  LSP23_FACTORY_V2,
};

// Run CLI only when executed directly
const isDirectRun = process.argv[1] && (
  process.argv[1].endsWith('cross-chain-deploy-data.js') ||
  process.argv[1].endsWith('cross-chain-deploy-data')
);
if (isDirectRun) main();

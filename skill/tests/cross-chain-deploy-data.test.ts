import { describe, it, expect, vi } from 'vitest';
import { ethers } from 'ethers';

import {
  buildDeploymentRecord,
  resolveDeploymentRecord,
  decodeDeploymentCalldata,
  encodeDeploymentCalldata,
  computePrimaryProxySalt,
  computeERC1167Addresses,
  checkTargetChain,
  getCrossChainDeployData,
  CANONICAL_PRIMARY_INIT_CALLDATA,
  LSP23_FACTORY_V1,
  LSP23_FACTORY_V2,
} from '../commands/cross-chain-deploy-data.js';
import { addDeploymentRecord, getDeploymentRecord } from '../lib/config.js';
import { FACTORY_ADDRESSES, LSP23 } from '../lib/constants.js';

// ==================== Fixtures ====================

const POST_DEPLOYMENT_MODULE = '0x000000000066093407b6704B89793beFfD0D8F00';

const PRIMARY_INIT = 'tuple(bytes32 salt, uint256 fundingAmount, address implementationContract, bytes initializationCalldata)';
const SECONDARY_INIT = 'tuple(uint256 fundingAmount, address implementationContract, bytes initializationCalldata, bool addPrimaryContractAddress, bytes extraInitializationParams)';
const EVENT_IFACE = new ethers.Interface([
  `event DeployedERC1167Proxies(address indexed primaryContract, address indexed secondaryContract, ${PRIMARY_INIT} primaryContractDeploymentInit, ${SECONDARY_INIT} secondaryContractDeploymentInit, address postDeploymentModule, bytes postDeploymentModuleCalldata)`,
]);

/**
 * Real DeployedERC1167Proxies log of a V1 profile on LUKSO mainnet (block 8906936).
 */
const V1_MAINNET_LOG = {
  address: '0x2300000A84D25dF63081feAa37ba6b62C4c89a30',
  topics: [
    '0xe20570ed9bda3b93eea277b4e5d975c8933fd5f85f2c824d0845ae96c55a54fe',
    '0x000000000000000000000000fe75aa29b1c3e401ec77f04fcf73a7d186585628',
    '0x00000000000000000000000056b0ba312d09644df73705c0924538e3b6452a0a',
  ],
  data: '0x00000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000000000160000000000000000000000000000000000066093407b6704b89793beffd0d8f0000000000000000000000000000000000000000000000000000000000000002602d568552d2b5f7dc1f0753c65aff4e882ae0eff7685335bbb2e4dd9300181ba400000000000000000000000000000000000000000000000000000000000000000000000000000000000000003024d38ea2434ba6635003dc1bdc0dab5882ed4f00000000000000000000000000000000000000000000000000000000000000800000000000000000000000000000000000000000000000000000000000000024c4d66de8000000000000000000000000000000000066093407b6704b89793beffd0d8f000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002fe3aed98684e7351ad2d408a43ce09a738bf8a400000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000004c4d66de800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000003800000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000012000000000000000000000000000000000000000000000000000000000000000060cfc51aec37c55a4d0b1a65c6255c4bf2fbdf6277f3cc0730c45b828b6db8b474b80742de2bf82acb36300007870c5b8bc9572a8001c3f96f7ff59961b23500d4b80742de2bf82acb3630000bfc817e607f594bbd98f2a96612c6e35a0f2471cdf30dba06db6a30e65354d9a64c609861f089545ca58c6b4dbe31a5f338cb0e3df30dba06db6a30e65354d9a64c6098600000000000000000000000000000000df30dba06db6a30e65354d9a64c6098600000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000140000000000000000000000000000000000000000000000000000000000000018000000000000000000000000000000000000000000000000000000000000001c0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000147870c5b8bc9572a8001c3f96f7ff59961b23500d00000000000000000000000000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000060080000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000007f3f060000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000147870c5b8bc9572a8001c3f96f7ff59961b23500d0000000000000000000000000000000000000000000000000000000000000000000000000000000000000014bfc817e607f594bbd98f2a96612c6e35a0f2471c000000000000000000000000',
  transactionHash: '0x6d889c77c2ec0c27acd06f542643ed362d9ee58a766ed3277d3d729d58fedba6',
  blockNumber: 8906936,
};
const V1_UP = '0xfE75aA29B1C3E401EC77F04fcF73a7D186585628';
const V1_KM = '0x56b0ba312d09644df73705C0924538e3B6452A0A';

/**
 * LSP23 V2 golden vector (V2 at its real address).
 */
const GOLDEN_PARAMS = {
  primaryContractDeploymentInit: {
    salt: '0x23' + '00'.repeat(31),
    fundingAmount: 1n,
    implementationContract: '0x' + '11'.repeat(20),
    // initialize(address 0x3333…3333)
    initializationCalldata: '0xc4d66de8' + '00'.repeat(12) + '33'.repeat(20),
  },
  secondaryContractDeploymentInit: {
    fundingAmount: 2n,
    implementationContract: '0x' + '22'.repeat(20),
    initializationCalldata: '0xc4d66de8',
    addPrimaryContractAddress: true,
    extraInitializationParams: '0x1234',
  },
  postDeploymentModule: '0x' + '44'.repeat(20),
  postDeploymentModuleCalldata: '0xabcdef',
};
const GOLDEN_SALT = '0x12bc3e0d766cdc00af48779676e8aad8403a6053dab33087d2199dcac41e57fc';
const GOLDEN_UP = '0x620dA8fDee6392646009667A33df59Ef7a65E124';
const GOLDEN_KM = '0x7d7B4a7b49E9fb939a5ABBFcf9Ec92feAa52a2F3';

function makeLog(factory: string, up: string, km: string, params: any, extra: Record<string, unknown> = {}) {
  const { topics, data } = EVENT_IFACE.encodeEventLog('DeployedERC1167Proxies', [
    up,
    km,
    params.primaryContractDeploymentInit,
    params.secondaryContractDeploymentInit,
    params.postDeploymentModule,
    params.postDeploymentModuleCalldata,
  ]);
  return { address: factory, topics, data, transactionHash: '0x' + 'ee'.repeat(32), blockNumber: 1, ...extra };
}

const GOLDEN_V2_LOG = makeLog(LSP23_FACTORY_V2, GOLDEN_UP, GOLDEN_KM, GOLDEN_PARAMS);

/** V2 deployment with the canonical primary init (golden vector shape otherwise). */
const CANONICAL_V2_PARAMS = {
  ...GOLDEN_PARAMS,
  primaryContractDeploymentInit: {
    ...GOLDEN_PARAMS.primaryContractDeploymentInit,
    initializationCalldata: '0xc4d66de8000000000000000000000000000000000066093407b6704b89793beffd0d8f00',
  },
};

const V1_RECORD = buildDeploymentRecord(V1_MAINNET_LOG, { sourceChainId: 42 });
const V1_PARAMS = decodeDeploymentCalldata(V1_RECORD.calldata);

/** Mock provider: getCode by address, getLogs returning fixed logs, pendingOwner via call. */
function makeProvider({
  code = {},
  logs = [],
  logsError,
  pendingOwner = ethers.ZeroAddress,
}: {
  code?: Record<string, string>;
  logs?: any[];
  logsError?: Error;
  pendingOwner?: string;
} = {}) {
  const codeMap = Object.fromEntries(Object.entries(code).map(([a, c]) => [a.toLowerCase(), c]));
  return {
    getCode: vi.fn(async (address: string) => codeMap[address.toLowerCase()] ?? '0x'),
    getLogs: vi.fn(async (filter: any) => {
      if (logsError) throw logsError;
      const addresses = (filter.address as string[]).map((a) => a.toLowerCase());
      return logs.filter(
        (l) =>
          addresses.includes(l.address.toLowerCase()) &&
          l.topics[0] === filter.topics[0] &&
          l.topics[1].toLowerCase() === filter.topics[1].toLowerCase()
      );
    }),
    call: vi.fn(async () => ethers.AbiCoder.defaultAbiCoder().encode(['address'], [pendingOwner])),
  };
}

const PRESENT = '0x6080';
function v1BaseContracts() {
  return {
    [LSP23_FACTORY_V1]: PRESENT,
    [V1_PARAMS.primaryContractDeploymentInit.implementationContract]: PRESENT,
    [V1_PARAMS.secondaryContractDeploymentInit.implementationContract]: PRESENT,
    [POST_DEPLOYMENT_MODULE]: PRESENT,
  };
}

// ==================== Constants ====================

describe('LSP23 constants', () => {
  it('keeps the V1 factory unchanged and adds V2', () => {
    expect(FACTORY_ADDRESSES.LSP23_LINKED_CONTRACTS_FACTORY).toBe('0x2300000A84D25dF63081feAa37ba6b62C4c89a30');
    expect(FACTORY_ADDRESSES.LSP23_LINKED_CONTRACTS_FACTORY_V2).toBe('0x2302222D55e2087a5e092E57e1D35Ed24C4123E3');
    expect(LSP23.FACTORY_V1).toBe(LSP23_FACTORY_V1);
    expect(LSP23.FACTORY_V2).toBe(LSP23_FACTORY_V2);
  });

  it('uses initialize(<UniversalProfileInitPostDeploymentModule>) as canonical primary init calldata', () => {
    expect(CANONICAL_PRIMARY_INIT_CALLDATA).toBe(
      '0xc4d66de8000000000000000000000000000000000066093407b6704b89793beffd0d8f00'
    );
  });
});

// ==================== Address computation ====================

describe('computeERC1167Addresses', () => {
  it('matches the LSP23 V2 golden vector', () => {
    expect(computePrimaryProxySalt(LSP23_FACTORY_V2, GOLDEN_PARAMS)).toBe(GOLDEN_SALT);
    expect(computeERC1167Addresses(LSP23_FACTORY_V2, GOLDEN_PARAMS)).toEqual({
      upAddress: GOLDEN_UP,
      keyManagerAddress: GOLDEN_KM,
    });
  });

  it('reproduces a real V1 mainnet profile with the V1 factory', () => {
    expect(computeERC1167Addresses(LSP23_FACTORY_V1, V1_PARAMS)).toEqual({
      upAddress: V1_UP,
      keyManagerAddress: V1_KM,
    });
  });

  it('gives different addresses for the same parameters on V1 and V2', () => {
    expect(computeERC1167Addresses(LSP23_FACTORY_V2, V1_PARAMS).upAddress).not.toBe(V1_UP);
    expect(computeERC1167Addresses(LSP23_FACTORY_V1, GOLDEN_PARAMS).upAddress).not.toBe(GOLDEN_UP);
  });

  it('V1 salt ignores the primary init calldata, V2 salt commits to it', () => {
    const tampered = {
      ...V1_PARAMS,
      primaryContractDeploymentInit: {
        ...V1_PARAMS.primaryContractDeploymentInit,
        initializationCalldata: '0xc4d66de8' + '00'.repeat(12) + 'ab'.repeat(20),
      },
    };
    expect(computeERC1167Addresses(LSP23_FACTORY_V1, tampered).upAddress).toBe(V1_UP);
    expect(computeERC1167Addresses(LSP23_FACTORY_V2, tampered).upAddress).not.toBe(
      computeERC1167Addresses(LSP23_FACTORY_V2, V1_PARAMS).upAddress
    );
  });

  it('rejects unknown factories', () => {
    expect(() => computeERC1167Addresses('0x' + '99'.repeat(20), GOLDEN_PARAMS)).toThrow('Unknown LSP23 factory');
  });
});

// ==================== Records from the original event ====================

describe('buildDeploymentRecord', () => {
  it('takes the factory from the V1 log address and reproduces V1 calldata + address', () => {
    expect(V1_RECORD.factoryAddress).toBe(LSP23_FACTORY_V1);
    expect(V1_RECORD.upAddress).toBe(V1_UP);
    expect(V1_RECORD.keyManagerAddress).toBe(V1_KM);
    expect(V1_RECORD.calldata.startsWith('0x6a66a753')).toBe(true);
    // byte-identical to the original transaction's input data
    expect(ethers.keccak256(V1_RECORD.calldata)).toBe(
      '0x27c287e635dcab4b2a1cd2d8c4f418088cb7ab089e56e208f42abbf2bd4357a6'
    );
    expect(V1_RECORD.value).toBe('0');
    expect(V1_RECORD.sourceChainId).toBe(42);
    expect(V1_PARAMS.primaryContractDeploymentInit.initializationCalldata).toBe(CANONICAL_PRIMARY_INIT_CALLDATA);
  });

  it('takes the factory from the V2 log address and reproduces V2 calldata + address', () => {
    const record = buildDeploymentRecord(GOLDEN_V2_LOG);
    expect(record.factoryAddress).toBe(LSP23_FACTORY_V2);
    expect(record.upAddress).toBe(GOLDEN_UP);
    expect(record.keyManagerAddress).toBe(GOLDEN_KM);
    expect(record.calldata).toBe(encodeDeploymentCalldata(GOLDEN_PARAMS));
    // msg.value must equal primary + secondary funding
    expect(record.value).toBe('3');
  });

  it('refuses a log whose factory does not reproduce the address', () => {
    expect(() => buildDeploymentRecord({ ...V1_MAINNET_LOG, address: LSP23_FACTORY_V2 })).toThrow('does not reproduce');
  });

  it('refuses logs from unknown emitters', () => {
    expect(() => buildDeploymentRecord({ ...V1_MAINNET_LOG, address: '0x' + '99'.repeat(20) })).toThrow('Unknown LSP23 factory');
  });
});

// ==================== Stored records ====================

describe('resolveDeploymentRecord', () => {
  it('an existing V1 record still produces V1 cross-chain calldata and address', () => {
    const resolved = resolveDeploymentRecord(V1_RECORD);
    expect(resolved.factoryAddress).toBe(LSP23_FACTORY_V1);
    expect(resolved.factoryVersion).toBe('v1');
    expect(resolved.calldata).toBe(V1_RECORD.calldata);
    expect(resolved.upAddress).toBe(V1_UP);
    expect(resolved.keyManagerAddress).toBe(V1_KM);
  });

  it('a V2 record produces V2 cross-chain calldata and address', () => {
    const record = buildDeploymentRecord(GOLDEN_V2_LOG);
    const resolved = resolveDeploymentRecord(record);
    expect(resolved.factoryAddress).toBe(LSP23_FACTORY_V2);
    expect(resolved.factoryVersion).toBe('v2');
    expect(resolved.calldata).toBe(record.calldata);
    expect(resolved.upAddress).toBe(GOLDEN_UP);
    expect(resolved.value).toBe('3');
  });

  it('a legacy record without factory resolves to V1 at read time and is not rewritten', () => {
    const legacy = { upAddress: V1_UP, keyManagerAddress: V1_KM, calldata: V1_RECORD.calldata };
    const snapshot = JSON.stringify(legacy);
    const resolved = resolveDeploymentRecord(legacy);
    expect(resolved.factoryAddress).toBe(LSP23_FACTORY_V1);
    expect(resolved.factorySource).toBe('legacy-record-v1');
    expect(JSON.stringify(legacy)).toBe(snapshot);
    expect('factoryAddress' in legacy).toBe(false);
  });

  it('never substitutes V2 for a V1 record (a V1 record relabelled as V2 is refused)', () => {
    expect(() => resolveDeploymentRecord({ ...V1_RECORD, factoryAddress: LSP23_FACTORY_V2 })).toThrow(
      'Refusing to use it'
    );
  });

  it('refuses a stored value that does not match the funding amounts', () => {
    expect(() => resolveDeploymentRecord({ ...V1_RECORD, value: '1' })).toThrow('does not match');
  });
});

describe('addDeploymentRecord (write-once)', () => {
  it('stores factory and calldata per profile', () => {
    const { config, saved } = addDeploymentRecord({ profiles: {} }, V1_RECORD);
    expect(saved).toBe(true);
    const stored = getDeploymentRecord(config, V1_UP);
    expect(stored.factoryAddress).toBe(LSP23_FACTORY_V1);
    expect(stored.calldata).toBe(V1_RECORD.calldata);
    expect(config.profiles).toEqual({});
  });

  it('stores V2 for a V2 profile', () => {
    const record = buildDeploymentRecord(GOLDEN_V2_LOG);
    const { config } = addDeploymentRecord({}, record);
    expect(getDeploymentRecord(config, GOLDEN_UP).factoryAddress).toBe(LSP23_FACTORY_V2);
  });

  it('is a no-op for an identical record', () => {
    const { config } = addDeploymentRecord({}, V1_RECORD);
    const second = addDeploymentRecord(config, V1_RECORD);
    expect(second.saved).toBe(false);
    expect(second.config).toBe(config);
  });

  it('never overwrites a stored factory', () => {
    const { config } = addDeploymentRecord({}, V1_RECORD);
    const before = JSON.stringify(config);
    expect(() => addDeploymentRecord(config, { ...V1_RECORD, factoryAddress: LSP23_FACTORY_V2 })).toThrow(
      'never overwritten'
    );
    expect(JSON.stringify(config)).toBe(before);
  });

  it('never overwrites stored calldata', () => {
    const { config } = addDeploymentRecord({}, V1_RECORD);
    expect(() =>
      addDeploymentRecord(config, { ...V1_RECORD, calldata: encodeDeploymentCalldata(GOLDEN_PARAMS) })
    ).toThrow('never overwritten');
  });

  it('treats a legacy stored record without factory as V1 and does not rewrite it', () => {
    const legacy = { upAddress: V1_UP, calldata: V1_RECORD.calldata };
    const config = { deployments: { [V1_UP.toLowerCase()]: legacy } };
    const result = addDeploymentRecord(config, V1_RECORD);
    expect(result.saved).toBe(false);
    expect('factoryAddress' in result.config.deployments[V1_UP.toLowerCase()]).toBe(false);
    expect(() => addDeploymentRecord(config, { ...V1_RECORD, factoryAddress: LSP23_FACTORY_V2 })).toThrow();
  });
});

// ==================== getCrossChainDeployData ====================

describe('getCrossChainDeployData', () => {
  it('reads a V1 profile from its original event (querying both factories)', async () => {
    const provider = makeProvider({ logs: [V1_MAINNET_LOG] });
    const result = await getCrossChainDeployData(V1_UP, { provider });

    expect(provider.getLogs.mock.calls[0][0].address).toEqual([LSP23_FACTORY_V1, LSP23_FACTORY_V2]);
    expect(result.recordSource).toBe('event');
    expect(result.factoryAddress).toBe(LSP23_FACTORY_V1);
    expect(result.calldata).toBe(V1_RECORD.calldata);
    expect(result.upAddress).toBe(V1_UP);
  });

  it('reads a V2 profile from its original event', async () => {
    const { upAddress, keyManagerAddress } = computeERC1167Addresses(LSP23_FACTORY_V2, CANONICAL_V2_PARAMS);
    const provider = makeProvider({ logs: [makeLog(LSP23_FACTORY_V2, upAddress, keyManagerAddress, CANONICAL_V2_PARAMS)] });
    const result = await getCrossChainDeployData(upAddress, { provider });
    expect(result.factoryAddress).toBe(LSP23_FACTORY_V2);
    expect(result.factoryVersion).toBe('v2');
    expect(result.upAddress).toBe(upAddress);
    expect(result.calldata).toBe(encodeDeploymentCalldata(CANONICAL_V2_PARAMS));
    expect(result.value).toBe('3');
  });

  it('refuses (and so never saves) a source event with a non-standard primary init, e.g. a front-run V1 address', async () => {
    const attackerLog = makeLog(LSP23_FACTORY_V1, V1_UP, V1_KM, {
      ...V1_PARAMS,
      primaryContractDeploymentInit: {
        ...V1_PARAMS.primaryContractDeploymentInit,
        initializationCalldata: '0xc4d66de8' + '00'.repeat(12) + 'ab'.repeat(20),
      },
    });
    const provider = makeProvider({ logs: [attackerLog] });
    await expect(getCrossChainDeployData(V1_UP, { provider, chain: 'base' })).rejects.toThrow(
      `The address may have been taken by someone else on base`
    );
  });

  it('uses the stored record (legacy V1 without factory) when the event is not on this chain', async () => {
    const provider = makeProvider({ logs: [] });
    const result = await getCrossChainDeployData(V1_UP, {
      provider,
      storedRecord: { upAddress: V1_UP, calldata: V1_RECORD.calldata },
    });
    expect(result.recordSource).toBe('stored');
    expect(result.factoryAddress).toBe(LSP23_FACTORY_V1);
    expect(result.factorySource).toBe('legacy-record-v1');
  });

  it('uses a stored record when the source event lookup hits an RPC error', async () => {
    const provider = makeProvider();
    provider.getLogs.mockRejectedValue(Object.assign(new Error('block range too large'), { code: 'UNKNOWN_ERROR' }));
    const result = await getCrossChainDeployData(V1_UP, { provider, storedRecord: V1_RECORD });
    expect(result.factoryAddress).toBe(LSP23_FACTORY_V1);
    expect(result.eventCheck).toContain('unavailable');
  });

  it('does not hide RPC errors when there is no stored record', async () => {
    const provider = makeProvider();
    provider.getLogs.mockRejectedValue(Object.assign(new Error('block range too large'), { code: 'UNKNOWN_ERROR' }));
    await expect(getCrossChainDeployData(V1_UP, { provider })).rejects.toThrow('block range too large');
  });

  it('fails closed when the stored record and the event disagree', async () => {
    const otherV1 = makeLog(LSP23_FACTORY_V1, V1_UP, V1_KM, {
      ...V1_PARAMS,
      primaryContractDeploymentInit: {
        ...V1_PARAMS.primaryContractDeploymentInit,
        initializationCalldata: '0xc4d66de8' + '00'.repeat(12) + 'ab'.repeat(20),
      },
    });
    const provider = makeProvider({ logs: [otherV1] });
    await expect(getCrossChainDeployData(V1_UP, { provider, storedRecord: V1_RECORD })).rejects.toThrow(
      'differs from its deployment event'
    );
  });

  it('refuses to guess when several deployment events exist', async () => {
    const provider = makeProvider({ logs: [V1_MAINNET_LOG, V1_MAINNET_LOG] });
    await expect(getCrossChainDeployData(V1_UP, { provider })).rejects.toThrow('Refusing to guess');
  });

  it('verifies target chains with the profile\'s own factory', async () => {
    const provider = makeProvider({ logs: [V1_MAINNET_LOG] });
    const base = makeProvider({ code: v1BaseContracts() });
    const failing = { getCode: vi.fn().mockRejectedValue(new Error('rpc down')) };
    const result = await getCrossChainDeployData(V1_UP, {
      provider,
      verify: true,
      targetProviders: { base, ethereum: failing },
    });
    expect(result.targetChainVerification.base.status).toBe('deployable');
    expect(result.targetChainVerification.base.contracts.LSP23LinkedContractsFactory.address).toBe(LSP23_FACTORY_V1);
    expect(result.targetChainVerification.ethereum.status).toBe('unverified');
  });
});

// ==================== Target chain + adoption check ====================

describe('checkTargetChain', () => {
  const v1 = resolveDeploymentRecord(V1_RECORD);
  const occupied = { ...v1BaseContracts(), [V1_UP]: '0x363d3d37', [V1_KM]: '0x363d3d37' };

  it('is deployable when the address is free and the profile factory exists', async () => {
    const result = await checkTargetChain(v1, makeProvider({ code: v1BaseContracts() }), 'base');
    expect(result.status).toBe('deployable');
  });

  it('reports a missing V2 factory instead of falling back to V1', async () => {
    const v2 = resolveDeploymentRecord(buildDeploymentRecord(GOLDEN_V2_LOG));
    const result = await checkTargetChain(
      v2,
      makeProvider({ code: { [LSP23_FACTORY_V1]: PRESENT, ...Object.fromEntries(
        [GOLDEN_PARAMS.primaryContractDeploymentInit.implementationContract,
          GOLDEN_PARAMS.secondaryContractDeploymentInit.implementationContract,
          GOLDEN_PARAMS.postDeploymentModule].map((a) => [a, PRESENT])) } }),
      'base'
    );
    expect(result.status).toBe('missing-contracts');
    expect(result.contracts.LSP23LinkedContractsFactory.address).toBe(LSP23_FACTORY_V2);
    expect(result.message).toContain('factory V2 is not deployed on base');
  });

  it('adopts existing code only with a byte-exact matching event and pendingOwner() == 0', async () => {
    const provider = makeProvider({ code: occupied, logs: [V1_MAINNET_LOG] });
    const result = await checkTargetChain(v1, provider, 'base');
    expect(result.status).toBe('already-deployed');
  });

  it('says the address is taken when the primary init calldata differs (V1 front-run)', async () => {
    const attackerLog = makeLog(LSP23_FACTORY_V1, V1_UP, V1_KM, {
      ...V1_PARAMS,
      primaryContractDeploymentInit: {
        ...V1_PARAMS.primaryContractDeploymentInit,
        initializationCalldata: '0xc4d66de8' + '00'.repeat(12) + 'ab'.repeat(20),
      },
    });
    const result = await checkTargetChain(v1, makeProvider({ code: occupied, logs: [attackerLog] }), 'base');
    expect(result.status).toBe('taken');
    expect(result.message).toContain(`The address ${V1_UP} is already taken on base`);
  });

  it('says the address is taken when there is a pending owner', async () => {
    const provider = makeProvider({
      code: occupied,
      logs: [V1_MAINNET_LOG],
      pendingOwner: '0x' + 'ab'.repeat(20),
    });
    const result = await checkTargetChain(v1, provider, 'base');
    expect(result.status).toBe('taken');
    expect(result.reason).toContain('pending owner');
  });

  it('says the address is taken when the event comes from another factory', async () => {
    const wrongFactoryLog = { ...V1_MAINNET_LOG, address: LSP23_FACTORY_V2 };
    const result = await checkTargetChain(v1, makeProvider({ code: occupied, logs: [wrongFactoryLog] }), 'base');
    expect(result.status).toBe('taken');
    expect(result.reason).toContain('factory');
  });

  it('says the address is taken when no deployment event is found', async () => {
    const result = await checkTargetChain(v1, makeProvider({ code: occupied, logs: [] }), 'base');
    expect(result.status).toBe('taken');
  });

  it('fails closed when the deployment event cannot be read', async () => {
    const provider = makeProvider({ code: occupied, logsError: new Error('block range too large') });
    const result = await checkTargetChain(v1, provider, 'base');
    expect(result.status).toBe('taken');
    expect(result.reason).toContain('could not be read');
  });

  it('fails closed when pendingOwner() reverts', async () => {
    const provider = makeProvider({ code: occupied, logs: [V1_MAINNET_LOG] });
    provider.call.mockRejectedValue(new Error('execution reverted'));
    const result = await checkTargetChain(v1, provider, 'base');
    expect(result.status).toBe('taken');
  });
});

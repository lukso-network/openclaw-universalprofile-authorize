/**
 * Configuration Management
 * Handles loading, saving, and validating skill configuration
 */

import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { CHAINS, FACTORY_ADDRESSES } from './constants.js';

/**
 * Default configuration
 */
const DEFAULT_CONFIG = {
  defaultChain: 'lukso',
  keystorePath: null, // Set dynamically
  chains: { ...CHAINS },
  profiles: {},
};

/**
 * Get the config directory path
 * @returns {string} Config directory path
 */
export function getConfigDir() {
  const home = os.homedir();
  return path.join(home, '.openclaw', 'skills', 'universal-profile');
}

/**
 * Get the config file path
 * @returns {string} Config file path
 */
export function getConfigPath() {
  return path.join(getConfigDir(), 'config.json');
}

/**
 * Get the keystore file path
 * @returns {string} Keystore file path
 */
export function getKeystorePath() {
  return path.join(getConfigDir(), 'keystore.json');
}

/**
 * Ensure the config directory exists
 */
async function ensureConfigDir() {
  const configDir = getConfigDir();
  try {
    await fs.mkdir(configDir, { recursive: true });
  } catch (err) {
    if (err.code !== 'EEXIST') {
      throw err;
    }
  }
}

/**
 * Load configuration from disk
 * @returns {Promise<Object>} Configuration object
 */
export async function loadConfig() {
  await ensureConfigDir();
  
  const configPath = getConfigPath();
  
  try {
    const data = await fs.readFile(configPath, 'utf8');
    const config = JSON.parse(data);
    
    // Merge with defaults for any missing keys
    return {
      ...DEFAULT_CONFIG,
      ...config,
      chains: {
        ...DEFAULT_CONFIG.chains,
        ...(config.chains || {}),
      },
      keystorePath: config.keystorePath || getKeystorePath(),
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      // Config doesn't exist, return defaults
      return {
        ...DEFAULT_CONFIG,
        keystorePath: getKeystorePath(),
      };
    }
    throw err;
  }
}

/**
 * Save configuration to disk
 * @param {Object} config - Configuration object
 */
export async function saveConfig(config) {
  await ensureConfigDir();
  
  const configPath = getConfigPath();
  const data = JSON.stringify(config, null, 2);
  
  await fs.writeFile(configPath, data, 'utf8');
}

/**
 * Allowed top-level config keys that can be modified via `config set`.
 * Restricting this prevents abuse (e.g. redirecting keystorePath).
 */
const ALLOWED_CONFIG_KEYS = new Set([
  'defaultChain',
]);

/**
 * Update a specific configuration value
 * @param {string} key - Configuration key (supports dot notation)
 * @param {*} value - Value to set
 * @returns {Promise<Object>} Updated configuration
 */
export async function setConfigValue(key, value) {
  // Security: only allow known safe keys to be modified
  const topKey = key.split('.')[0];
  if (!ALLOWED_CONFIG_KEYS.has(topKey)) {
    throw new Error(
      `Cannot modify "${key}" via config set. ` +
      `Allowed keys: ${[...ALLOWED_CONFIG_KEYS].join(', ')}. ` +
      `Sensitive paths (keystorePath, profiles) must be set during initial setup.`
    );
  }

  const config = await loadConfig();
  
  // Support dot notation (e.g., "chains.lukso.rpcUrl")
  const keys = key.split('.');
  let target = config;
  
  for (let i = 0; i < keys.length - 1; i++) {
    if (!(keys[i] in target)) {
      target[keys[i]] = {};
    }
    target = target[keys[i]];
  }
  
  target[keys[keys.length - 1]] = value;
  
  await saveConfig(config);
  return config;
}

/**
 * Get a specific configuration value
 * @param {string} key - Configuration key (supports dot notation)
 * @param {*} defaultValue - Default value if key not found
 * @returns {Promise<*>} Configuration value
 */
export async function getConfigValue(key, defaultValue = undefined) {
  const config = await loadConfig();
  
  const keys = key.split('.');
  let value = config;
  
  for (const k of keys) {
    if (value && typeof value === 'object' && k in value) {
      value = value[k];
    } else {
      return defaultValue;
    }
  }
  
  return value;
}

/**
 * Get chain configuration
 * @param {string} chainName - Chain name (lukso, lukso-testnet)
 * @returns {Promise<Object|null>} Chain configuration or null
 */
export async function getChainConfig(chainName) {
  const config = await loadConfig();
  return config.chains?.[chainName] || CHAINS[chainName] || null;
}

/**
 * Get profile configuration for a chain
 * @param {number|string} chainId - Chain ID or name
 * @returns {Promise<Object|null>} Profile configuration or null
 */
export async function getProfileConfig(chainId) {
  const config = await loadConfig();
  
  // Convert chain name to ID if necessary
  let id = chainId;
  if (typeof chainId === 'string' && isNaN(parseInt(chainId))) {
    const chainConfig = config.chains?.[chainId];
    if (chainConfig) {
      id = chainConfig.chainId;
    }
  }
  
  return config.profiles?.[id.toString()] || null;
}

/**
 * Save profile configuration for a chain
 * @param {number|string} chainId - Chain ID
 * @param {Object} profile - Profile configuration
 */
export async function saveProfileConfig(chainId, profile) {
  const config = await loadConfig();
  
  if (!config.profiles) {
    config.profiles = {};
  }
  
  config.profiles[chainId.toString()] = {
    ...config.profiles[chainId.toString()],
    ...profile,
    updatedAt: new Date().toISOString(),
  };
  
  await saveConfig(config);
}

// ==================== LSP23 DEPLOYMENT RECORDS ====================
//
// Per-profile LSP23 deployment data: the factory the profile was created with and
// the exact deployment calldata. Cross-chain deployments replay exactly this.
// Records are write-once: a stored factory or calldata is never overwritten,
// migrated, normalised or "upgraded". A legacy record without `factoryAddress`
// means V1; that is derived at read time and never written back.

const DEPLOYMENT_RECORD_FIELDS = [
  'upAddress',
  'keyManagerAddress',
  'factoryAddress',
  'calldata',
  'value',
  'sourceChainId',
  'txHash',
  'blockNumber',
];

/**
 * Get the stored LSP23 deployment record of a profile, exactly as stored.
 * @param {Object} config - Configuration object
 * @param {string} upAddress - Universal Profile address
 * @returns {Object|null} Stored record or null
 */
export function getDeploymentRecord(config, upAddress) {
  return config?.deployments?.[upAddress.toLowerCase()] || null;
}

/**
 * Return a new config with the LSP23 deployment record of a profile added.
 * Write-once: if a record exists, its factory and calldata must be identical,
 * otherwise this throws and nothing is changed.
 * @param {Object} config - Configuration object
 * @param {Object} record - Deployment record (upAddress, factoryAddress, calldata required)
 * @returns {{ config: Object, saved: boolean }} `saved` is false if an identical record already existed
 */
export function addDeploymentRecord(config, record) {
  if (!record?.upAddress || !record.factoryAddress || !record.calldata) {
    throw new Error('Deployment record requires upAddress, factoryAddress and calldata');
  }

  const key = record.upAddress.toLowerCase();
  const existing = config.deployments?.[key];

  if (existing) {
    // Missing factory in a legacy record = V1, derived at read time (never written back)
    const existingFactory = (existing.factoryAddress || FACTORY_ADDRESSES.LSP23_LINKED_CONTRACTS_FACTORY).toLowerCase();
    if (
      existingFactory !== record.factoryAddress.toLowerCase() ||
      existing.calldata?.toLowerCase() !== record.calldata.toLowerCase()
    ) {
      throw new Error(
        `A different LSP23 deployment record is already stored for ${record.upAddress}. ` +
        'Stored factory and calldata are never overwritten.'
      );
    }
    return { config, saved: false };
  }

  const stored = {};
  for (const field of DEPLOYMENT_RECORD_FIELDS) {
    if (record[field] !== undefined && record[field] !== null) stored[field] = record[field];
  }
  stored.savedAt = new Date().toISOString();

  return {
    config: { ...config, deployments: { ...(config.deployments || {}), [key]: stored } },
    saved: true,
  };
}

/**
 * Store the LSP23 deployment record of a profile (write-once, see addDeploymentRecord).
 * @param {Object} record - Deployment record
 * @returns {Promise<boolean>} true if written, false if an identical record already existed
 */
export async function saveDeploymentRecord(record) {
  const { config, saved } = addDeploymentRecord(await loadConfig(), record);
  if (saved) await saveConfig(config);
  return saved;
}

/**
 * Validate configuration
 * @param {Object} config - Configuration to validate
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateConfig(config) {
  const errors = [];
  
  if (config.defaultChain && !CHAINS[config.defaultChain] && !config.chains?.[config.defaultChain]) {
    errors.push(`Unknown default chain: ${config.defaultChain}`);
  }
  
  if (config.chains) {
    for (const [name, chain] of Object.entries(config.chains)) {
      if (!chain.chainId) {
        errors.push(`Chain "${name}" is missing chainId`);
      }
      if (!chain.rpcUrl) {
        errors.push(`Chain "${name}" is missing rpcUrl`);
      }
    }
  }
  
  if (config.profiles) {
    for (const [chainId, profile] of Object.entries(config.profiles)) {
      if (profile.upAddress && !isValidAddress(profile.upAddress)) {
        errors.push(`Invalid UP address for chain ${chainId}`);
      }
      if (profile.keyManagerAddress && !isValidAddress(profile.keyManagerAddress)) {
        errors.push(`Invalid Key Manager address for chain ${chainId}`);
      }
      if (profile.controllerAddress && !isValidAddress(profile.controllerAddress)) {
        errors.push(`Invalid controller address for chain ${chainId}`);
      }
    }
  }
  
  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Check if a string is a valid Ethereum address
 * @param {string} address - Address to check
 * @returns {boolean}
 */
function isValidAddress(address) {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

/**
 * Format configuration for display
 * @param {Object} config - Configuration object
 * @returns {string} Formatted configuration string
 */
export function formatConfig(config) {
  const lines = [];
  
  lines.push('┌─────────────────────────────────────┐');
  lines.push('│ Universal Profile Configuration     │');
  lines.push('├─────────────────────────────────────┤');
  lines.push(`│ Default Chain: ${config.defaultChain.padEnd(20)} │`);
  lines.push(`│ Keystore: ${(config.keystorePath ? '✓ Set' : '✗ Not set').padEnd(25)} │`);
  
  if (Object.keys(config.profiles || {}).length > 0) {
    lines.push('├─────────────────────────────────────┤');
    lines.push('│ Configured Profiles:                │');
    for (const [chainId, profile] of Object.entries(config.profiles)) {
      const chainName = Object.entries(config.chains).find(([, c]) => c.chainId === parseInt(chainId))?.[0] || chainId;
      const upShort = profile.upAddress ? `${profile.upAddress.slice(0, 6)}...${profile.upAddress.slice(-4)}` : 'N/A';
      lines.push(`│   ${chainName}: ${upShort.padEnd(23)} │`);
    }
  }
  
  lines.push('└─────────────────────────────────────┘');
  
  return lines.join('\n');
}

export default {
  getConfigDir,
  getConfigPath,
  getKeystorePath,
  loadConfig,
  saveConfig,
  setConfigValue,
  getConfigValue,
  getChainConfig,
  getProfileConfig,
  saveProfileConfig,
  getDeploymentRecord,
  addDeploymentRecord,
  saveDeploymentRecord,
  validateConfig,
  formatConfig,
};

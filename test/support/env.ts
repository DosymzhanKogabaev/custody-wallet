// Defaults for integration tests. CI or a developer can override any of them.
// The keys below are throwaway development keys, never used with real funds.

export const DEV_DEPOSIT_MNEMONIC = 'scatter nation whisper kick scrub grief love what approve mean suspect spray';

const defaults: Record<string, string> = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgres://wallet:wallet@localhost:55432/wallet_test',
  API_KEY: 'test-api-key-0123456789abcdef0123456789',
  CHAIN_ID: '31337',
  NATIVE_SYMBOL: 'ETH',
  TOKENS: 'TUSD:0x5FbDB2315678afecb367f032d93F642f64180aa3:6:1000000',
  RPC_URL: 'http://127.0.0.1:58545',
  CONFIRMATIONS: '3',
  MAX_REORG_DEPTH: '16',
  INDEXER_POLL_INTERVAL_MS: '100',
  DEPOSIT_XPUB:
    'xpub6CzSmYb2ky2T6fK413p1yEjCG4sjoCuzw6C37d3XAshNSLtD98gqqp6etTQ6S2YrhT6yR6WrezTBc2GnU1zA9uBftsVG5KPYaGXP51LWDRD',
};

for (const [key, value] of Object.entries(defaults)) {
  process.env[key] ??= value;
}

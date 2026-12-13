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
  WITHDRAWAL_LIMITS: 'ETH:5000000000000000000:10000000000000000000,TUSD:100000000:300000000',
  // Dev hot wallet: account 1 (m/44'/60'/1'/0/0) of the dev mnemonic above.
  HOT_WALLET_PRIVATE_KEY: '0x8c6faaf190e607ff7e7551aca1cbc4a0b209d8c8cdb7e75d7bdf95e494c77b35',
  WITHDRAWAL_REBROADCAST_MS: '1000',
  KAFKA_BROKERS: 'localhost:59092',
  // Each run gets fresh topics and consumer groups, so leftovers of an earlier run are never read.
  KAFKA_TOPIC_PREFIX: `test-${Date.now()}`,
  OUTBOX_POLL_INTERVAL_MS: '50',
  WEBHOOK_SECRET: 'whsec_dGVzdC13ZWJob29rLXNlY3JldC0wMTIzNDU2Nzg5YWJjZGVm',
  WEBHOOK_TIMEOUT_MS: '2000',
  WEBHOOK_RETRY_DELAYS_MS: '200,400',
  DEPOSIT_XPUB:
    'xpub6CzSmYb2ky2T6fK413p1yEjCG4sjoCuzw6C37d3XAshNSLtD98gqqp6etTQ6S2YrhT6yR6WrezTBc2GnU1zA9uBftsVG5KPYaGXP51LWDRD',
};

for (const [key, value] of Object.entries(defaults)) {
  process.env[key] ??= value;
}

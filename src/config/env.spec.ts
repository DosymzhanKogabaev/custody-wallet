import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const base = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  API_KEY: 'x'.repeat(32),
  CHAIN_ID: '31337',
  DEPOSIT_XPUB: 'xpub-placeholder',
  RPC_URL: 'http://localhost:8545',
};

describe('loadEnv', () => {
  it('parses tokens and applies defaults', () => {
    const env = loadEnv({
      ...base,
      TOKENS:
        'TUSD:0x5fbdb2315678afecb367f032d93f642f64180aa3:6:1000000, WETH:0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2:18',
    });
    expect(env.PORT).toBe(3000);
    expect(env.NATIVE_SYMBOL).toBe('ETH');
    expect(env.CONFIRMATIONS).toBe(12);
    expect(env.WORKERS).toEqual([]);
    expect(env.TOKENS).toEqual([
      // Addresses come out EIP-55 checksummed whatever the input case.
      {
        symbol: 'TUSD',
        contractAddress: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
        decimals: 6,
        minDeposit: 1_000_000n,
      },
      { symbol: 'WETH', contractAddress: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18, minDeposit: 0n },
    ]);
  });

  it('parses withdrawal limits per asset', () => {
    const env = loadEnv({ ...base, WITHDRAWAL_LIMITS: 'ETH:10:100' });
    expect(env.WITHDRAWAL_LIMITS.get('ETH')).toEqual({ maxPerTransaction: 10n, maxPerDay: 100n });
    expect(env.WITHDRAWAL_LIMITS.has('TUSD')).toBe(false);
  });

  it('parses Kafka and webhook settings with defaults', () => {
    const env = loadEnv({ ...base, KAFKA_BROKERS: 'a:9092, b:9092' });
    expect(env.KAFKA_BROKERS).toEqual(['a:9092', 'b:9092']);
    expect(env.KAFKA_TOPIC_PREFIX).toBe('wallet');
    expect(env.WEBHOOK_RETRY_DELAYS_MS).toEqual([5_000, 30_000, 300_000]);
    expect(loadEnv({ ...base, WEBHOOK_RETRY_DELAYS_MS: '100, 200' }).WEBHOOK_RETRY_DELAYS_MS).toEqual([100, 200]);
  });

  it('parses the worker list', () => {
    expect(loadEnv({ ...base, WORKERS: ' indexer ' }).WORKERS).toEqual(['indexer']);
  });

  it.each([
    ['a short API key', { API_KEY: 'short' }],
    ['a bad token address', { TOKENS: 'TUSD:0x123:6' }],
    ['a lowercase symbol', { TOKENS: 'tusd:0x5FbDB2315678afecb367f032d93F642f64180aa3:6' }],
    ['fractional decimals', { TOKENS: 'TUSD:0x5FbDB2315678afecb367f032d93F642f64180aa3:6.5' }],
    ['a non-postgres database url', { DATABASE_URL: 'mysql://localhost/db' }],
    ['a websocket RPC url', { RPC_URL: 'ws://localhost:8545' }],
    ['an unknown worker', { WORKERS: 'indexer,miner' }],
    ['a reorg window shorter than the confirmation depth', { CONFIRMATIONS: '20', MAX_REORG_DEPTH: '10' }],
    ['a withdrawal limit for an unknown asset', { WITHDRAWAL_LIMITS: 'DOGE:1:10' }],
    ['a per-withdrawal limit above the daily one', { WITHDRAWAL_LIMITS: 'ETH:11:10' }],
    ['the withdrawals worker without a hot wallet key', { WORKERS: 'withdrawals' }],
    ['a malformed hot wallet key', { HOT_WALLET_PRIVATE_KEY: '0x1234' }],
    ['the outbox worker without brokers', { WORKERS: 'outbox' }],
    ['the webhooks worker without a URL and secret', { WORKERS: 'webhooks', KAFKA_BROKERS: 'a:9092' }],
    ['a webhook secret without the whsec_ prefix', { WEBHOOK_SECRET: 'c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0' }],
    ['a broker without a port', { KAFKA_BROKERS: 'localhost' }],
    ['an empty retry schedule', { WEBHOOK_RETRY_DELAYS_MS: '' }],
  ])('rejects %s', (_name, override) => {
    expect(() => loadEnv({ ...base, ...override })).toThrow(/Invalid environment/);
  });
});

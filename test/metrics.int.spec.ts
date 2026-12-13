import { parseEther, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AssetsService } from '../src/assets/assets.service.js';
import { indexerState } from '../src/db/schema.js';
import { DepositIndexer } from '../src/deposits/deposit-indexer.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { UsersService } from '../src/users/users.service.js';
import { HOT_WALLET, type HotWallet } from '../src/wallet/hot-wallet.js';
import { WithdrawalsService } from '../src/withdrawals/withdrawals.service.js';
import { createTestApp, resetDatabase, type TestApp } from './support/app.js';
import { TestChain } from './support/chain.js';

interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** Parses the Prometheus text format, enough for these tests. */
function parse(text: string): Sample[] {
  return text
    .split('\n')
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const match = /^([a-zA-Z_:][\w:]*)(?:\{(.*)\})? (\S+)$/.exec(line);
      if (!match) throw new Error(`Unexpected line: ${line}`);
      const labels = Object.fromEntries([...(match[2] ?? '').matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
      return { name: match[1]!, labels, value: Number(match[3]) };
    });
}

function value(samples: Sample[], name: string, labels: Record<string, string> = {}): number | undefined {
  return samples.find(
    (sample) => sample.name === name && Object.entries(labels).every(([key, v]) => sample.labels[key] === v),
  )?.value;
}

describe('Metrics', () => {
  let t: TestApp;
  let chain: TestChain;
  let clean: Hex;
  let hot: Address;

  beforeAll(async () => {
    t = await createTestApp();
    chain = new TestChain();
    await chain.installToken();
    hot = t.app.get<HotWallet>(HOT_WALLET).address;
    clean = await chain.snapshot();
  });

  afterAll(() => t.close());

  beforeEach(async () => {
    await chain.revert(clean);
    clean = await chain.snapshot();
    await resetDatabase(t.db);
  });

  async function scrape(app = t.app): Promise<Sample[]> {
    const response = await app.getHttpAdapter().getInstance().inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    return parse(response.body);
  }

  async function fund(externalId: string, eth: string): Promise<string> {
    const { user } = await t.app.get(UsersService).upsert(externalId);
    const ledger = t.app.get(LedgerService);
    const asset = t.app.get(AssetsService).getBySymbol('ETH');
    await t.db.transaction(async (tx) => {
      const { available } = await ledger.userAccounts(tx, user.id, asset.id);
      const custody = await ledger.systemAccount(tx, asset.id, 'custody');
      await ledger.post(tx, {
        kind: 'deposit',
        idempotencyKey: `test-deposit:${externalId}`,
        lines: [
          { accountId: available, amount: parseEther(eth) },
          { accountId: custody, amount: -parseEther(eth) },
        ],
      });
    });
    return user.id;
  }

  it('is served without the API key and labels requests by route pattern, not by URL', async () => {
    const http = t.app.getHttpAdapter().getInstance();
    const headers = { authorization: `Bearer ${process.env.API_KEY}` };
    await http.inject({ method: 'PUT', url: '/v1/users/player-with-a-unique-id', headers });
    await http.inject({ method: 'GET', url: '/v1/users/nobody', headers });
    await http.inject({ method: 'GET', url: '/no-such-route', headers });

    const samples = await scrape();
    const count = (route: string, status: string, method: string) =>
      value(samples, 'wallet_http_request_duration_seconds_count', { route, status, method });
    expect(count('/v1/users/:externalId', '201', 'PUT')).toBe(1);
    expect(count('/v1/users/:externalId', '404', 'GET')).toBe(1);
    expect(count('unmatched', '404', 'GET')).toBe(1);
    expect(samples.some((sample) => Object.values(sample.labels).some((v) => v.includes('player-with')))).toBe(false);
    expect(value(samples, 'process_cpu_user_seconds_total')).toBeGreaterThan(0);
  });

  it('reports the indexer position against the chain head, and a halt', async () => {
    const indexer = t.app.get(DepositIndexer);
    while ((await indexer.tick()) !== 'idle');
    const head = Number(await chain.head());

    let samples = await scrape();
    expect(value(samples, 'wallet_chain_head_block')).toBe(head);
    expect(value(samples, 'wallet_indexer_block')).toBe(head);
    expect(value(samples, 'wallet_indexer_halted')).toBe(0);

    await chain.mine(5);
    // What the indexer records when it stops itself after a reorg deeper than it may undo.
    await t.db
      .insert(indexerState)
      .values({ chainId: Number(process.env.CHAIN_ID), haltedReason: 'test', haltedAt: new Date() });
    samples = await scrape();
    expect(value(samples, 'wallet_chain_head_block')! - value(samples, 'wallet_indexer_block')!).toBe(5);
    expect(value(samples, 'wallet_indexer_halted')).toBe(1);
  });

  it('reports open withdrawals, what the hot wallet must cover, and its balance', async () => {
    // Set both balances: the chain is shared with other test files, which fund the hot wallet too.
    await chain.setEthBalance(hot, parseEther('0.5'));
    await chain.setTokenBalance(hot, 1_500_000n);
    const userId = await fund('alice', '3');
    const withdrawals = t.app.get(WithdrawalsService);
    const eth = t.app.get(AssetsService).getBySymbol('ETH');
    const to = privateKeyToAccount(generatePrivateKey()).address;
    const request = (key: string, amount: string) =>
      withdrawals.request({ userId, idempotencyKey: key, asset: eth, amount: parseEther(amount), to });
    await request('w1', '0.75');
    await request('w2', '1');
    const { withdrawal: cancelled } = await request('w3', '0.5');
    await withdrawals.cancel(cancelled.id);

    const samples = await scrape();
    expect(value(samples, 'wallet_withdrawals_open', { status: 'pending' })).toBe(2);
    expect(value(samples, 'wallet_withdrawals_open', { status: 'broadcast' })).toBe(0);
    expect(value(samples, 'wallet_withdrawals_oldest_open_age_seconds')).toBeGreaterThanOrEqual(0);
    expect(value(samples, 'wallet_withdrawals_queued_amount', { asset: 'ETH' })).toBe(1.75);
    expect(value(samples, 'wallet_withdrawals_queued_amount', { asset: 'TUSD' })).toBe(0);
    // The alert "hot wallet cannot cover queued withdrawals" compares these two.
    expect(value(samples, 'wallet_hot_wallet_balance', { asset: 'ETH' })).toBe(0.5);
    expect(value(samples, 'wallet_hot_wallet_balance', { asset: 'TUSD' })).toBe(1.5);
    // The cancellation wrote an event that no relay has published.
    expect(value(samples, 'wallet_outbox_unpublished')).toBe(1);
    expect(value(samples, 'wallet_outbox_oldest_unpublished_age_seconds')).toBeGreaterThanOrEqual(0);
  });

  it('drops the node gauges and reports the node down when it cannot be reached', async () => {
    const rpcUrl = process.env.RPC_URL;
    process.env.RPC_URL = 'http://127.0.0.1:9';
    const unreachable = await createTestApp().finally(() => {
      process.env.RPC_URL = rpcUrl;
    });
    try {
      const samples = await scrape(unreachable.app);
      expect(value(samples, 'wallet_dependency_up', { dependency: 'node' })).toBe(0);
      expect(value(samples, 'wallet_dependency_up', { dependency: 'database' })).toBe(1);
      expect(value(samples, 'wallet_chain_head_block')).toBeUndefined();
      expect(value(samples, 'wallet_withdrawals_open', { status: 'pending' })).toBe(0);
    } finally {
      await unreachable.close();
    }
  });
});

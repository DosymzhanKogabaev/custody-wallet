import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mnemonicToAccount } from 'viem/accounts';
import { AssetsService } from '../src/assets/assets.service.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { auth, createTestApp, resetDatabase, TestApp } from './support/app.js';
import { DEV_DEPOSIT_MNEMONIC } from './support/env.js';

interface EntriesPage {
  data: { amount: string }[];
  nextCursor: number | null;
}

describe('Users API (HTTP)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(() => t.close());

  beforeEach(() => resetDatabase(t.db));

  const request = (method: 'GET' | 'PUT', url: string, headers: Record<string, string> = auth()) =>
    t.app.inject({ method, url, headers });

  describe('authentication', () => {
    it('rejects requests without the API key', async () => {
      const response = await request('GET', '/v1/assets', {});
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: { code: 'unauthorized', message: 'Missing or invalid API key' } });
    });

    it('rejects a wrong API key', async () => {
      const response = await request('GET', '/v1/assets', { authorization: 'Bearer not-the-key' });
      expect(response.statusCode).toBe(401);
    });

    it('serves health checks without a key', async () => {
      expect((await request('GET', '/health/live', {})).statusCode).toBe(200);
      expect((await request('GET', '/health/ready', {})).json()).toEqual({ status: 'ok' });
    });
  });

  it('keeps the request id the caller or nginx sent, and makes one otherwise', async () => {
    const given = await request('GET', '/v1/assets', { ...auth(), 'x-request-id': 'trace-123' });
    expect(given.headers['x-request-id']).toBe('trace-123');
    // Even a rejected request carries it, so a failure can be traced too.
    const rejected = await request('GET', '/v1/assets', { 'x-request-id': 'trace-456' });
    expect(rejected.headers['x-request-id']).toBe('trace-456');

    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect((await request('GET', '/v1/assets')).headers['x-request-id']).toMatch(uuid);
    // Nothing that could smuggle a line break or a huge value into the logs.
    for (const unsafe of ['x'.repeat(129), 'a b', 'a\u0000b']) {
      const response = await request('GET', '/v1/assets', { ...auth(), 'x-request-id': unsafe });
      expect(response.headers['x-request-id']).toMatch(uuid);
    }
  });

  it('lists the configured assets', async () => {
    const response = await request('GET', '/v1/assets');
    expect(response.json().data).toEqual([
      { symbol: 'ETH', chainId: 31337, contractAddress: null, decimals: 18, minDeposit: '0' },
      {
        symbol: 'TUSD',
        chainId: 31337,
        contractAddress: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
        decimals: 6,
        minDeposit: '1000000',
      },
    ]);
  });

  it('creates a user with an HD deposit address, then returns the same user on retry', async () => {
    const created = await request('PUT', '/v1/users/player-42');
    expect(created.statusCode).toBe(201);
    const body = created.json();
    // The first user gets index 0 of m/44'/60'/0'/0/i, derived from the xpub alone.
    expect(body.depositAddress).toBe(mnemonicToAccount(DEV_DEPOSIT_MNEMONIC, { addressIndex: 0 }).address);
    expect(body.balances).toEqual([
      { asset: 'ETH', decimals: 18, available: '0', held: '0', total: '0' },
      { asset: 'TUSD', decimals: 6, available: '0', held: '0', total: '0' },
    ]);

    const retried = await request('PUT', '/v1/users/player-42');
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({ id: body.id, depositAddress: body.depositAddress });
  });

  it('creates one user and one address when the same user is created concurrently', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, () => request('PUT', '/v1/users/racer')));

    expect(responses.filter((response) => response.statusCode === 201)).toHaveLength(1);
    expect(new Set(responses.map((response) => response.json<{ id: string }>().id)).size).toBe(1);
    expect(new Set(responses.map((response) => response.json<{ depositAddress: string }>().depositAddress)).size).toBe(
      1,
    );
  });

  it('gives every user a distinct address', async () => {
    const a = (await request('PUT', '/v1/users/a')).json();
    const b = (await request('PUT', '/v1/users/b')).json();
    expect(a.depositAddress).not.toBe(b.depositAddress);
  });

  it('returns 404 with the common error shape for an unknown user', async () => {
    const response = await request('GET', '/v1/users/nobody');
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'not_found', message: 'User nobody not found' } });
  });

  it.each([
    ['too long', 'x'.repeat(129)],
    ['with forbidden characters', 'bad%20id'],
  ])('rejects an external id that is %s', async (_name, externalId) => {
    const response = await request('PUT', `/v1/users/${externalId}`);
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('bad_request');
  });

  it('pages through ledger entries newest first', async () => {
    const userId = (await request('PUT', '/v1/users/pager')).json().id as string;
    const ledger = t.app.get(LedgerService);
    const ethId = t.app.get(AssetsService).getBySymbol('ETH').id;
    const { available } = await ledger.userAccounts(t.db, userId, ethId);
    const custody = await ledger.systemAccount(t.db, ethId, 'custody');
    for (let i = 1; i <= 3; i++) {
      await t.db.transaction((tx) =>
        ledger.post(tx, {
          kind: 'deposit',
          idempotencyKey: `dep-${i}`,
          metadata: { n: i },
          lines: [
            { accountId: available, amount: BigInt(i) },
            { accountId: custody, amount: -BigInt(i) },
          ],
        }),
      );
    }

    const firstPage = (await request('GET', '/v1/users/pager/entries?limit=2')).json<EntriesPage>();
    expect(firstPage.data.map((entry) => entry.amount)).toEqual(['3', '2']);
    expect(firstPage.data[0]).toMatchObject({ type: 'deposit', asset: 'ETH', bucket: 'available', balanceAfter: '6' });

    const secondPage = (
      await request('GET', `/v1/users/pager/entries?limit=2&before=${firstPage.nextCursor}`)
    ).json<EntriesPage>();
    expect(secondPage.data.map((entry) => entry.amount)).toEqual(['1']);
    expect(secondPage.nextCursor).toBeNull();

    const balances = (await request('GET', '/v1/users/pager')).json().balances;
    expect(balances[0]).toEqual({ asset: 'ETH', decimals: 18, available: '6', held: '0', total: '6' });
  });
});

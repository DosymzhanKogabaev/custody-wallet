import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { createWalletClient, http, parseEther, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AssetsService } from '../src/assets/assets.service.js';
import { ledgerAccounts, outboxEvents, withdrawals } from '../src/db/schema.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { UsersService } from '../src/users/users.service.js';
import { HOT_WALLET, type HotWallet } from '../src/wallet/hot-wallet.js';
import { NonceConflictError, WithdrawalProcessor } from '../src/withdrawals/withdrawal-processor.js';
import { assertLedgerConsistent, auth, createTestApp, resetDatabase, type TestApp } from './support/app.js';
import { TestChain } from './support/chain.js';

const CONFIRMATIONS = Number(process.env.CONFIRMATIONS);
const TUSD = (whole: number) => BigInt(whole) * 1_000_000n;

interface WithdrawalBody {
  id: string;
  status: string;
  amount: string;
  txHash: string | null;
  nonce: number | null;
  fee: string | null;
}

describe('Withdrawals', () => {
  let t: TestApp;
  let chain: TestChain;
  let processor: WithdrawalProcessor;
  let hot: Address;
  let clean: Hex;

  beforeAll(async () => {
    t = await createTestApp();
    processor = t.app.get(WithdrawalProcessor);
    hot = t.app.get<HotWallet>(HOT_WALLET).address;
    chain = new TestChain();
    await chain.installToken();
    clean = await chain.snapshot();
  });

  afterAll(async () => {
    await t.close();
  });

  beforeEach(async () => {
    await chain.revert(clean);
    clean = await chain.snapshot();
    await resetDatabase(t.db);
    await chain.setEthBalance(hot, parseEther('100'));
    await chain.mintToken(hot, TUSD(1_000_000));
  });

  const external = (): Address => privateKeyToAccount(generatePrivateKey()).address;

  async function fundedUser(externalId: string, symbol: string, amount: bigint): Promise<string> {
    const { user } = await t.app.get(UsersService).upsert(externalId);
    const ledger = t.app.get(LedgerService);
    const assetId = t.app.get(AssetsService).getBySymbol(symbol).id;
    await t.db.transaction(async (tx) => {
      const { available } = await ledger.userAccounts(tx, user.id, assetId);
      const custody = await ledger.systemAccount(tx, assetId, 'custody');
      await ledger.post(tx, {
        kind: 'deposit',
        idempotencyKey: `test-deposit:${randomUUID()}`,
        lines: [
          { accountId: available, amount },
          { accountId: custody, amount: -amount },
        ],
      });
    });
    return user.id;
  }

  async function withdraw(user: string, body: { asset: string; amount: bigint | string; to: string }, key?: string) {
    const response = await t.app.inject({
      method: 'POST',
      url: `/v1/users/${user}/withdrawals`,
      headers: { ...auth(), ...(key === '' ? {} : { 'idempotency-key': key ?? randomUUID() }) },
      payload: { ...body, amount: body.amount.toString() },
    });
    return { status: response.statusCode, body: response.json<WithdrawalBody & { error: { code: string } }>() };
  }

  async function balances(externalId: string, symbol: string) {
    const response = await t.app.inject({ method: 'GET', url: `/v1/users/${externalId}`, headers: auth() });
    const balance = response
      .json<{ balances: { asset: string; available: string; held: string }[] }>()
      .balances.find((entry) => entry.asset === symbol)!;
    return { available: BigInt(balance.available), held: BigInt(balance.held) };
  }

  async function withdrawal(id: string) {
    const [row] = await t.db.select().from(withdrawals).where(eq(withdrawals.id, id));
    return row!;
  }

  async function networkFees(): Promise<bigint> {
    const ethId = t.app.get(AssetsService).getBySymbol('ETH').id;
    const [row] = await t.db
      .select({ balance: ledgerAccounts.balance })
      .from(ledgerAccounts)
      .where(and(eq(ledgerAccounts.assetId, ethId), eq(ledgerAccounts.kind, 'network_fees')));
    return row?.balance ?? 0n;
  }

  describe('requests (API)', () => {
    it('holds the amount and returns the same withdrawal on retry', async () => {
      await fundedUser('alice', 'ETH', parseEther('2'));
      const to = external();

      const first = await withdraw('alice', { asset: 'ETH', amount: parseEther('0.5'), to }, 'w-1');
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ status: 'pending', amount: parseEther('0.5').toString(), to });
      expect(await balances('alice', 'ETH')).toEqual({ available: parseEther('1.5'), held: parseEther('0.5') });

      const retry = await withdraw('alice', { asset: 'ETH', amount: parseEther('0.5'), to }, 'w-1');
      expect(retry.status).toBe(200);
      expect(retry.body.id).toBe(first.body.id);
      expect(await balances('alice', 'ETH')).toEqual({ available: parseEther('1.5'), held: parseEther('0.5') });

      const reused = await withdraw('alice', { asset: 'ETH', amount: parseEther('0.6'), to }, 'w-1');
      expect(reused.status).toBe(409);
      expect(reused.body.error.code).toBe('idempotency_conflict');
      await assertLedgerConsistent(t.db);
    });

    it('rejects a withdrawal the user cannot afford and leaves no trace of it', async () => {
      await fundedUser('alice', 'ETH', parseEther('1'));
      const response = await withdraw('alice', { asset: 'ETH', amount: parseEther('1.01'), to: external() });
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('insufficient_funds');
      expect(await t.db.select().from(withdrawals)).toHaveLength(0);
      expect(await balances('alice', 'ETH')).toEqual({ available: parseEther('1'), held: 0n });
    });

    it('enforces the per-withdrawal and daily limits, not counting cancelled withdrawals', async () => {
      await fundedUser('alice', 'TUSD', TUSD(1_000));
      const to = external();

      const tooBig = await withdraw('alice', { asset: 'TUSD', amount: TUSD(100) + 1n, to });
      expect(tooBig.status).toBe(422);
      expect(tooBig.body.error.code).toBe('limit_exceeded');

      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const response = await withdraw('alice', { asset: 'TUSD', amount: TUSD(100), to });
        expect(response.status).toBe(201);
        ids.push(response.body.id);
      }
      const overDaily = await withdraw('alice', { asset: 'TUSD', amount: 1_000_000n, to });
      expect(overDaily.status).toBe(422);
      expect(overDaily.body.error).toMatchObject({
        code: 'limit_exceeded',
        details: { usedToday: TUSD(300).toString() },
      });

      await t.app.inject({ method: 'POST', url: `/v1/withdrawals/${ids[0]}/cancel`, headers: auth() });
      expect((await withdraw('alice', { asset: 'TUSD', amount: TUSD(100), to })).status).toBe(201);
    });

    it('keeps concurrent requests within the daily limit', async () => {
      await fundedUser('alice', 'TUSD', TUSD(1_000));
      const to = external();
      const responses = await Promise.all(
        Array.from({ length: 10 }, () => withdraw('alice', { asset: 'TUSD', amount: TUSD(100), to })),
      );
      expect(responses.filter((response) => response.status === 201)).toHaveLength(3);
      expect(responses.filter((response) => response.body.error?.code === 'limit_exceeded')).toHaveLength(7);
      expect(await balances('alice', 'TUSD')).toEqual({ available: TUSD(700), held: TUSD(300) });
    });

    it('validates the request', async () => {
      await fundedUser('alice', 'ETH', parseEther('1'));
      const to = external();
      const own = (await t.app.get(UsersService).upsert('bob')).user.depositAddress;
      const cases: [Parameters<typeof withdraw>[1], string | undefined, number, string][] = [
        [{ asset: 'ETH', amount: '1', to }, '', 400, 'bad_request'],
        [{ asset: 'ETH', amount: '0', to }, undefined, 400, 'bad_request'],
        [{ asset: 'ETH', amount: '1.5', to }, undefined, 400, 'bad_request'],
        [{ asset: 'ETH', amount: '1', to: '0x1234' }, undefined, 400, 'bad_request'],
        [
          { asset: 'ETH', amount: '1', to: to.slice(0, -1) + (to.endsWith('a') ? 'B' : 'a') },
          undefined,
          400,
          'bad_request',
        ],
        [{ asset: 'DOGE', amount: '1', to }, undefined, 404, 'not_found'],
        [{ asset: 'ETH', amount: '1', to: own }, undefined, 422, 'internal_address'],
      ];
      for (const [body, key, status, code] of cases) {
        const response = await withdraw('alice', body, key);
        expect([response.status, response.body.error?.code], JSON.stringify(body)).toEqual([status, code]);
      }
    });

    it('cancels a withdrawal only before it is signed', async () => {
      await fundedUser('alice', 'ETH', parseEther('1'));
      const first = await withdraw('alice', { asset: 'ETH', amount: parseEther('0.4'), to: external() });
      const cancel = (id: string) =>
        t.app.inject({ method: 'POST', url: `/v1/withdrawals/${id}/cancel`, headers: auth() });

      expect((await cancel(first.body.id)).json<WithdrawalBody>().status).toBe('cancelled');
      expect((await cancel(first.body.id)).statusCode).toBe(200);
      expect(await balances('alice', 'ETH')).toEqual({ available: parseEther('1'), held: 0n });

      const second = await withdraw('alice', { asset: 'ETH', amount: parseEther('0.4'), to: external() });
      await processor.signPending();
      const late = await cancel(second.body.id);
      expect(late.statusCode).toBe(409);
      expect(late.json<{ error: { code: string } }>().error.code).toBe('invalid_state');
      await assertLedgerConsistent(t.db);
    });
  });

  describe('sending (Anvil)', () => {
    it('sends a native withdrawal, settles it after confirmations and books the gas', async () => {
      await fundedUser('alice', 'ETH', parseEther('2'));
      const to = external();
      const hotBefore = await chain.ethBalance(hot);
      const { body } = await withdraw('alice', { asset: 'ETH', amount: parseEther('1'), to });

      await processor.tick();
      expect((await withdrawal(body.id)).status).toBe('broadcast');
      expect(await chain.ethBalance(to)).toBe(parseEther('1'));

      await chain.mine(CONFIRMATIONS - 1);
      await processor.tick();
      const done = await withdrawal(body.id);
      expect(done.status).toBe('confirmed');
      expect(done.fee).toBeGreaterThan(0n);
      // The ledger's fee is exactly what the hot wallet paid beyond the amount.
      expect(hotBefore - (await chain.ethBalance(hot))).toBe(parseEther('1') + done.fee!);
      expect(await networkFees()).toBe(-done.fee!);
      expect(await balances('alice', 'ETH')).toEqual({ available: parseEther('1'), held: 0n });
      await assertLedgerConsistent(t.db);
    });

    it('sends a token withdrawal and books its gas in the native coin', async () => {
      await fundedUser('alice', 'TUSD', TUSD(80));
      const to = external();
      const { body } = await withdraw('alice', { asset: 'TUSD', amount: TUSD(50), to });

      await processor.tick();
      await chain.mine(CONFIRMATIONS - 1);
      await processor.tick();

      const done = await withdrawal(body.id);
      expect(done.status).toBe('confirmed');
      expect(await chain.tokenBalance(to)).toBe(TUSD(50));
      expect(await networkFees()).toBe(-done.fee!);
      expect(await balances('alice', 'TUSD')).toEqual({ available: TUSD(30), held: 0n });
      await assertLedgerConsistent(t.db);
    });

    it('stores signed transactions first, so a crash before or after sending never pays twice', async () => {
      await fundedUser('alice', 'ETH', parseEther('3'));
      const to = external();
      const startNonce = await chain.nonceOf(hot);
      for (const amount of ['0.1', '0.2', '0.3']) {
        await withdraw('alice', { asset: 'ETH', amount: parseEther(amount), to });
      }

      // The process "dies" right after signing: nothing has reached the chain yet.
      expect(await processor.signPending()).toBe(3);
      const signed = await t.db.select().from(withdrawals).orderBy(withdrawals.nonce);
      expect(signed.map((row) => [row.status, row.nonce])).toEqual([
        ['signed', startNonce],
        ['signed', startNonce + 1],
        ['signed', startNonce + 2],
      ]);
      expect(await chain.nonceOf(hot)).toBe(startNonce);

      // After restart, the stored transactions are sent as they are.
      await processor.tick();
      expect(await chain.nonceOf(hot)).toBe(startNonce + 3);
      expect(await chain.ethBalance(to)).toBe(parseEther('0.6'));

      // Now the process "dies" after sending but before recording it, and sends again on restart.
      await t.db.execute(sql`UPDATE withdrawals SET status = 'signed' WHERE status = 'broadcast'`);
      await processor.tick();
      expect(await chain.ethBalance(to)).toBe(parseEther('0.6'));

      await chain.mine(CONFIRMATIONS);
      await processor.tick();
      const done = await t.db.select().from(withdrawals);
      expect(done.every((row) => row.status === 'confirmed')).toBe(true);
      // The re-send after the second crash did not announce the withdrawals again.
      const announced = await t.db.select({ type: outboxEvents.type }).from(outboxEvents);
      expect(announced.filter((event) => event.type === 'withdrawal.broadcast')).toHaveLength(3);
      expect(announced.filter((event) => event.type === 'withdrawal.confirmed')).toHaveLength(3);
      expect(await balances('alice', 'ETH')).toEqual({ available: parseEther('2.4'), held: 0n });
      await assertLedgerConsistent(t.db);
    });

    it('leaves a withdrawal pending while the hot wallet cannot pay for it', async () => {
      await fundedUser('alice', 'ETH', parseEther('2'));
      await chain.setEthBalance(hot, parseEther('0.5'));
      const { body } = await withdraw('alice', { asset: 'ETH', amount: parseEther('1'), to: external() });

      await processor.tick();
      expect((await withdrawal(body.id)).status).toBe('pending');

      await chain.setEthBalance(hot, parseEther('10'));
      await processor.tick();
      expect((await withdrawal(body.id)).status).toBe('broadcast');
    });

    it('releases the hold when the transaction reverts, but still books the gas', async () => {
      await fundedUser('alice', 'TUSD', TUSD(80));
      const { body } = await withdraw('alice', { asset: 'TUSD', amount: TUSD(50), to: external() });
      await processor.signPending();

      // Between signing and mining, the hot wallet's tokens disappear, so the transfer reverts.
      await chain.setTokenBalance(hot, 0n);
      await processor.tick();
      await chain.mine(CONFIRMATIONS - 1);
      await processor.tick();

      const done = await withdrawal(body.id);
      expect(done.status).toBe('failed');
      expect(done.failureReason).toMatch(/reverted/);
      expect(done.fee).toBeGreaterThan(0n);
      expect(await networkFees()).toBe(-done.fee!);
      expect(await balances('alice', 'TUSD')).toEqual({ available: TUSD(80), held: 0n });
      await assertLedgerConsistent(t.db);
    });

    it('sends the same transaction again when the node dropped it', async () => {
      await fundedUser('alice', 'ETH', parseEther('1'));
      await chain.control.setAutomine(false);
      try {
        const { body } = await withdraw('alice', { asset: 'ETH', amount: parseEther('0.5'), to: external() });
        await processor.tick();
        const sent = await withdrawal(body.id);
        expect(sent.status).toBe('broadcast');

        await chain.control.dropTransaction({ hash: sent.txHash as Hex });
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        await processor.tick();
        await chain.mine(CONFIRMATIONS);
        await processor.tick();

        const done = await withdrawal(body.id);
        expect(done.status).toBe('confirmed');
        expect(done.txHash).toBe(sent.txHash);
      } finally {
        await chain.control.setAutomine(true);
      }
    });

    it('stops signing when something else has sent from the hot wallet', async () => {
      await fundedUser('alice', 'ETH', parseEther('2'));
      await withdraw('alice', { asset: 'ETH', amount: parseEther('0.1'), to: external() });
      await processor.tick();

      // Someone uses the hot key outside the service.
      const key = process.env.HOT_WALLET_PRIVATE_KEY as Hex;
      const intruder = createWalletClient({
        account: privateKeyToAccount(key),
        chain: chain.public.chain,
        transport: http(process.env.RPC_URL),
      });
      await chain.public.waitForTransactionReceipt({
        hash: await intruder.sendTransaction({ to: external(), value: 1n }),
        pollingInterval: 50,
      });

      const { body } = await withdraw('alice', { asset: 'ETH', amount: parseEther('0.1'), to: external() });
      await expect(processor.signPending()).rejects.toBeInstanceOf(NonceConflictError);
      expect((await withdrawal(body.id)).status).toBe('pending');
    });
  });
});

import { eq, sql } from 'drizzle-orm';
import { parseEther, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AssetsService } from '../src/assets/assets.service.js';
import { deposits, ledgerEntries } from '../src/db/schema.js';
import { DepositIndexer, type TickResult } from '../src/deposits/deposit-indexer.js';
import { DepositsService } from '../src/deposits/deposits.service.js';
import { UsersService } from '../src/users/users.service.js';
import { assertLedgerConsistent, createTestApp, resetDatabase, type TestApp } from './support/app.js';
import { TestChain } from './support/chain.js';

const CONFIRMATIONS = Number(process.env.CONFIRMATIONS);

describe('DepositIndexer (Anvil + PostgreSQL)', () => {
  let t: TestApp;
  let indexer: DepositIndexer;
  let chain: TestChain;
  let clean: Hex;

  beforeAll(async () => {
    t = await createTestApp();
    indexer = t.app.get(DepositIndexer);
    chain = new TestChain();
    await chain.installToken();
    clean = await chain.snapshot();
  });

  afterAll(async () => {
    await t.close();
  });

  beforeEach(async () => {
    // Every test starts from the same chain state and an empty database.
    await chain.revert(clean);
    clean = await chain.snapshot();
    await resetDatabase(t.db);
  });

  /** Ticks until the indexer has caught up with the node. */
  async function sync(): Promise<TickResult[]> {
    const results: TickResult[] = [];
    for (let i = 0; i < 200; i++) {
      const result = await indexer.tick();
      results.push(result);
      if (result === 'idle' || result === 'halted') return results;
    }
    throw new Error('indexer did not catch up');
  }

  async function newUser(externalId: string): Promise<{ id: string; address: Address }> {
    const { user } = await t.app.get(UsersService).upsert(externalId);
    return { id: user.id, address: user.depositAddress };
  }

  const depositsOf = (userId: string) => t.app.get(DepositsService).forUser(userId, 50);

  async function available(userId: string, symbol: string): Promise<bigint> {
    const balances = await t.app.get(UsersService).balances(userId);
    return balances.find((balance) => balance.asset === symbol)!.available;
  }

  it('credits a native deposit only once it has enough confirmations', async () => {
    const alice = await newUser('alice');
    await sync();

    await chain.sendEth(alice.address, parseEther('1.5'));
    await sync();
    expect(await depositsOf(alice.id)).toMatchObject([{ status: 'pending', confirmations: 1 }]);

    await chain.mine(CONFIRMATIONS - 2);
    await sync();
    expect(await depositsOf(alice.id)).toMatchObject([{ status: 'pending', confirmations: CONFIRMATIONS - 1 }]);
    expect(await available(alice.id, 'ETH')).toBe(0n);

    await chain.mine(1);
    await sync();
    expect(await depositsOf(alice.id)).toMatchObject([
      { status: 'credited', confirmations: CONFIRMATIONS, amount: parseEther('1.5') },
    ]);
    expect(await available(alice.id, 'ETH')).toBe(parseEther('1.5'));

    // Running on does not credit twice.
    await chain.mine(5);
    await sync();
    expect(await available(alice.id, 'ETH')).toBe(parseEther('1.5'));
    await assertLedgerConsistent(t.db);
  });

  it('credits token transfers, including mints, and ignores addresses that are not ours', async () => {
    const alice = await newUser('alice');
    await sync();

    await chain.mintToken(alice.address, 5_000_000n);
    await chain.mintToken('0x000000000000000000000000000000000000dEaD', 7_000_000n);
    await chain.mintToken(chain.payer.account.address, 10_000_000n);
    await chain.transferToken(alice.address, 2_500_000n);
    await chain.mine(CONFIRMATIONS);
    await sync();

    const found = await depositsOf(alice.id);
    expect(found).toHaveLength(2);
    expect(found.every((deposit) => deposit.status === 'credited' && deposit.logIndex !== null)).toBe(true);
    expect(await available(alice.id, 'TUSD')).toBe(7_500_000n);
    expect(await t.db.select().from(deposits)).toHaveLength(2);
  });

  it('records a deposit below the minimum without crediting it', async () => {
    const alice = await newUser('alice');
    const minimum = t.app.get(AssetsService).getBySymbol('TUSD').minDeposit;
    await sync();

    await chain.mintToken(alice.address, minimum - 1n);
    await chain.mine(CONFIRMATIONS);
    await sync();

    expect(await depositsOf(alice.id)).toMatchObject([{ status: 'below_minimum', amount: minimum - 1n }]);
    expect(await available(alice.id, 'TUSD')).toBe(0n);
  });

  it('orphans a pending deposit whose block is replaced by a reorg', async () => {
    const alice = await newUser('alice');
    await sync();
    const fork = await chain.snapshot();

    await chain.sendEth(alice.address, parseEther('1'));
    await sync();
    expect(await depositsOf(alice.id)).toMatchObject([{ status: 'pending' }]);

    // The block with the deposit is replaced by a longer chain without it.
    await chain.revert(fork);
    await chain.mine(CONFIRMATIONS + 2);
    const results = await sync();

    expect(results).toContain('reorged');
    expect(await depositsOf(alice.id)).toMatchObject([{ status: 'orphaned', confirmations: 0 }]);
    expect(await available(alice.id, 'ETH')).toBe(0n);
  });

  it('notices a replacement chain that is shorter than the indexed one', async () => {
    const alice = await newUser('alice');
    await sync();
    const fork = await chain.snapshot();

    await chain.sendEth(alice.address, parseEther('1'));
    await chain.mine(1);
    await sync();

    await chain.revert(fork);
    await chain.mine(1);
    const results = await sync();

    expect(results).toContain('reorged');
    expect(await depositsOf(alice.id)).toMatchObject([{ status: 'orphaned' }]);
  });

  it('credits a transaction mined again after a reorg exactly once', async () => {
    const alice = await newUser('alice');
    await sync();
    const fork = await chain.snapshot();

    const transfer = await chain.signEthTransfer(alice.address, parseEther('2'));
    await chain.broadcast(transfer);
    await sync();

    // On the new branch the same signed transaction lands one block later.
    await chain.revert(fork);
    await chain.mine(1);
    await chain.broadcast(transfer);
    await chain.mine(CONFIRMATIONS);
    await sync();

    const found = await depositsOf(alice.id);
    expect(found.map((deposit) => deposit.status).sort()).toEqual(['credited', 'orphaned']);
    expect(new Set(found.map((deposit) => deposit.txHash)).size).toBe(1);
    expect(await available(alice.id, 'ETH')).toBe(parseEther('2'));
    await assertLedgerConsistent(t.db);
  });

  it('halts instead of reversing a credited deposit when a reorg is deeper than the confirmations', async () => {
    const alice = await newUser('alice');
    await sync();
    const fork = await chain.snapshot();

    await chain.sendEth(alice.address, parseEther('3'));
    await chain.mine(CONFIRMATIONS);
    await sync();
    expect(await available(alice.id, 'ETH')).toBe(parseEther('3'));

    await chain.revert(fork);
    await chain.mine(CONFIRMATIONS + 3);
    await expect(indexer.tick()).rejects.toThrow(/removes credited deposit/);

    // Nothing was reversed or orphaned: an operator decides.
    expect(await depositsOf(alice.id)).toMatchObject([{ status: 'credited' }]);
    expect(await available(alice.id, 'ETH')).toBe(parseEther('3'));
  });

  it('run() follows the chain, records a halt and stops when aborted', async () => {
    const alice = await newUser('alice');
    const stop = new AbortController();
    const running = indexer.run(stop.signal);
    try {
      await waitFor(async () => (await t.db.execute(sql`SELECT 1 FROM chain_blocks`)).rows.length > 0);
      const fork = await chain.snapshot();
      await chain.sendEth(alice.address, parseEther('1'));
      await chain.mine(CONFIRMATIONS);
      await waitFor(async () => (await available(alice.id, 'ETH')) === parseEther('1'));

      await chain.revert(fork);
      await chain.mine(CONFIRMATIONS + 3);
      await waitFor(async () => (await indexer.haltedReason()) !== null);
      expect(await indexer.haltedReason()).toMatch(/removes credited deposit/);
      expect(await indexer.tick()).toBe('halted');
    } finally {
      stop.abort();
      await running;
    }
    const entries = await t.db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.amount, parseEther('1')));
    expect(entries).toHaveLength(1);
  });
});

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

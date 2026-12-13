import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { AssetsService } from '../src/assets/assets.service.js';
import { IdempotencyConflictError, InsufficientFundsError } from '../src/common/errors.js';
import { Database } from '../src/db/db.module.js';
import { asPgError } from '../src/db/pg-errors.js';
import { users } from '../src/db/schema.js';
import { LedgerService, UserAccountIds } from '../src/ledger/ledger.service.js';
import { InvalidPostingError } from '../src/ledger/posting.js';
import { assertLedgerConsistent, createTestApp, resetDatabase, TestApp } from './support/app.js';

describe('LedgerService (PostgreSQL)', () => {
  let t: TestApp;
  let db: Database;
  let ledger: LedgerService;
  let ethId: string;
  let tusdId: string;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.db;
    ledger = t.app.get(LedgerService);
    const assets = t.app.get(AssetsService);
    ethId = assets.getBySymbol('ETH').id;
    tusdId = assets.getBySymbol('TUSD').id;
  });

  afterAll(() => t.close());

  beforeEach(() => resetDatabase(db));

  afterEach(() => assertLedgerConsistent(db));

  async function newUser(externalId = 'u1'): Promise<string> {
    const [user] = await db.insert(users).values({ externalId }).returning();
    return user!.id;
  }

  async function accounts(userId: string, assetId = ethId): Promise<UserAccountIds & { custody: string }> {
    const ids = await ledger.userAccounts(db, userId, assetId);
    return { ...ids, custody: await ledger.systemAccount(db, assetId, 'custody') };
  }

  /** Credits a user the way a confirmed deposit does. */
  async function fund(userId: string, amount: bigint, key = `fund:${userId}:${amount}`) {
    const { available, custody } = await accounts(userId);
    return db.transaction((tx) =>
      ledger.post(tx, {
        kind: 'deposit',
        idempotencyKey: key,
        lines: [
          { accountId: available, amount },
          { accountId: custody, amount: -amount },
        ],
      }),
    );
  }

  async function balanceOf(accountId: string): Promise<bigint> {
    const result = await db.execute<{ balance: string }>(
      sql`SELECT balance FROM ledger_accounts WHERE id = ${accountId}`,
    );
    return BigInt(result.rows[0]!.balance);
  }

  it('moves money between accounts and records the balance after each entry', async () => {
    const userId = await newUser();
    const { available, held, custody } = await accounts(userId);
    await fund(userId, 100n);

    await db.transaction((tx) =>
      ledger.post(tx, {
        kind: 'withdrawal_hold',
        idempotencyKey: 'hold-1',
        lines: [
          { accountId: available, amount: -30n },
          { accountId: held, amount: 30n },
        ],
      }),
    );

    expect(await balanceOf(available)).toBe(70n);
    expect(await balanceOf(held)).toBe(30n);
    expect(await balanceOf(custody)).toBe(-100n);
    const [hold1, hold2, deposit] = (await ledger.userEntries(userId, { limit: 10 })).map((entry) => ({
      kind: entry.transactionKind,
      account: entry.accountKind,
      amount: entry.amount,
      balanceAfter: entry.balanceAfter,
    }));
    expect(deposit).toEqual({ kind: 'deposit', account: 'user_available', amount: 100n, balanceAfter: 100n });
    // Entries of one transaction are written in lock order (by account id), so their order is not fixed.
    expect([hold1, hold2]).toEqual(
      expect.arrayContaining([
        { kind: 'withdrawal_hold', account: 'user_available', amount: -30n, balanceAfter: 70n },
        { kind: 'withdrawal_hold', account: 'user_held', amount: 30n, balanceAfter: 30n },
      ]),
    );
  });

  it('stores amounts beyond 2^53 without losing precision', async () => {
    const userId = await newUser();
    const huge = 123_456_789_012_345_678_901_234_567_890n;
    await fund(userId, huge);
    const [balance] = await ledger.userBalances(userId);
    expect(balance?.available).toBe(huge);
  });

  it('posts an idempotency key once, however many times it is retried', async () => {
    const userId = await newUser();
    const first = await fund(userId, 50n, 'deposit:abc');
    const second = await fund(userId, 50n, 'deposit:abc');

    expect(first.created).toBe(true);
    expect(second).toEqual({ transactionId: first.transactionId, created: false });
    const [balance] = await ledger.userBalances(userId);
    expect(balance?.available).toBe(50n);
  });

  it('refuses an idempotency key reused for a different kind of operation', async () => {
    const userId = await newUser();
    const { available, held } = await accounts(userId);
    await fund(userId, 50n, 'shared-key');

    await expect(
      db.transaction((tx) =>
        ledger.post(tx, {
          kind: 'withdrawal_hold',
          idempotencyKey: 'shared-key',
          lines: [
            { accountId: available, amount: -10n },
            { accountId: held, amount: 10n },
          ],
        }),
      ),
    ).rejects.toThrow(IdempotencyConflictError);
  });

  it('rejects an overdraft and leaves every balance untouched', async () => {
    const userId = await newUser();
    const { available, held } = await accounts(userId);
    await fund(userId, 10n);

    await expect(
      db.transaction((tx) =>
        ledger.post(tx, {
          kind: 'withdrawal_hold',
          idempotencyKey: 'too-much',
          lines: [
            { accountId: available, amount: -11n },
            { accountId: held, amount: 11n },
          ],
        }),
      ),
    ).rejects.toThrow(InsufficientFundsError);

    expect(await balanceOf(available)).toBe(10n);
    expect(await balanceOf(held)).toBe(0n);
  });

  it('never overdraws when many holds race for the same balance', async () => {
    const userId = await newUser();
    const { available, held } = await accounts(userId);
    await fund(userId, 100n);

    const attempts = Array.from({ length: 25 }, (_, i) =>
      db.transaction((tx) =>
        ledger.post(tx, {
          kind: 'withdrawal_hold',
          idempotencyKey: `race-${i}`,
          lines: [
            { accountId: available, amount: -10n },
            { accountId: held, amount: 10n },
          ],
        }),
      ),
    );
    const results = await Promise.allSettled(attempts);

    const succeeded = results.filter((result) => result.status === 'fulfilled');
    const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []));
    expect(succeeded).toHaveLength(10);
    expect(failures).toHaveLength(15);
    expect(failures.every((reason) => reason instanceof InsufficientFundsError)).toBe(true);
    expect(await balanceOf(available)).toBe(0n);
    expect(await balanceOf(held)).toBe(100n);
  });

  it('does not deadlock when two transfers lock the same accounts in opposite directions', async () => {
    const alice = await accounts(await newUser('alice'));
    const bob = await accounts(await newUser('bob'));
    await fund(
      (
        await db
          .select()
          .from(users)
          .where(sql`external_id = 'alice'`)
      )[0]!.id,
      1_000n,
    );
    await fund(
      (
        await db
          .select()
          .from(users)
          .where(sql`external_id = 'bob'`)
      )[0]!.id,
      1_000n,
    );

    const transfer = (from: string, to: string, i: number) =>
      db.transaction((tx) =>
        ledger.post(tx, {
          kind: 'adjustment',
          idempotencyKey: `transfer-${i}`,
          lines: [
            { accountId: from, amount: -1n },
            { accountId: to, amount: 1n },
          ],
        }),
      );
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        i % 2 === 0 ? transfer(alice.available, bob.available, i) : transfer(bob.available, alice.available, i),
      ),
    );

    expect(await balanceOf(alice.available)).toBe(1_000n);
    expect(await balanceOf(bob.available)).toBe(1_000n);
  });

  it('refuses to mix assets in one transaction', async () => {
    const userId = await newUser();
    const eth = await accounts(userId, ethId);
    const tusd = await accounts(userId, tusdId);

    await expect(
      db.transaction((tx) =>
        ledger.post(tx, {
          kind: 'adjustment',
          idempotencyKey: 'mixed',
          lines: [
            { accountId: eth.custody, amount: -5n },
            { accountId: tusd.available, amount: 5n },
          ],
        }),
      ),
    ).rejects.toThrow(InvalidPostingError);
  });

  describe('database backstops (bypassing the service)', () => {
    it('refuses to commit a transaction whose entries do not sum to zero', async () => {
      const userId = await newUser();
      const { available } = await accounts(userId);

      const error = await db
        .transaction(async (tx) => {
          const inserted = await tx.execute<{ id: string }>(
            sql`INSERT INTO ledger_transactions (kind, idempotency_key) VALUES ('adjustment', 'raw') RETURNING id`,
          );
          await tx.execute(
            sql`INSERT INTO ledger_entries (transaction_id, account_id, amount, balance_after)
                VALUES (${inserted.rows[0]!.id}, ${available}, 5, 5)`,
          );
        })
        .catch((caught: unknown) => caught);

      expect(asPgError(error)?.message).toMatch(/does not balance/);
      const count = await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM ledger_transactions`);
      expect(count.rows[0]!.n).toBe('0');
    });

    it('refuses to edit or delete ledger history', async () => {
      const userId = await newUser();
      await fund(userId, 10n);

      await expect(db.execute(sql`UPDATE ledger_entries SET amount = amount * 2`)).rejects.toThrow();
      await expect(db.execute(sql`DELETE FROM ledger_transactions`)).rejects.toThrow();
      const [balance] = await ledger.userBalances(userId);
      expect(balance?.available).toBe(10n);
    });
  });
});

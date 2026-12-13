import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { IdempotencyConflictError, InsufficientFundsError } from '../common/errors.js';
import { Database, DB, Executor, Transaction } from '../db/db.module.js';
import { asPgError, PgCode } from '../db/pg-errors.js';
import { ledgerAccounts, ledgerEntries, ledgerTransactionKind, ledgerTransactions } from '../db/schema.js';
import { assertBalanced, inLockOrder, InvalidPostingError, PostingLine } from './posting.js';

export type LedgerTransactionKind = (typeof ledgerTransactionKind.enumValues)[number];
export type SystemAccountKind = 'custody' | 'network_fees';

export interface PostTransactionInput {
  kind: LedgerTransactionKind;
  /** Derived from the business event, so retrying the event cannot post twice. */
  idempotencyKey: string;
  metadata?: Record<string, unknown>;
  lines: PostingLine[];
}

export interface PostTransactionResult {
  transactionId: string;
  /** False when the key was already posted: nothing changed. */
  created: boolean;
}

export interface UserAccountIds {
  available: string;
  held: string;
}

export interface UserBalance {
  assetId: string;
  available: bigint;
  held: bigint;
}

export interface EntryView {
  id: number;
  transactionId: string;
  transactionKind: LedgerTransactionKind;
  assetId: string;
  accountKind: 'user_available' | 'user_held';
  amount: bigint;
  balanceAfter: bigint;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

@Injectable()
export class LedgerService {
  constructor(@Inject(DB) private readonly db: Database) {}

  /**
   * Posts a balanced transaction. Takes the caller's transaction on purpose: the
   * ledger rows must commit together with the business change that caused them
   * (a deposit's status, a withdrawal row, an outbox event).
   *
   * Overdrafts are stopped by the database: the balance UPDATE is atomic, and
   * the CHECK constraint rejects a negative user balance even when many
   * requests race for the same account.
   */
  async post(tx: Transaction, input: PostTransactionInput): Promise<PostTransactionResult> {
    assertBalanced(input.lines);

    const [inserted] = await tx
      .insert(ledgerTransactions)
      .values({ kind: input.kind, idempotencyKey: input.idempotencyKey, metadata: input.metadata ?? {} })
      .onConflictDoNothing({ target: ledgerTransactions.idempotencyKey })
      .returning({ id: ledgerTransactions.id });

    if (!inserted) {
      const [existing] = await tx
        .select({ id: ledgerTransactions.id, kind: ledgerTransactions.kind })
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.idempotencyKey, input.idempotencyKey));
      if (!existing || existing.kind !== input.kind) {
        throw new IdempotencyConflictError(`Idempotency key ${input.idempotencyKey} was used for another operation`);
      }
      return { transactionId: existing.id, created: false };
    }

    let assetId: string | undefined;
    for (const line of inLockOrder(input.lines)) {
      const account = await this.applyToBalance(tx, line);
      if (assetId !== undefined && account.assetId !== assetId) {
        throw new InvalidPostingError('a ledger transaction must use a single asset');
      }
      assetId = account.assetId;
      await tx.insert(ledgerEntries).values({
        transactionId: inserted.id,
        accountId: line.accountId,
        amount: line.amount,
        balanceAfter: account.balance,
      });
    }
    return { transactionId: inserted.id, created: true };
  }

  /** The user's available and held accounts for an asset, created on first use. */
  async userAccounts(tx: Executor, userId: string, assetId: string): Promise<UserAccountIds> {
    let ids = await this.findUserAccounts(tx, userId, assetId);
    if (!ids) {
      await tx
        .insert(ledgerAccounts)
        .values([
          { assetId, userId, kind: 'user_available' },
          { assetId, userId, kind: 'user_held' },
        ])
        .onConflictDoNothing();
      ids = await this.findUserAccounts(tx, userId, assetId);
    }
    if (!ids) {
      throw new Error(`could not create ledger accounts for user ${userId}`);
    }
    return ids;
  }

  /** The asset's custody or fee account. Both may go negative by design (see schema). */
  async systemAccount(tx: Executor, assetId: string, kind: SystemAccountKind): Promise<string> {
    const find = async () =>
      (
        await tx
          .select({ id: ledgerAccounts.id })
          .from(ledgerAccounts)
          .where(and(eq(ledgerAccounts.assetId, assetId), eq(ledgerAccounts.kind, kind)))
      )[0]?.id;
    let id = await find();
    if (!id) {
      await tx.insert(ledgerAccounts).values({ assetId, kind, allowNegative: true }).onConflictDoNothing();
      id = await find();
    }
    if (!id) {
      throw new Error(`could not create ${kind} account for asset ${assetId}`);
    }
    return id;
  }

  async userBalances(userId: string): Promise<UserBalance[]> {
    const rows = await this.db
      .select({ assetId: ledgerAccounts.assetId, kind: ledgerAccounts.kind, balance: ledgerAccounts.balance })
      .from(ledgerAccounts)
      .where(eq(ledgerAccounts.userId, userId));
    const byAsset = new Map<string, UserBalance>();
    for (const row of rows) {
      const balance = byAsset.get(row.assetId) ?? { assetId: row.assetId, available: 0n, held: 0n };
      if (row.kind === 'user_available') balance.available = row.balance;
      if (row.kind === 'user_held') balance.held = row.balance;
      byAsset.set(row.assetId, balance);
    }
    return [...byAsset.values()];
  }

  /** The user's entries, newest first, with keyset pagination on the entry id. */
  async userEntries(
    userId: string,
    options: { assetId?: string; before?: number; limit: number },
  ): Promise<EntryView[]> {
    const conditions = [eq(ledgerAccounts.userId, userId)];
    if (options.assetId) conditions.push(eq(ledgerAccounts.assetId, options.assetId));
    if (options.before) conditions.push(lt(ledgerEntries.id, options.before));

    const rows = await this.db
      .select({
        id: ledgerEntries.id,
        transactionId: ledgerEntries.transactionId,
        transactionKind: ledgerTransactions.kind,
        assetId: ledgerAccounts.assetId,
        accountKind: ledgerAccounts.kind,
        amount: ledgerEntries.amount,
        balanceAfter: ledgerEntries.balanceAfter,
        metadata: ledgerTransactions.metadata,
        createdAt: ledgerEntries.createdAt,
      })
      .from(ledgerEntries)
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
      .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
      .where(and(...conditions))
      .orderBy(desc(ledgerEntries.id))
      .limit(options.limit);

    return rows.map((row) => ({ ...row, accountKind: row.accountKind as EntryView['accountKind'] }));
  }

  private async findUserAccounts(tx: Executor, userId: string, assetId: string): Promise<UserAccountIds | undefined> {
    const rows = await tx
      .select({ id: ledgerAccounts.id, kind: ledgerAccounts.kind })
      .from(ledgerAccounts)
      .where(and(eq(ledgerAccounts.userId, userId), eq(ledgerAccounts.assetId, assetId)));
    const available = rows.find((row) => row.kind === 'user_available')?.id;
    const held = rows.find((row) => row.kind === 'user_held')?.id;
    return available && held ? { available, held } : undefined;
  }

  private async applyToBalance(tx: Transaction, line: PostingLine): Promise<{ assetId: string; balance: bigint }> {
    let rows: { assetId: string; balance: bigint }[];
    try {
      rows = await tx
        .update(ledgerAccounts)
        .set({
          balance: sql`${ledgerAccounts.balance} + ${line.amount.toString()}::numeric`,
          updatedAt: sql`now()`,
        })
        .where(eq(ledgerAccounts.id, line.accountId))
        .returning({ assetId: ledgerAccounts.assetId, balance: ledgerAccounts.balance });
    } catch (error) {
      const pg = asPgError(error);
      if (pg?.code === PgCode.checkViolation && pg.constraint === 'ledger_accounts_balance_non_negative') {
        throw new InsufficientFundsError('Insufficient funds');
      }
      throw error;
    }
    const [account] = rows;
    if (!account) {
      throw new InvalidPostingError(`ledger account ${line.accountId} does not exist`);
    }
    return account;
  }
}

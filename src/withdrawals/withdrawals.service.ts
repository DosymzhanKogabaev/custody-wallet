import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, notInArray, sql, sum } from 'drizzle-orm';
import type { Address } from 'viem';
import { Asset } from '../assets/assets.service.js';
import {
  IdempotencyConflictError,
  InternalAddressError,
  InvalidStateError,
  LimitExceededError,
  NotFoundError,
} from '../common/errors.js';
import { AppConfig } from '../config/config.module.js';
import { Database, DB, Transaction } from '../db/db.module.js';
import { depositAddresses, ledgerAccounts, withdrawals } from '../db/schema.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { OutboxService } from '../outbox/outbox.service.js';

export type Withdrawal = typeof withdrawals.$inferSelect;

export interface WithdrawalRequest {
  userId: string;
  idempotencyKey: string;
  asset: Asset;
  amount: bigint;
  to: Address;
}

/**
 * The API side of withdrawals: accepting a request (and holding the funds),
 * reading, and cancelling before signing. Signing and sending happen in the
 * withdrawals worker (WithdrawalProcessor), the only process with the hot key.
 */
@Injectable()
export class WithdrawalsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly config: AppConfig,
    private readonly ledger: LedgerService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * Creates the withdrawal and moves the amount from available to held in one
   * transaction, so a withdrawal never exists without its hold. Retrying with
   * the same Idempotency-Key returns the original; reusing the key for a
   * different request is an error.
   */
  async request(input: WithdrawalRequest): Promise<{ withdrawal: Withdrawal; created: boolean }> {
    const limit = this.config.env.WITHDRAWAL_LIMITS.get(input.asset.symbol);
    if (!limit) {
      throw new LimitExceededError(`Withdrawals of ${input.asset.symbol} are not enabled`);
    }
    if (input.amount > limit.maxPerTransaction) {
      throw new LimitExceededError(`Amount exceeds the per-withdrawal limit of ${limit.maxPerTransaction}`, {
        limit: limit.maxPerTransaction.toString(),
      });
    }
    await this.assertExternal(input.to);

    return this.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(withdrawals)
        .values({
          chainId: this.config.env.CHAIN_ID,
          userId: input.userId,
          assetId: input.asset.id,
          idempotencyKey: input.idempotencyKey,
          toAddress: input.to,
          amount: input.amount,
        })
        .onConflictDoNothing({ target: [withdrawals.userId, withdrawals.idempotencyKey] })
        .returning();

      if (!created) {
        const [existing] = await tx
          .select()
          .from(withdrawals)
          .where(and(eq(withdrawals.userId, input.userId), eq(withdrawals.idempotencyKey, input.idempotencyKey)));
        if (
          !existing ||
          existing.assetId !== input.asset.id ||
          existing.amount !== input.amount ||
          existing.toAddress !== input.to
        ) {
          throw new IdempotencyConflictError(
            `Idempotency-Key ${input.idempotencyKey} was already used for a different withdrawal`,
          );
        }
        return { withdrawal: existing, created: false };
      }

      const { available, held } = await this.ledger.userAccounts(tx, input.userId, input.asset.id);
      // Serialise this user's withdrawals of this asset: without the lock, two requests
      // could both see room under the daily limit and together exceed it.
      await tx
        .select({ id: ledgerAccounts.id })
        .from(ledgerAccounts)
        .where(eq(ledgerAccounts.id, available))
        .for('update');
      await this.assertDailyLimit(tx, input, limit.maxPerDay);

      await this.ledger.post(tx, {
        kind: 'withdrawal_hold',
        idempotencyKey: `withdrawal:${created.id}:hold`,
        metadata: { withdrawalId: created.id },
        lines: [
          { accountId: available, amount: -input.amount },
          { accountId: held, amount: input.amount },
        ],
      });
      return { withdrawal: created, created: true };
    });
  }

  async get(id: string): Promise<Withdrawal> {
    const [withdrawal] = await this.db.select().from(withdrawals).where(eq(withdrawals.id, id));
    if (!withdrawal) throw new NotFoundError(`Withdrawal ${id} not found`);
    return withdrawal;
  }

  async forUser(userId: string, limit: number): Promise<Withdrawal[]> {
    return this.db
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.userId, userId))
      .orderBy(desc(withdrawals.createdAt), desc(withdrawals.id))
      .limit(limit);
  }

  /** Only a withdrawal that is not signed yet can be cancelled: after that, its nonce is spoken for. */
  async cancel(id: string): Promise<Withdrawal> {
    return this.db.transaction(async (tx) => {
      // The signer takes the same row lock, so cancel and sign cannot both win.
      const [withdrawal] = await tx.select().from(withdrawals).where(eq(withdrawals.id, id)).for('update');
      if (!withdrawal) throw new NotFoundError(`Withdrawal ${id} not found`);
      if (withdrawal.status === 'cancelled') return withdrawal;
      if (withdrawal.status !== 'pending') {
        throw new InvalidStateError(`Withdrawal ${id} is ${withdrawal.status} and can no longer be cancelled`);
      }
      await releaseHold(tx, this.ledger, withdrawal, 'cancelled');
      const [cancelled] = await tx
        .update(withdrawals)
        .set({ status: 'cancelled', completedAt: new Date(), updatedAt: new Date() })
        .where(eq(withdrawals.id, id))
        .returning();
      await this.outbox.withdrawal(tx, 'withdrawal.cancelled', cancelled!);
      return cancelled!;
    });
  }

  private async assertExternal(to: Address): Promise<void> {
    const [own] = await this.db
      .select({ id: depositAddresses.id })
      .from(depositAddresses)
      .where(and(eq(depositAddresses.chainId, this.config.env.CHAIN_ID), eq(depositAddresses.address, to)));
    if (own) {
      throw new InternalAddressError(`${to} is a deposit address of this wallet`);
    }
  }

  /** Counts every withdrawal of the last 24 hours that did not give the money back, including this one. */
  private async assertDailyLimit(tx: Transaction, input: WithdrawalRequest, maxPerDay: bigint): Promise<void> {
    const [row] = await tx
      .select({ total: sum(withdrawals.amount) })
      .from(withdrawals)
      .where(
        and(
          eq(withdrawals.userId, input.userId),
          eq(withdrawals.assetId, input.asset.id),
          notInArray(withdrawals.status, ['cancelled', 'failed']),
          gt(withdrawals.createdAt, sql`now() - interval '24 hours'`),
        ),
      );
    const total = BigInt(row?.total ?? 0);
    if (total > maxPerDay) {
      throw new LimitExceededError(`Amount exceeds the daily limit of ${maxPerDay}`, {
        limit: maxPerDay.toString(),
        usedToday: (total - input.amount).toString(),
      });
    }
  }
}

/** Returns held funds to available. Used on cancel and when the transaction reverted on chain. */
export async function releaseHold(
  tx: Transaction,
  ledger: LedgerService,
  withdrawal: Withdrawal,
  reason: string,
): Promise<void> {
  const { available, held } = await ledger.userAccounts(tx, withdrawal.userId, withdrawal.assetId);
  await ledger.post(tx, {
    kind: 'withdrawal_release',
    idempotencyKey: `withdrawal:${withdrawal.id}:release`,
    metadata: { withdrawalId: withdrawal.id, reason },
    lines: [
      { accountId: held, amount: -withdrawal.amount },
      { accountId: available, amount: withdrawal.amount },
    ],
  });
}

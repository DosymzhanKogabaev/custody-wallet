import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { AssetsService } from '../assets/assets.service.js';
import { Transaction } from '../db/db.module.js';
import { deposits, outboxEvents, users, withdrawals } from '../db/schema.js';

export type DepositEventType = 'deposit.detected' | 'deposit.credited' | 'deposit.orphaned';
export type WithdrawalEventType =
  'withdrawal.broadcast' | 'withdrawal.confirmed' | 'withdrawal.failed' | 'withdrawal.cancelled';
export type EventType = DepositEventType | WithdrawalEventType;

/** What the operator receives, on Kafka and as the webhook body. */
export interface EventEnvelope {
  id: string;
  type: EventType;
  createdAt: string;
  data: Record<string, unknown>;
}

/**
 * Records events in the caller's transaction. Each event carries the full
 * current state of the deposit or withdrawal, so a consumer that sees events
 * late or out of order can still act on the latest one it has.
 */
@Injectable()
export class OutboxService {
  constructor(private readonly assets: AssetsService) {}

  async deposit(tx: Transaction, type: DepositEventType, deposit: typeof deposits.$inferSelect): Promise<void> {
    await this.add(tx, type, deposit.userId, async () => ({
      depositId: deposit.id,
      user: await this.externalId(tx, deposit.userId),
      asset: this.assets.getById(deposit.assetId).symbol,
      amount: deposit.amount.toString(),
      status: deposit.status,
      txHash: deposit.txHash,
      logIndex: deposit.logIndex,
      blockNumber: deposit.blockNumber,
    }));
  }

  async withdrawal(
    tx: Transaction,
    type: WithdrawalEventType,
    withdrawal: typeof withdrawals.$inferSelect,
  ): Promise<void> {
    await this.add(tx, type, withdrawal.userId, async () => ({
      withdrawalId: withdrawal.id,
      user: await this.externalId(tx, withdrawal.userId),
      asset: this.assets.getById(withdrawal.assetId).symbol,
      amount: withdrawal.amount.toString(),
      to: withdrawal.toAddress,
      status: withdrawal.status,
      txHash: withdrawal.txHash,
      nonce: withdrawal.nonce,
      fee: withdrawal.fee?.toString() ?? null,
      blockNumber: withdrawal.blockNumber,
      failureReason: withdrawal.failureReason,
    }));
  }

  private async add(
    tx: Transaction,
    type: EventType,
    userId: string,
    data: () => Promise<Record<string, unknown>>,
  ): Promise<void> {
    const envelope: EventEnvelope = {
      id: randomUUID(),
      type,
      createdAt: new Date().toISOString(),
      data: await data(),
    };
    await tx.insert(outboxEvents).values({ eventId: envelope.id, type, key: userId, payload: { ...envelope } });
  }

  private async externalId(tx: Transaction, userId: string): Promise<string> {
    const [user] = await tx.select({ externalId: users.externalId }).from(users).where(eq(users.id, userId));
    if (!user) throw new Error(`user ${userId} not found`);
    return user.externalId;
  }
}

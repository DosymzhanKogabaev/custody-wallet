import { Inject, Injectable } from '@nestjs/common';
import { desc, eq, max } from 'drizzle-orm';
import { AppConfig } from '../config/config.module.js';
import { Database, DB } from '../db/db.module.js';
import { chainBlocks, deposits, depositStatus } from '../db/schema.js';

export type DepositStatus = (typeof depositStatus.enumValues)[number];

export interface DepositView {
  id: string;
  assetId: string;
  amount: bigint;
  status: DepositStatus;
  txHash: string;
  logIndex: number | null;
  blockNumber: number;
  /** Counted from the indexer's verified tip; 0 for an orphaned deposit. */
  confirmations: number;
  detectedAt: Date;
  creditedAt: Date | null;
}

@Injectable()
export class DepositsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly config: AppConfig,
  ) {}

  async forUser(userId: string, limit: number): Promise<DepositView[]> {
    const [rows, [tip]] = await Promise.all([
      this.db
        .select()
        .from(deposits)
        .where(eq(deposits.userId, userId))
        .orderBy(desc(deposits.detectedAt), desc(deposits.id))
        .limit(limit),
      this.db
        .select({ number: max(chainBlocks.number) })
        .from(chainBlocks)
        .where(eq(chainBlocks.chainId, this.config.env.CHAIN_ID)),
    ]);
    const tipNumber = tip?.number ?? null;
    return rows.map((row) => ({
      id: row.id,
      assetId: row.assetId,
      amount: row.amount,
      status: row.status,
      txHash: row.txHash,
      logIndex: row.logIndex,
      blockNumber: row.blockNumber,
      confirmations: row.status === 'orphaned' || tipNumber === null ? 0 : Math.max(0, tipNumber - row.blockNumber + 1),
      detectedAt: row.detectedAt,
      creditedAt: row.creditedAt,
    }));
  }
}

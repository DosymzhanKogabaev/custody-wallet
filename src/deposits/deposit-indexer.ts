import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, lt, lte } from 'drizzle-orm';
import type { Address } from 'viem';
import { AssetsService } from '../assets/assets.service.js';
import { errorMessage, sleep } from '../common/sleep.js';
import { AppConfig } from '../config/config.module.js';
import { Database, DB } from '../db/db.module.js';
import { chainBlocks, depositAddresses, deposits, indexerState } from '../db/schema.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { BlockScanner, ChainBlock, ChainMovedError } from './block-scanner.js';

/**
 * advanced: indexed the next block.
 * reorged: found that indexed blocks were replaced and rewound to the common ancestor.
 * idle: at the head of the chain.
 * halted: stopped until an operator clears the halt.
 */
export type TickResult = 'advanced' | 'reorged' | 'idle' | 'halted';

/** A reorg the indexer must not resolve on its own. It halts and waits for an operator. */
export class DeepReorgError extends Error {}

interface IndexedBlock {
  number: number;
  hash: string;
}

/**
 * Follows the chain one block at a time and keeps `chain_blocks` a verified
 * chain: a block is stored only if its parent hash is the stored block below.
 *
 * Confirmations are counted from the indexer's own tip, not from the node's
 * head: blocks above the tip are not verified yet, and counting them could
 * credit a deposit from a block that is already orphaned.
 */
@Injectable()
export class DepositIndexer {
  private readonly logger = new Logger(DepositIndexer.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly config: AppConfig,
    private readonly scanner: BlockScanner,
    private readonly ledger: LedgerService,
    private readonly assets: AssetsService,
    private readonly outbox: OutboxService,
  ) {}

  private get chainId(): number {
    return this.config.env.CHAIN_ID;
  }

  /** Polls the chain until the signal aborts. Run it in one process at a time (see runAsLeader). */
  async run(signal: AbortSignal): Promise<void> {
    const { env } = this.config;
    const nodeChainId = await this.scanner.chainId();
    if (nodeChainId !== env.CHAIN_ID) {
      throw new Error(`RPC node is on chain ${nodeChainId}, expected ${env.CHAIN_ID}`);
    }
    this.logger.log(`Indexing chain ${env.CHAIN_ID}, crediting after ${env.CONFIRMATIONS} confirmations`);

    let failures = 0;
    let haltReported = false;
    while (!signal.aborted) {
      let result: TickResult;
      try {
        result = await this.tick();
        failures = 0;
      } catch (error) {
        if (error instanceof DeepReorgError) {
          this.logger.error(`Halting: ${error.message}`);
          await this.halt(error.message).catch((haltError: unknown) =>
            this.logger.error(`Could not record the halt: ${errorMessage(haltError)}`),
          );
          continue;
        }
        failures++;
        const level = error instanceof ChainMovedError ? 'debug' : 'warn';
        this.logger[level](`Tick failed (${failures} in a row): ${errorMessage(error)}`);
        await sleep(Math.min(env.INDEXER_POLL_INTERVAL_MS * 2 ** failures, 60_000), signal);
        continue;
      }

      if (result === 'halted') {
        if (!haltReported)
          this.logger.error('Indexer is halted; deposits are not processed until an operator clears it');
        haltReported = true;
        await sleep(env.INDEXER_POLL_INTERVAL_MS * 5, signal);
        continue;
      }
      haltReported = false;
      if (result === 'idle') await sleep(env.INDEXER_POLL_INTERVAL_MS, signal);
    }
  }

  /** Indexes at most one block, or rewinds one reorg, then credits what is confirmed. */
  async tick(): Promise<TickResult> {
    if (await this.haltedReason()) return 'halted';

    const head = await this.scanner.head();
    const tip = await this.tip();

    if (!tip) {
      const start = this.config.env.INDEXER_START_BLOCK ?? head;
      const block = start <= head ? await this.scanner.fetchBlock(start) : undefined;
      if (!block) return 'idle';
      await this.ingest(block);
      return 'advanced';
    }

    if (tip.number >= head) {
      // Nothing new, but the tip itself may have been replaced, or the new chain may be shorter.
      const current = tip.number > head ? undefined : await this.scanner.blockHash(tip.number);
      if (current !== tip.hash) {
        await this.rewind(tip);
        return 'reorged';
      }
      await this.creditConfirmed(tip.number);
      return 'idle';
    }

    const block = await this.scanner.fetchBlock(tip.number + 1);
    if (!block) return 'idle';
    if (block.parentHash !== tip.hash) {
      await this.rewind(tip);
      return 'reorged';
    }
    await this.ingest(block);
    await this.creditConfirmed(block.number);
    return 'advanced';
  }

  private async tip(): Promise<IndexedBlock | undefined> {
    const [tip] = await this.db
      .select({ number: chainBlocks.number, hash: chainBlocks.hash })
      .from(chainBlocks)
      .where(eq(chainBlocks.chainId, this.chainId))
      .orderBy(desc(chainBlocks.number))
      .limit(1);
    return tip;
  }

  private async ingest(block: ChainBlock): Promise<void> {
    const transfers = await this.scanner.scan(block, (addresses) => this.ownersOf(addresses));
    await this.db.transaction(async (tx) => {
      const [stored] = await tx
        .insert(chainBlocks)
        .values({ chainId: this.chainId, number: block.number, hash: block.hash, parentHash: block.parentHash })
        .onConflictDoNothing()
        .returning({ number: chainBlocks.number });
      // Another indexer stored this height first (e.g. an old leader finishing its step). The next tick re-checks.
      if (!stored) return;

      if (transfers.length > 0) {
        const detected = await tx
          .insert(deposits)
          .values(
            transfers.map((transfer) => ({
              chainId: this.chainId,
              assetId: transfer.assetId,
              userId: transfer.userId,
              address: transfer.to,
              txHash: transfer.txHash,
              logIndex: transfer.logIndex,
              blockNumber: block.number,
              blockHash: block.hash,
              amount: transfer.amount,
              status:
                transfer.amount < this.assets.getById(transfer.assetId).minDeposit
                  ? ('below_minimum' as const)
                  : ('pending' as const),
            })),
          )
          .onConflictDoNothing()
          .returning();
        for (const deposit of detected) {
          await this.outbox.deposit(tx, 'deposit.detected', deposit);
        }
        this.logger.log(`Block ${block.number}: ${transfers.length} deposit(s) detected`);
      }

      // Keep only the window a reorg can reach.
      await tx
        .delete(chainBlocks)
        .where(
          and(
            eq(chainBlocks.chainId, this.chainId),
            lt(chainBlocks.number, block.number - this.config.env.MAX_REORG_DEPTH),
          ),
        );
    });
  }

  /**
   * Walks back from the tip to the newest indexed block the node still has, then
   * drops everything above it in one transaction. Deposits that were still
   * waiting become orphaned; if the same transaction is mined again it is a new
   * deposit with its own confirmations.
   *
   * A credited deposit is never reversed automatically: by then the user may
   * have played or withdrawn the funds. The indexer halts instead.
   */
  private async rewind(tip: IndexedBlock): Promise<void> {
    const window = await this.db
      .select({ number: chainBlocks.number, hash: chainBlocks.hash })
      .from(chainBlocks)
      .where(eq(chainBlocks.chainId, this.chainId))
      .orderBy(desc(chainBlocks.number))
      .limit(this.config.env.MAX_REORG_DEPTH + 1);

    let ancestor: IndexedBlock | undefined;
    for (const block of window) {
      if ((await this.scanner.blockHash(block.number)) === block.hash) {
        ancestor = block;
        break;
      }
    }
    if (!ancestor) {
      throw new DeepReorgError(
        `no common ancestor with the node within the last ${window.length} indexed blocks (tip ${tip.number})`,
      );
    }
    const from = ancestor.number;

    await this.db.transaction(async (tx) => {
      // Lock the affected deposits so a concurrent credit either finishes first (and is seen
      // here as credited) or waits and then finds the deposit no longer pending.
      const affected = await tx
        .select({ id: deposits.id, status: deposits.status, txHash: deposits.txHash })
        .from(deposits)
        .where(and(eq(deposits.chainId, this.chainId), gt(deposits.blockNumber, from)))
        .for('update');
      const credited = affected.filter((deposit) => deposit.status === 'credited');
      if (credited.length > 0) {
        throw new DeepReorgError(
          `reorg of ${tip.number - from} block(s) above ${from} removes credited deposit(s) ` +
            credited.map((deposit) => `${deposit.id} (tx ${deposit.txHash})`).join(', '),
        );
      }

      const orphaned = await tx
        .update(deposits)
        .set({ status: 'orphaned', updatedAt: new Date() })
        .where(
          and(
            eq(deposits.chainId, this.chainId),
            gt(deposits.blockNumber, from),
            inArray(deposits.status, ['pending', 'below_minimum']),
          ),
        )
        .returning();
      for (const deposit of orphaned) {
        await this.outbox.deposit(tx, 'deposit.orphaned', deposit);
      }
      await tx.delete(chainBlocks).where(and(eq(chainBlocks.chainId, this.chainId), gt(chainBlocks.number, from)));
      this.logger.warn(
        `Reorg: rewound ${tip.number - from} block(s) to ${from}, ${orphaned.length} pending deposit(s) orphaned`,
      );
    });
  }

  private async creditConfirmed(tipNumber: number): Promise<void> {
    // A deposit in block b has (tip - b + 1) confirmations.
    const confirmedUpTo = tipNumber - this.config.env.CONFIRMATIONS + 1;
    const due = await this.db
      .select({ id: deposits.id })
      .from(deposits)
      .where(
        and(
          eq(deposits.chainId, this.chainId),
          eq(deposits.status, 'pending'),
          lte(deposits.blockNumber, confirmedUpTo),
        ),
      )
      .orderBy(asc(deposits.blockNumber), asc(deposits.id))
      .limit(500);
    for (const { id } of due) {
      await this.credit(id);
    }
  }

  /** Posts the deposit to the ledger and marks it credited, atomically. A second call does nothing. */
  private async credit(depositId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [deposit] = await tx
        .select()
        .from(deposits)
        .where(and(eq(deposits.id, depositId), eq(deposits.status, 'pending')))
        .for('update');
      if (!deposit) return;

      const { available } = await this.ledger.userAccounts(tx, deposit.userId, deposit.assetId);
      const custody = await this.ledger.systemAccount(tx, deposit.assetId, 'custody');
      const posted = await this.ledger.post(tx, {
        kind: 'deposit',
        idempotencyKey: `deposit:${deposit.id}`,
        metadata: {
          depositId: deposit.id,
          chainId: deposit.chainId,
          txHash: deposit.txHash,
          logIndex: deposit.logIndex,
          blockNumber: deposit.blockNumber,
        },
        lines: [
          { accountId: available, amount: deposit.amount },
          { accountId: custody, amount: -deposit.amount },
        ],
      });
      const now = new Date();
      const [credited] = await tx
        .update(deposits)
        .set({ status: 'credited', ledgerTransactionId: posted.transactionId, creditedAt: now, updatedAt: now })
        .where(eq(deposits.id, deposit.id))
        .returning();
      await this.outbox.deposit(tx, 'deposit.credited', credited!);
      const asset = this.assets.getById(deposit.assetId);
      this.logger.log(
        `Credited deposit ${deposit.id}: ${deposit.amount} ${asset.symbol} base units (tx ${deposit.txHash})`,
      );
    });
  }

  /** Deposit addresses never change owner, so this lookup needs no transaction. */
  private async ownersOf(addresses: Address[]): Promise<Map<Address, string>> {
    const rows = await this.db
      .select({ address: depositAddresses.address, userId: depositAddresses.userId })
      .from(depositAddresses)
      .where(and(eq(depositAddresses.chainId, this.chainId), inArray(depositAddresses.address, addresses)));
    return new Map(rows.map((row) => [row.address as Address, row.userId]));
  }

  async haltedReason(): Promise<string | null> {
    const [state] = await this.db
      .select({ reason: indexerState.haltedReason })
      .from(indexerState)
      .where(eq(indexerState.chainId, this.chainId));
    return state?.reason ?? null;
  }

  private async halt(reason: string): Promise<void> {
    const values = { haltedReason: reason, haltedAt: new Date() };
    await this.db
      .insert(indexerState)
      .values({ chainId: this.chainId, ...values })
      .onConflictDoUpdate({ target: indexerState.chainId, set: values });
  }
}

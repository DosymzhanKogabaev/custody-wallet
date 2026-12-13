import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Gauge, Registry } from 'prom-client';
import { erc20Abi, formatUnits } from 'viem';
import { AssetsService } from '../assets/assets.service.js';
import { CHAIN_CLIENT, type ChainClient } from '../chain/chain.module.js';
import { errorMessage } from '../common/sleep.js';
import { AppConfig } from '../config/config.module.js';
import { DB, type Database } from '../db/db.module.js';
import { chainBlocks, indexerState, outboxEvents, withdrawals } from '../db/schema.js';
import { HOT_WALLET, type HotWallet } from '../wallet/hot-wallet.js';

const OPEN_STATUSES = ['pending', 'signed', 'broadcast'] as const;
const TIMEOUT_MS = 3_000;

type GaugeFactory = (name: string, help: string, labelNames?: string[]) => Gauge;

/**
 * The state of the wallet, read from the database and the node at each scrape.
 * Computed from the source of truth rather than kept in memory, the numbers are
 * the same from every process and stay right across restarts and leader
 * changes; alert rules take the max over instances.
 *
 * Each scrape builds a fresh registry, so a dependency that cannot be read
 * leaves its gauges out instead of reporting stale values or zeros (a zero
 * indexed block would look like a huge indexer lag).
 *
 * Amounts are in whole units of the asset (ETH, not wei). A float64 is exact
 * enough to alert on; the ledger, not this, is where money is counted.
 */
@Injectable()
export class StateMetrics {
  private readonly logger = new Logger(StateMetrics.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(CHAIN_CLIENT) private readonly client: ChainClient,
    @Inject(HOT_WALLET) private readonly hotWallet: HotWallet | null,
    private readonly config: AppConfig,
    private readonly assets: AssetsService,
  ) {}

  async collect(): Promise<Registry> {
    const registry = new Registry();
    const gauge: GaugeFactory = (name, help, labelNames = []) =>
      new Gauge({ name, help, labelNames, registers: [registry] });
    const up = gauge('wallet_dependency_up', '1 if this scrape could read the dependency.', ['dependency']);
    const sources = { database: () => this.readDatabase(), node: () => this.readNode() };
    await Promise.all(
      Object.entries(sources).map(async ([dependency, read]) => {
        try {
          // Read everything first and create gauges only then, so a failure leaves none half-filled.
          const publish = await withTimeout(read(), TIMEOUT_MS);
          publish(gauge);
          up.set({ dependency }, 1);
        } catch (error) {
          up.set({ dependency }, 0);
          this.logger.warn(`Could not read ${dependency} for metrics: ${errorMessage(error)}`);
        }
      }),
    );
    return registry;
  }

  private async readDatabase(): Promise<(gauge: GaugeFactory) => void> {
    const chainId = this.config.env.CHAIN_ID;
    const [[blocks], [state], open, queued, [outbox]] = await Promise.all([
      this.db
        .select({ max: sql<string | null>`max(${chainBlocks.number})` })
        .from(chainBlocks)
        .where(eq(chainBlocks.chainId, chainId)),
      this.db.select({ reason: indexerState.haltedReason }).from(indexerState).where(eq(indexerState.chainId, chainId)),
      this.db
        .select({
          status: withdrawals.status,
          count: sql<number>`count(*)::int`,
          oldest: sql<number>`extract(epoch from now() - min(${withdrawals.createdAt}))::float8`,
        })
        .from(withdrawals)
        .where(and(eq(withdrawals.chainId, chainId), inArray(withdrawals.status, [...OPEN_STATUSES])))
        .groupBy(withdrawals.status),
      this.db
        .select({ assetId: withdrawals.assetId, total: sql<string>`sum(${withdrawals.amount})::text` })
        .from(withdrawals)
        .where(and(eq(withdrawals.chainId, chainId), inArray(withdrawals.status, ['pending', 'signed'])))
        .groupBy(withdrawals.assetId),
      this.db
        .select({
          count: sql<number>`count(*)::int`,
          oldest: sql<number | null>`extract(epoch from now() - min(${outboxEvents.createdAt}))::float8`,
        })
        .from(outboxEvents)
        .where(isNull(outboxEvents.publishedAt)),
    ]);

    return (gauge) => {
      if (blocks?.max != null) {
        gauge('wallet_indexer_block', 'Highest block the deposit indexer has stored.').set(Number(blocks.max));
      }
      gauge('wallet_indexer_halted', '1 if the indexer stopped itself after a deep reorg.').set(state?.reason ? 1 : 0);

      const byStatus = gauge('wallet_withdrawals_open', 'Withdrawals not yet settled, by status.', ['status']);
      for (const status of OPEN_STATUSES) {
        byStatus.set({ status }, open.find((row) => row.status === status)?.count ?? 0);
      }
      gauge(
        'wallet_withdrawals_oldest_open_age_seconds',
        'Age of the oldest withdrawal not yet settled; 0 when there is none.',
      ).set(Math.max(0, ...open.map((row) => row.oldest)));

      const queuedAmount = gauge(
        'wallet_withdrawals_queued_amount',
        'Withdrawals requested or signed but not yet sent, in whole units: what the hot wallet must cover next.',
        ['asset'],
      );
      for (const asset of this.assets.list()) {
        const total = BigInt(queued.find((row) => row.assetId === asset.id)?.total ?? 0);
        queuedAmount.set({ asset: asset.symbol }, Number(formatUnits(total, asset.decimals)));
      }

      gauge('wallet_outbox_unpublished', 'Events not yet published to Kafka.').set(outbox?.count ?? 0);
      gauge(
        'wallet_outbox_oldest_unpublished_age_seconds',
        'Age of the oldest event not yet published; 0 when there is none.',
      ).set(outbox?.oldest ?? 0);
    };
  }

  private async readNode(): Promise<(gauge: GaugeFactory) => void> {
    const wallet = this.hotWallet;
    const [head, balances] = await Promise.all([
      this.client.getBlockNumber(),
      wallet
        ? Promise.all(
            this.assets.list().map(async (asset) => {
              const balance = asset.contractAddress
                ? await this.client.readContract({
                    address: asset.contractAddress,
                    abi: erc20Abi,
                    functionName: 'balanceOf',
                    args: [wallet.address],
                  })
                : await this.client.getBalance({ address: wallet.address });
              return { asset, balance };
            }),
          )
        : [],
    ]);

    return (gauge) => {
      gauge('wallet_chain_head_block', 'Latest block number reported by the node.').set(Number(head));
      if (balances.length === 0) return;
      const balance = gauge(
        'wallet_hot_wallet_balance',
        'On-chain balance of the hot wallet, in whole units. Only from processes that hold the hot wallet key.',
        ['asset'],
      );
      for (const { asset, balance: value } of balances) {
        balance.set({ asset: asset.symbol }, Number(formatUnits(value, asset.decimals)));
      }
    };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

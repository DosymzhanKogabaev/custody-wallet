import { BeforeApplicationShutdown, Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { AppConfig } from '../config/config.module.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { LockNamespace, runAsLeader } from '../workers/leader-lock.js';
import { DepositIndexer } from './deposit-indexer.js';

/** Starts the indexer in processes with `indexer` in WORKERS. Of several such processes, one indexes. */
@Injectable()
export class IndexerWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly stop = new AbortController();
  private running?: Promise<void>;

  constructor(
    private readonly config: AppConfig,
    private readonly metrics: MetricsService,
    private readonly indexer: DepositIndexer,
  ) {}

  onApplicationBootstrap(): void {
    const { env } = this.config;
    if (!env.WORKERS.includes('indexer')) return;
    this.running = runAsLeader(
      {
        name: 'indexer',
        databaseUrl: env.DATABASE_URL,
        lockKey: [LockNamespace.indexer, env.CHAIN_ID],
        onChange: (leader) => this.metrics.leader.set({ role: 'indexer' }, leader ? 1 : 0),
      },
      this.stop.signal,
      ({ signal }) => this.indexer.run(signal),
    );
  }

  // Before shutdown, not on it: the database pool closes on shutdown and the current tick needs it.
  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
  }
}

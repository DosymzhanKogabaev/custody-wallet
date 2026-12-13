import { BeforeApplicationShutdown, Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { AppConfig } from '../config/config.module.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { LockNamespace, runAsLeader } from '../workers/leader-lock.js';
import { WithdrawalProcessor } from './withdrawal-processor.js';

/** Starts the withdrawal sender in processes with `withdrawals` in WORKERS. Of several, one sends. */
@Injectable()
export class WithdrawalsWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly stop = new AbortController();
  private running?: Promise<void>;

  constructor(
    private readonly config: AppConfig,
    private readonly metrics: MetricsService,
    private readonly processor: WithdrawalProcessor,
  ) {}

  onApplicationBootstrap(): void {
    const { env } = this.config;
    if (!env.WORKERS.includes('withdrawals')) return;
    this.running = runAsLeader(
      {
        name: 'withdrawals',
        databaseUrl: env.DATABASE_URL,
        lockKey: [LockNamespace.withdrawals, env.CHAIN_ID],
        onChange: (leader) => this.metrics.leader.set({ role: 'withdrawals' }, leader ? 1 : 0),
      },
      this.stop.signal,
      ({ signal }) => this.processor.run(signal),
    );
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
  }
}

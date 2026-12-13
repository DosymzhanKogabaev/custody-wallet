import { BeforeApplicationShutdown, Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { AppConfig } from '../config/config.module.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { LockNamespace, runAsLeader } from '../workers/leader-lock.js';
import { OutboxRelay } from './outbox-relay.js';

/** Starts the relay in processes with `outbox` in WORKERS. One relays at a time, to keep events in order. */
@Injectable()
export class OutboxWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly stop = new AbortController();
  private running?: Promise<void>;

  constructor(
    private readonly config: AppConfig,
    private readonly metrics: MetricsService,
    private readonly relay: OutboxRelay,
  ) {}

  onApplicationBootstrap(): void {
    const { env } = this.config;
    if (!env.WORKERS.includes('outbox')) return;
    this.running = runAsLeader(
      {
        name: 'outbox',
        databaseUrl: env.DATABASE_URL,
        lockKey: [LockNamespace.outbox, 0],
        onChange: (leader) => this.metrics.leader.set({ role: 'outbox' }, leader ? 1 : 0),
      },
      this.stop.signal,
      ({ signal }) => this.relay.run(signal),
    );
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
  }
}

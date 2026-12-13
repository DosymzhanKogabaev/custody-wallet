import { BeforeApplicationShutdown, Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { AppConfig } from '../config/config.module.js';
import { WebhookDispatcher } from './webhook-dispatcher.js';

/** Starts webhook delivery in processes with `webhooks` in WORKERS. Kafka's consumer groups share the work. */
@Injectable()
export class WebhooksWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly stop = new AbortController();
  private running?: Promise<void>;

  constructor(
    private readonly config: AppConfig,
    private readonly dispatcher: WebhookDispatcher,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.env.WORKERS.includes('webhooks')) return;
    this.running = this.dispatcher.run(this.stop.signal);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
  }
}

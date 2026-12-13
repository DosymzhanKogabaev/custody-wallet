import { Module } from '@nestjs/common';
import { WebhookDispatcher } from './webhook-dispatcher.js';
import { WebhooksWorker } from './webhooks.worker.js';

@Module({
  providers: [WebhookDispatcher, WebhooksWorker],
  exports: [WebhookDispatcher],
})
export class WebhooksModule {}

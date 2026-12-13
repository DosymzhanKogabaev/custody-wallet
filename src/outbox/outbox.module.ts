import { Global, Module } from '@nestjs/common';
import { OutboxRelay } from './outbox-relay.js';
import { OutboxService } from './outbox.service.js';
import { OutboxWorker } from './outbox.worker.js';

@Global()
@Module({
  providers: [OutboxService, OutboxRelay, OutboxWorker],
  exports: [OutboxService, OutboxRelay],
})
export class OutboxModule {}

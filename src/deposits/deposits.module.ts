import { Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module.js';
import { BlockScanner } from './block-scanner.js';
import { DepositIndexer } from './deposit-indexer.js';
import { DepositsController } from './deposits.controller.js';
import { DepositsService } from './deposits.service.js';
import { IndexerWorker } from './indexer.worker.js';

@Module({
  imports: [UsersModule],
  controllers: [DepositsController],
  providers: [BlockScanner, DepositIndexer, DepositsService, IndexerWorker],
  exports: [DepositIndexer],
})
export class DepositsModule {}

import { Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module.js';
import { WithdrawalProcessor } from './withdrawal-processor.js';
import { UserWithdrawalsController, WithdrawalsController } from './withdrawals.controller.js';
import { WithdrawalsService } from './withdrawals.service.js';
import { WithdrawalsWorker } from './withdrawals.worker.js';

@Module({
  imports: [UsersModule],
  controllers: [UserWithdrawalsController, WithdrawalsController],
  providers: [WithdrawalsService, WithdrawalProcessor, WithdrawalsWorker],
})
export class WithdrawalsModule {}

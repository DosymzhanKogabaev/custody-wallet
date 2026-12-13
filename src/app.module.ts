import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';
import { AssetsModule } from './assets/assets.module.js';
import { ChainModule } from './chain/chain.module.js';
import { ApiKeyGuard } from './common/api-key.guard.js';
import { AppConfig, ConfigModule } from './config/config.module.js';
import { DbModule } from './db/db.module.js';
import { DepositsModule } from './deposits/deposits.module.js';
import { HealthController } from './health/health.controller.js';
import { KafkaModule } from './kafka/kafka.module.js';
import { LedgerModule } from './ledger/ledger.module.js';
import { OutboxModule } from './outbox/outbox.module.js';
import { UsersModule } from './users/users.module.js';
import { WalletModule } from './wallet/wallet.module.js';
import { WebhooksModule } from './webhooks/webhooks.module.js';
import { WithdrawalsModule } from './withdrawals/withdrawals.module.js';

@Module({
  imports: [
    ConfigModule,
    LoggerModule.forRootAsync({
      inject: [AppConfig],
      useFactory: ({ env }: AppConfig) => ({
        pinoHttp: {
          level: env.LOG_LEVEL,
          transport:
            env.NODE_ENV === 'development' ? { target: 'pino-pretty', options: { singleLine: true } } : undefined,
          // Never log credentials, whatever the log level.
          redact: ['req.headers.authorization', 'req.headers.cookie'],
          genReqId: (req) => {
            const incoming = req.headers['x-request-id'];
            return typeof incoming === 'string' && incoming.length <= 128 ? incoming : randomUUID();
          },
          // Probes hit /health every few seconds; logging them would drown real traffic.
          // Fastify's middleware layer may rewrite req.url, so match the original URL.
          autoLogging: {
            ignore: (req) => ((req as { originalUrl?: string }).originalUrl ?? req.url ?? '').startsWith('/health'),
          },
        },
      }),
    }),
    DbModule,
    AssetsModule,
    LedgerModule,
    WalletModule,
    UsersModule,
    ChainModule,
    DepositsModule,
    WithdrawalsModule,
    KafkaModule,
    OutboxModule,
    WebhooksModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: ApiKeyGuard }],
})
export class AppModule {}

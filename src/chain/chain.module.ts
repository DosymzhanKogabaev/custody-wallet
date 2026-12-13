import { Global, Module } from '@nestjs/common';
import { createPublicClient, http, type PublicClient } from 'viem';
import { AppConfig } from '../config/config.module.js';

export const CHAIN_CLIENT = Symbol('CHAIN_CLIENT');
export type ChainClient = PublicClient;

@Global()
@Module({
  providers: [
    {
      provide: CHAIN_CLIENT,
      inject: [AppConfig],
      useFactory: ({ env }: AppConfig): ChainClient =>
        createPublicClient({
          transport: http(env.RPC_URL, { timeout: 10_000, retryCount: 2 }),
          // viem caches the block number for a few seconds by default; the indexer
          // must see the head as it is now, or it misses a reorg that just happened.
          cacheTime: 0,
        }),
    },
  ],
  exports: [CHAIN_CLIENT],
})
export class ChainModule {}

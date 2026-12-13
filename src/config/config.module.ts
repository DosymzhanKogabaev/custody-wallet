import { Global, Module } from '@nestjs/common';
import { Env, loadEnv } from './env.js';

/** Typed, validated configuration. Injected by class, so no string tokens. */
export class AppConfig {
  constructor(readonly env: Env) {}
}

@Global()
@Module({
  providers: [{ provide: AppConfig, useFactory: () => new AppConfig(loadEnv()) }],
  exports: [AppConfig],
})
export class ConfigModule {}

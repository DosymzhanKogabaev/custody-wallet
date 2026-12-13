import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { configureApp, createHttpAdapter } from './app.setup.js';
import { AppConfig } from './config/config.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, createHttpAdapter(), { bufferLogs: true });
  app.useLogger(app.get(Logger));
  const { env } = app.get(AppConfig);
  configureApp(app, { swagger: env.API_DOCS ? env.API_DOCS === 'true' : env.NODE_ENV !== 'production' });
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
}

void bootstrap();

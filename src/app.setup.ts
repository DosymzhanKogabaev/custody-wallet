import { ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { HttpExceptionFilter } from './common/http-exception.filter.js';

export function createHttpAdapter(): FastifyAdapter {
  return new FastifyAdapter({
    trustProxy: true,
    bodyLimit: 64 * 1024,
    // Route params are validated by the handlers (an externalId may be 128 characters).
    routerOptions: { maxParamLength: 256 },
  });
}

/** Shared by main.ts and the tests, so tests exercise the real HTTP setup. */
export function configureApp(app: NestFastifyApplication, options: { swagger: boolean }): void {
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new HttpExceptionFilter());
  app.enableShutdownHooks();

  if (options.swagger) {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle('Custody Wallet API')
        .setDescription('Operator API. Amounts are decimal strings in base units of the asset.')
        .setVersion('1')
        .addBearerAuth()
        .build(),
    );
    SwaggerModule.setup('docs', app, document);
  }
}

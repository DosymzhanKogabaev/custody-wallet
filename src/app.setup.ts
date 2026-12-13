import { ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { HttpExceptionFilter } from './common/http-exception.filter.js';
import { MetricsService } from './metrics/metrics.service.js';

export function createHttpAdapter(): FastifyAdapter {
  return new FastifyAdapter({
    trustProxy: true,
    bodyLimit: 64 * 1024,
    // Route params are validated by the handlers (an externalId may be 128 characters).
    routerOptions: { maxParamLength: 256 },
    // Fastify assigns the request id the logs carry. Keep the one nginx or the caller sent.
    requestIdHeader: false,
    genReqId: requestId,
  });
}

function requestId(req: IncomingMessage): string {
  const incoming = req.headers['x-request-id'];
  return typeof incoming === 'string' && /^[\w.:-]{1,128}$/.test(incoming) ? incoming : randomUUID();
}

/** Shared by main.ts and the tests, so tests exercise the real HTTP setup. */
export function configureApp(app: NestFastifyApplication, options: { swagger: boolean }): void {
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new HttpExceptionFilter());
  app.enableShutdownHooks();

  const http = app.getHttpAdapter().getInstance();
  // Returned on every response, so a caller can quote it when reporting a problem.
  http.addHook('onRequest', (request, reply, done) => {
    void reply.header('x-request-id', request.id);
    done();
  });

  const { httpRequests } = app.get(MetricsService);
  http.addHook('onResponse', (request, reply, done) => {
    httpRequests.observe(
      { method: request.method, route: request.routeOptions.url ?? 'unmatched', status: reply.statusCode },
      reply.elapsedTime / 1000,
    );
    done();
  });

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

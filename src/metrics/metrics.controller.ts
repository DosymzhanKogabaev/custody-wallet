import { Controller, Get, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { Registry } from 'prom-client';
import { Public } from '../common/api-key.guard.js';
import { MetricsService } from './metrics.service.js';
import { StateMetrics } from './state-metrics.js';

/**
 * Prometheus scrape endpoint. Unauthenticated, like the health checks: it is
 * reached on the internal network, and the load balancer does not route it.
 */
@ApiExcludeController()
@Public()
@Controller('metrics')
export class MetricsController {
  constructor(
    private readonly metrics: MetricsService,
    private readonly state: StateMetrics,
  ) {}

  @Get()
  async scrape(@Res({ passthrough: true }) reply: FastifyReply): Promise<string> {
    const registry = Registry.merge([this.metrics.registry, await this.state.collect()]);
    void reply.header('content-type', registry.contentType);
    return registry.metrics();
  }
}

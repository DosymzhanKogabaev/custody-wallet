import { Injectable } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

/**
 * Metrics this process updates as things happen. Its own registry rather than
 * prom-client's global one, so several app instances in one process (as in the
 * tests) do not collide.
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly httpRequests = new Histogram({
    name: 'wallet_http_request_duration_seconds',
    help: 'HTTP requests by route pattern (not the raw URL, which would make a series per user) and status.',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly leader = new Gauge({
    name: 'wallet_leader',
    help: '1 while this process holds the leader lock for the role, 0 while it waits for it.',
    labelNames: ['role'] as const,
    registers: [this.registry],
  });

  readonly eventsPublished = new Counter({
    name: 'wallet_events_published_total',
    help: 'Outbox events published to Kafka.',
    labelNames: ['type'] as const,
    registers: [this.registry],
  });

  readonly webhookDeliveries = new Counter({
    name: 'wallet_webhook_deliveries_total',
    help: 'Webhook delivery attempts: delivered, retried (moved to a retry topic) or dead_lettered.',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  readonly webhookDuration = new Histogram({
    name: 'wallet_webhook_delivery_duration_seconds',
    help: 'Time the operator endpoint took to answer, including failures and timeouts.',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry });
    // A labelled counter appears on its first increment, and Prometheus cannot see an
    // increase from nothing to 1: start every result at 0 so the first dead letter alerts.
    for (const result of ['delivered', 'retried', 'dead_lettered']) this.webhookDeliveries.inc({ result }, 0);
  }
}

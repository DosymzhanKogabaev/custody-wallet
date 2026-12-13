import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { errorMessage, sleep } from '../common/sleep.js';
import { AppConfig } from '../config/config.module.js';
import { Database, DB } from '../db/db.module.js';
import { outboxEvents } from '../db/schema.js';
import { KafkaService } from '../kafka/kafka.service.js';
import { MetricsService } from '../metrics/metrics.service.js';

const BATCH = 500;
const RETENTION = sql`interval '7 days'`;

/**
 * Publishes outbox rows to Kafka in id order, then marks them published.
 * Delivery is at least once: if the process dies after Kafka acknowledged a
 * batch but before the rows were marked, the batch is published again on
 * restart, with the same event ids, and consumers drop what they have seen.
 * Run in one process at a time, so batches go out in order.
 */
@Injectable()
export class OutboxRelay {
  private readonly logger = new Logger(OutboxRelay.name);
  private batches = 0;

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly config: AppConfig,
    private readonly kafka: KafkaService,
    private readonly metrics: MetricsService,
  ) {}

  async run(signal: AbortSignal): Promise<void> {
    await this.kafka.ensureTopics();
    this.logger.log(`Publishing outbox events to ${this.kafka.topics.events}`);
    const interval = this.config.env.OUTBOX_POLL_INTERVAL_MS;
    let failures = 0;
    while (!signal.aborted) {
      try {
        const published = await this.publishBatch();
        failures = 0;
        if (published < BATCH) await sleep(interval, signal);
      } catch (error) {
        failures++;
        this.logger.warn(`Publishing failed (${failures} in a row): ${errorMessage(error)}`);
        await sleep(Math.min(interval * 2 ** failures, 30_000), signal);
      }
    }
  }

  /** Publishes up to one batch; returns how many events went out. */
  async publishBatch(): Promise<number> {
    const rows = await this.db
      .select()
      .from(outboxEvents)
      .where(isNull(outboxEvents.publishedAt))
      .orderBy(asc(outboxEvents.id))
      .limit(BATCH);
    if (rows.length === 0) return 0;

    await this.kafka.producer().send({
      messages: rows.map((row) => ({
        topic: this.kafka.topics.events,
        key: row.key,
        value: JSON.stringify(row.payload),
        headers: { 'event-id': row.eventId, 'event-type': row.type },
      })),
    });
    await this.db
      .update(outboxEvents)
      .set({ publishedAt: new Date() })
      .where(
        inArray(
          outboxEvents.id,
          rows.map((row) => row.id),
        ),
      );

    for (const row of rows) this.metrics.eventsPublished.inc({ type: row.type });
    if (++this.batches % 100 === 0) await this.prune();
    return rows.length;
  }

  /** Published events stay a week for debugging and replays, then go. */
  private async prune(): Promise<void> {
    await this.db
      .delete(outboxEvents)
      .where(and(isNotNull(outboxEvents.publishedAt), lt(outboxEvents.publishedAt, sql`now() - ${RETENTION}`)));
  }
}

import { Injectable, Logger } from '@nestjs/common';
import type { Message } from '@platformatic/kafka';
import { errorMessage, sleep } from '../common/sleep.js';
import { AppConfig } from '../config/config.module.js';
import { KafkaService } from '../kafka/kafka.service.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { signWebhook } from './signature.js';

type StringMessage = Message<string, string, string, string>;

/** Thrown to stop consuming without committing the message in hand. */
class Stopped extends Error {}

/**
 * Delivers events to the operator's webhook endpoint.
 *
 * Kafka keeps a partition strictly ordered, so a consumer that waited and
 * retried in place would hold up every later event behind one failing
 * delivery. Instead a failed event moves on to a retry topic, one topic per
 * delay (each is then FIFO by due time), and after the last retry to a
 * dead-letter topic, where it waits for a person.
 *
 *   events --fail--> retry.0 --fail--> retry.1 --fail--> ... --fail--> dlq
 *
 * Offsets are committed after an event is delivered or handed to the next
 * topic, so every event is delivered at least once; the operator deduplicates
 * by webhook-id. Consumer groups spread partitions over however many webhook
 * workers run, so this worker needs no leader election.
 */
@Injectable()
export class WebhookDispatcher {
  private readonly logger = new Logger(WebhookDispatcher.name);

  constructor(
    private readonly config: AppConfig,
    private readonly kafka: KafkaService,
    private readonly metrics: MetricsService,
  ) {}

  async run(signal: AbortSignal): Promise<void> {
    await this.kafka.ensureTopics();
    const { events, retries } = this.kafka.topics;
    const prefix = this.config.env.KAFKA_TOPIC_PREFIX;
    this.logger.log(`Delivering ${events} to ${this.config.env.WEBHOOK_URL}`);
    await Promise.all([
      this.consume(events, `${prefix}.webhooks`, null, signal),
      ...retries.map((topic, tier) => this.consume(topic, `${prefix}.webhooks.retry.${tier}`, tier, signal)),
    ]);
  }

  private async consume(topic: string, groupId: string, tier: number | null, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const consumer = this.kafka.consumer(groupId);
      try {
        const stream = await consumer.consume({
          topics: [topic],
          mode: 'committed',
          fallbackMode: 'earliest',
          autocommit: false,
          sessionTimeout: 10_000,
          heartbeatInterval: 1_000,
        });
        const stop = () => void stream.close().catch(() => undefined);
        signal.addEventListener('abort', stop, { once: true });
        try {
          for await (const message of stream) {
            await this.handle(message, tier, signal);
            await message.commit();
          }
        } finally {
          signal.removeEventListener('abort', stop);
        }
      } catch (error) {
        if (!(error instanceof Stopped) && !signal.aborted) {
          this.logger.warn(`Consumer of ${topic} failed, restarting: ${errorMessage(error)}`);
          await sleep(1_000, signal);
        }
      } finally {
        await consumer.close(true).catch(() => undefined);
      }
    }
  }

  private async handle(message: StringMessage, tier: number | null, signal: AbortSignal): Promise<void> {
    const headers = message.headers;
    const attempts = Number(headers.get('attempts') ?? 0);
    if (tier !== null) {
      const dueAt = Number(headers.get('not-before') ?? 0);
      await sleep(Math.max(0, dueAt - Date.now()), signal);
      if (signal.aborted) throw new Stopped();
    }

    const eventId = headers.get('event-id') ?? '';
    const stopTimer = this.metrics.webhookDuration.startTimer();
    const failure = await this.deliver(eventId, message.value);
    stopTimer();
    if (!failure) {
      this.metrics.webhookDeliveries.inc({ result: 'delivered' });
      return;
    }

    const failed = attempts + 1;
    const delays = this.config.env.WEBHOOK_RETRY_DELAYS_MS;
    const { retries, deadLetter } = this.kafka.topics;
    const next = failed <= delays.length ? retries[failed - 1]! : deadLetter;
    const forwarded: Record<string, string> = {
      'event-id': eventId,
      'event-type': headers.get('event-type') ?? '',
      attempts: String(failed),
      'last-error': failure.slice(0, 500),
    };
    if (next !== deadLetter) forwarded['not-before'] = String(Date.now() + delays[failed - 1]!);
    await this.kafka.producer().send({
      messages: [{ topic: next, key: message.key, value: message.value, headers: forwarded }],
    });
    this.metrics.webhookDeliveries.inc({ result: next === deadLetter ? 'dead_lettered' : 'retried' });
    const log = next === deadLetter ? 'error' : 'warn';
    this.logger[log](`Webhook ${eventId} failed (attempt ${failed}): ${failure}; moved to ${next}`);
  }

  /** Returns undefined on a 2xx response, otherwise why it failed. */
  private async deliver(eventId: string, body: string): Promise<string | undefined> {
    const { WEBHOOK_URL, WEBHOOK_SECRET, WEBHOOK_TIMEOUT_MS } = this.config.env;
    if (!WEBHOOK_URL || !WEBHOOK_SECRET) throw new Error('WEBHOOK_URL and WEBHOOK_SECRET are not configured');
    const timestamp = Math.floor(Date.now() / 1000);
    try {
      const response = await fetch(WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'custody-wallet-webhooks',
          'webhook-id': eventId,
          'webhook-timestamp': String(timestamp),
          'webhook-signature': signWebhook(WEBHOOK_SECRET, eventId, timestamp, body),
        },
        body,
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        redirect: 'manual',
      });
      await response.body?.cancel();
      return response.ok ? undefined : `HTTP ${response.status}`;
    } catch (error) {
      return errorMessage(error);
    }
  }
}

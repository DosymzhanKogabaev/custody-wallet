import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import {
  Admin,
  Consumer,
  Producer,
  stringDeserializers,
  stringSerializers,
  type MessagesStream,
} from '@platformatic/kafka';
import { AppConfig } from '../config/config.module.js';

export type StringConsumer = Consumer<string, string, string, string>;
export type StringStream = MessagesStream<string, string, string, string>;

export interface Topics {
  events: string;
  /** One topic per retry delay, so each is FIFO with a single delay. */
  retries: string[];
  deadLetter: string;
}

/** One idempotent producer per process, created on first use; consumers are created per use. */
@Injectable()
export class KafkaService implements OnApplicationShutdown {
  private readonly logger = new Logger(KafkaService.name);
  private producerInstance?: Producer<string, string, string, string>;
  private topicsReady?: Promise<void>;

  constructor(private readonly config: AppConfig) {}

  get topics(): Topics {
    const prefix = this.config.env.KAFKA_TOPIC_PREFIX;
    return {
      events: `${prefix}.events`,
      retries: this.config.env.WEBHOOK_RETRY_DELAYS_MS.map((_, tier) => `${prefix}.webhooks.retry.${tier}`),
      deadLetter: `${prefix}.webhooks.dlq`,
    };
  }

  private get brokers(): string[] {
    const brokers = this.config.env.KAFKA_BROKERS;
    if (brokers.length === 0) throw new Error('KAFKA_BROKERS is not configured in this process');
    return brokers;
  }

  /** Idempotent: the broker drops duplicates of a retried send, and keeps per-partition order. */
  producer(): Producer<string, string, string, string> {
    this.producerInstance ??= new Producer({
      clientId: 'custody-wallet',
      bootstrapBrokers: this.brokers,
      serializers: stringSerializers,
      idempotent: true,
    });
    return this.producerInstance;
  }

  consumer(groupId: string): StringConsumer {
    return new Consumer({
      groupId,
      clientId: 'custody-wallet',
      bootstrapBrokers: this.brokers,
      deserializers: stringDeserializers,
    });
  }

  /** Creates missing topics. Production clusters usually disable auto-creation, so the app says what it needs. */
  ensureTopics(): Promise<void> {
    this.topicsReady ??= (async () => {
      const admin = new Admin({ clientId: 'custody-wallet', bootstrapBrokers: this.brokers });
      try {
        const existing = new Set(await admin.listTopics());
        const { events, retries, deadLetter } = this.topics;
        const missing = [events, ...retries, deadLetter].filter((topic) => !existing.has(topic));
        if (missing.length > 0) {
          await admin.createTopics({ topics: missing, partitions: 3, replicas: 1 });
          this.logger.log(`Created topics ${missing.join(', ')}`);
        }
      } finally {
        await admin.close();
      }
    })().catch((error: unknown) => {
      this.topicsReady = undefined;
      throw error;
    });
    return this.topicsReady;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.producerInstance?.close().catch(() => undefined);
  }
}

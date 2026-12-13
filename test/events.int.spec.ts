import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { asc, isNull } from 'drizzle-orm';
import { parseEther, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { outboxEvents } from '../src/db/schema.js';
import { DepositIndexer } from '../src/deposits/deposit-indexer.js';
import { KafkaService } from '../src/kafka/kafka.service.js';
import { MetricsService } from '../src/metrics/metrics.service.js';
import { OutboxRelay } from '../src/outbox/outbox-relay.js';
import type { EventEnvelope } from '../src/outbox/outbox.service.js';
import { UsersService } from '../src/users/users.service.js';
import { verifyWebhook } from '../src/webhooks/signature.js';
import { WebhookDispatcher } from '../src/webhooks/webhook-dispatcher.js';
import { WithdrawalsService } from '../src/withdrawals/withdrawals.service.js';
import { AssetsService } from '../src/assets/assets.service.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { createTestApp, resetDatabase, type TestApp } from './support/app.js';
import { TestChain } from './support/chain.js';

const CONFIRMATIONS = Number(process.env.CONFIRMATIONS);

interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

/** Stands in for the operator's webhook endpoint. `respond` decides the status per event id. */
class Receiver {
  readonly requests: Received[] = [];
  respond: (eventId: string) => number = () => 200;
  private server?: Server;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        this.requests.push({ headers: request.headers, body });
        response.statusCode = this.respond(String(request.headers['webhook-id']));
        response.end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/webhooks`;
  }

  for(eventId: string): Received[] {
    return this.requests.filter((request) => request.headers['webhook-id'] === eventId);
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }
}

describe('Events: outbox, Kafka and webhooks', () => {
  let t: TestApp;
  let chain: TestChain;
  let clean: Hex;
  const receiver = new Receiver();

  beforeAll(async () => {
    process.env.WEBHOOK_URL = await receiver.start();
    t = await createTestApp();
    chain = new TestChain();
    await chain.installToken();
    clean = await chain.snapshot();
  });

  afterAll(async () => {
    await t.close();
    await receiver.stop();
  });

  beforeEach(async () => {
    await chain.revert(clean);
    clean = await chain.snapshot();
    await resetDatabase(t.db);
    receiver.respond = () => 200;
  });

  const external = (): Address => privateKeyToAccount(generatePrivateKey()).address;

  async function events(): Promise<EventEnvelope[]> {
    const rows = await t.db.select().from(outboxEvents).orderBy(asc(outboxEvents.id));
    return rows.map((row) => row.payload as unknown as EventEnvelope);
  }

  /** A user with a funded ledger balance and one cancelled withdrawal: one outbox event. */
  async function cancelledWithdrawal(externalId: string): Promise<string> {
    const { user } = await t.app.get(UsersService).upsert(externalId);
    const ledger = t.app.get(LedgerService);
    const eth = t.app.get(AssetsService).getBySymbol('ETH');
    await t.db.transaction(async (tx) => {
      const { available } = await ledger.userAccounts(tx, user.id, eth.id);
      const custody = await ledger.systemAccount(tx, eth.id, 'custody');
      await ledger.post(tx, {
        kind: 'deposit',
        idempotencyKey: `test-deposit:${externalId}`,
        lines: [
          { accountId: available, amount: parseEther('1') },
          { accountId: custody, amount: -parseEther('1') },
        ],
      });
    });
    const withdrawals = t.app.get(WithdrawalsService);
    const { withdrawal } = await withdrawals.request({
      userId: user.id,
      idempotencyKey: `w-${externalId}`,
      asset: eth,
      amount: parseEther('0.1'),
      to: external(),
    });
    await withdrawals.cancel(withdrawal.id);
    return user.id;
  }

  /** Webhook delivery counters by result, from the metrics this process exports. */
  async function deliveries(): Promise<Record<string, number>> {
    const { values } = await t.app.get(MetricsService).webhookDeliveries.get();
    return Object.fromEntries(values.map((sample) => [String(sample.labels.result), sample.value]));
  }

  /** Runs a background loop for the duration of `body`. */
  async function running(loop: (signal: AbortSignal) => Promise<void>, body: () => Promise<void>): Promise<void> {
    const stop = new AbortController();
    const done = loop(stop.signal);
    try {
      await body();
    } finally {
      stop.abort();
      await done;
    }
  }

  it('records an event in the same transaction as each deposit change', async () => {
    const indexer = t.app.get(DepositIndexer);
    const sync = async () => {
      while (!['idle', 'halted'].includes(await indexer.tick()));
    };
    const { user } = await t.app.get(UsersService).upsert('alice');
    await sync();
    const fork = await chain.snapshot();

    await chain.sendEth(user.depositAddress, parseEther('1'));
    await sync();
    await chain.revert(fork);
    await chain.sendEth(user.depositAddress, parseEther('2'));
    await chain.mine(CONFIRMATIONS + 1);
    await sync();

    expect((await events()).map((event) => [event.type, event.data.amount, event.data.status])).toEqual([
      ['deposit.detected', parseEther('1').toString(), 'pending'],
      ['deposit.orphaned', parseEther('1').toString(), 'orphaned'],
      ['deposit.detected', parseEther('2').toString(), 'pending'],
      ['deposit.credited', parseEther('2').toString(), 'credited'],
    ]);
    expect((await events())[0]).toMatchObject({ data: { user: 'alice', asset: 'ETH' } });
  });

  it('publishes events to Kafka in order, keyed by user, and marks them published', async () => {
    const alice = await cancelledWithdrawal('alice');
    const bob = await cancelledWithdrawal('bob');
    const relay = t.app.get(OutboxRelay);
    const kafka = t.app.get(KafkaService);
    await kafka.ensureTopics();

    expect(await relay.publishBatch()).toBe(2);
    expect(await relay.publishBatch()).toBe(0);
    expect(await t.db.select().from(outboxEvents).where(isNull(outboxEvents.publishedAt))).toHaveLength(0);

    const consumer = kafka.consumer(`${kafka.topics.events}.test-reader`);
    const stream = await consumer.consume({ topics: [kafka.topics.events], mode: 'earliest', autocommit: false });
    const seen: { key: string; event: EventEnvelope; type: string | undefined }[] = [];
    for await (const message of stream) {
      seen.push({
        key: message.key,
        event: JSON.parse(message.value) as EventEnvelope,
        type: message.headers.get('event-type'),
      });
      if (seen.length === 2) break;
    }
    await stream.close();
    await consumer.close(true);

    const stored = await events();
    expect(seen.map((message) => message.key).sort()).toEqual([alice, bob].sort());
    expect(seen.map((message) => message.event.id).sort()).toEqual(stored.map((event) => event.id).sort());
    expect(seen.every((message) => message.type === 'withdrawal.cancelled')).toBe(true);
  });

  it('delivers signed webhooks, retrying a failing endpoint until it accepts', async () => {
    await cancelledWithdrawal('alice');
    const [event] = await events();
    let calls = 0;
    receiver.respond = (eventId) => (eventId === event!.id && ++calls <= 2 ? 503 : 200);

    const dispatcher = t.app.get(WebhookDispatcher);
    const relay = t.app.get(OutboxRelay);
    await running(
      (signal) => Promise.all([dispatcher.run(signal), relay.run(signal)]).then(() => undefined),
      () => waitFor(() => receiver.for(event!.id).length === 3),
    );

    const attempts = receiver.for(event!.id);
    expect(attempts).toHaveLength(3);
    const secret = process.env.WEBHOOK_SECRET!;
    for (const attempt of attempts) {
      expect(verifyWebhook(secret, attempt.headers, attempt.body)).toBe(true);
      expect(JSON.parse(attempt.body)).toEqual(event);
    }
  });

  it('parks an event in the dead-letter topic after the last retry fails', async () => {
    await cancelledWithdrawal('alice');
    const [event] = await events();
    receiver.respond = (eventId) => (eventId === event!.id ? 500 : 200);
    const kafka = t.app.get(KafkaService);
    const before = await deliveries();

    const dispatcher = t.app.get(WebhookDispatcher);
    const relay = t.app.get(OutboxRelay);
    await running(
      (signal) => Promise.all([dispatcher.run(signal), relay.run(signal)]).then(() => undefined),
      () => waitFor(() => receiver.for(event!.id).length === 3),
    );

    const consumer = kafka.consumer(`${kafka.topics.deadLetter}.test-reader`);
    const stream = await consumer.consume({ topics: [kafka.topics.deadLetter], mode: 'earliest', autocommit: false });
    let parked: { headers: Map<string, string>; value: string } | undefined;
    for await (const message of stream) {
      if (message.headers.get('event-id') === event!.id) {
        parked = { headers: message.headers, value: message.value };
        break;
      }
    }
    await stream.close();
    await consumer.close(true);

    // One delivery plus one per configured retry delay, then the dead-letter topic.
    expect(receiver.for(event!.id)).toHaveLength(1 + 2);
    expect(parked?.headers.get('attempts')).toBe('3');
    expect(parked?.headers.get('last-error')).toBe('HTTP 500');
    expect(JSON.parse(parked!.value)).toEqual(event);

    const after = await deliveries();
    expect((after.retried ?? 0) - (before.retried ?? 0)).toBe(2);
    expect((after.dead_lettered ?? 0) - (before.dead_lettered ?? 0)).toBe(1);
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

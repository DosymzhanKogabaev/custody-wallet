import { Logger } from '@nestjs/common';
import pg from 'pg';
import { errorMessage, sleep } from '../common/sleep.js';

/** Advisory lock keys, first half. The second half identifies the instance, e.g. the chain id. */
export const LockNamespace = {
  indexer: 727_100,
  withdrawals: 727_101,
  outbox: 727_103,
  /** Transaction-scoped lock around nonce allocation. */
  nonces: 727_102,
} as const;

export interface LeaderOptions {
  /** For logs and pg_stat_activity. */
  name: string;
  databaseUrl: string;
  lockKey: readonly [number, number];
  /** How often a standby retries the lock. */
  retryMs?: number;
  /** How often the leader checks that its lock connection is alive. */
  heartbeatMs?: number;
  /** Told when this process gains or loses leadership, e.g. to export it as a metric. */
  onChange?: (leader: boolean) => void;
}

export interface Leadership {
  /** Aborted when the lock is lost or the process is stopping. */
  signal: AbortSignal;
}

/**
 * Runs `work` only while this process holds a PostgreSQL session advisory lock,
 * so of many replicas exactly one runs it at a time. The lock lives on its own
 * connection: when the process dies or the connection breaks, PostgreSQL drops
 * the lock and a standby takes over on its next retry.
 *
 * There is no fencing token, so an old leader that lost its connection may
 * still finish the step it was in while the new leader starts. The workers are
 * written so that this is harmless: every write is idempotent or guarded by a
 * status transition.
 */
export async function runAsLeader(
  options: LeaderOptions,
  stop: AbortSignal,
  work: (leadership: Leadership) => Promise<void>,
): Promise<void> {
  const logger = new Logger(`Leader:${options.name}`);
  const retryMs = options.retryMs ?? 5_000;
  options.onChange?.(false);
  while (!stop.aborted) {
    const lock = await acquire(options, retryMs, stop, logger);
    if (!lock) return;
    logger.log('Acquired leadership');
    options.onChange?.(true);
    try {
      await work({ signal: lock.signal });
    } catch (error) {
      logger.error(`Stopped after an error: ${errorMessage(error)}`);
    } finally {
      options.onChange?.(false);
      await lock.release();
    }
    await sleep(retryMs, stop);
  }
}

async function acquire(
  options: LeaderOptions,
  retryMs: number,
  stop: AbortSignal,
  logger: Logger,
): Promise<HeldLock | undefined> {
  while (!stop.aborted) {
    const client = new pg.Client({
      connectionString: options.databaseUrl,
      application_name: `custody-wallet:${options.name}`,
      keepAlive: true,
      query_timeout: 10_000,
    });
    // Without a listener, a connection error would crash the process.
    client.on('error', (error) => logger.warn(`Lock connection error: ${error.message}`));
    try {
      await client.connect();
      while (!stop.aborted) {
        const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1, $2) AS locked', [
          ...options.lockKey,
        ]);
        if (rows[0]?.locked) {
          return new HeldLock(client, options.heartbeatMs ?? 5_000, stop, logger);
        }
        await sleep(retryMs, stop);
      }
    } catch (error) {
      logger.warn(`Could not try the lock: ${errorMessage(error)}`);
    }
    await client.end().catch(() => undefined);
    await sleep(retryMs, stop);
  }
  return undefined;
}

class HeldLock {
  readonly signal: AbortSignal;
  private readonly lost = new AbortController();
  private readonly heartbeat: NodeJS.Timeout;
  private released = false;

  constructor(
    private readonly client: pg.Client,
    heartbeatMs: number,
    stop: AbortSignal,
    logger: Logger,
  ) {
    this.signal = AbortSignal.any([stop, this.lost.signal]);
    const lose = (reason: string) => {
      if (this.released || this.lost.signal.aborted) return;
      logger.error(`Lost leadership: ${reason}`);
      this.lost.abort();
    };
    client.on('error', (error) => lose(error.message));
    client.on('end', () => lose('lock connection closed'));
    this.heartbeat = setInterval(() => {
      client.query('SELECT 1').catch((error: unknown) => lose(errorMessage(error)));
    }, heartbeatMs);
    this.heartbeat.unref();
  }

  /** Closing the session releases the lock. */
  async release(): Promise<void> {
    this.released = true;
    clearInterval(this.heartbeat);
    await this.client.end().catch(() => undefined);
  }
}

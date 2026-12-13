import { Logger } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { runAsLeader, type LeaderOptions } from '../src/workers/leader-lock.js';

describe('runAsLeader (PostgreSQL advisory lock)', () => {
  beforeAll(() => {
    Logger.overrideLogger(false);
  });

  const options = (name: string): LeaderOptions => ({
    name,
    databaseUrl: process.env.DATABASE_URL!,
    lockKey: [1, Math.floor(Math.random() * 1_000_000)],
    retryMs: 50,
    heartbeatMs: 50,
  });

  it('lets one of two candidates work at a time and hands over when the leader stops', async () => {
    const shared = options('test');
    const log: string[] = [];
    const stopA = new AbortController();
    const stopB = new AbortController();

    const work =
      (name: string) =>
      async ({ signal }: { signal: AbortSignal }) => {
        log.push(`${name} started`);
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        log.push(`${name} stopped`);
      };

    const a = runAsLeader(shared, stopA.signal, work('a'));
    await waitFor(() => log.includes('a started'));
    const b = runAsLeader(shared, stopB.signal, work('b'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(log).toEqual(['a started']);

    stopA.abort();
    await a;
    await waitFor(() => log.includes('b started'));
    expect(log).toEqual(['a started', 'a stopped', 'b started']);

    stopB.abort();
    await b;
  });

  it('reports when a process gains and loses leadership, for the leader metric', async () => {
    const shared = options('reported');
    const changes: string[] = [];
    const hold = ({ signal }: { signal: AbortSignal }) =>
      new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    const stopA = new AbortController();
    const stopB = new AbortController();

    const a = runAsLeader({ ...shared, onChange: (leader) => changes.push(`a ${leader}`) }, stopA.signal, hold);
    await waitFor(() => changes.includes('a true'));
    const b = runAsLeader({ ...shared, onChange: (leader) => changes.push(`b ${leader}`) }, stopB.signal, hold);
    await waitFor(() => changes.includes('b false'));
    stopA.abort();
    await a;
    await waitFor(() => changes.includes('b true'));
    stopB.abort();
    await b;

    expect(changes).toEqual(['a false', 'a true', 'b false', 'a false', 'b true', 'b false']);
  });

  it('retries after the work fails, keeping leadership available to others', async () => {
    const stop = new AbortController();
    let attempts = 0;
    const done = runAsLeader(options('flaky'), stop.signal, () => {
      attempts++;
      if (attempts >= 3) stop.abort();
      return Promise.reject(new Error('boom'));
    });
    await done;
    expect(attempts).toBe(3);
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

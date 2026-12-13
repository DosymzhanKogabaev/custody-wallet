import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { configureApp, createHttpAdapter } from '../../src/app.setup.js';
import { Database, DB } from '../../src/db/db.module.js';

export interface TestApp {
  app: NestFastifyApplication;
  db: Database;
  close(): Promise<void>;
}

export async function createTestApp(): Promise<TestApp> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  // No logger: the services log reorgs and credits, which is noise in test output.
  const app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(), { logger: false });
  configureApp(app, { swagger: false });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return { app, db: app.get<Database>(DB), close: () => app.close() };
}

/**
 * Clears everything except the assets registered at start. TRUNCATE skips the
 * append-only row triggers; see the ledger_invariants migration.
 */
export async function resetDatabase(db: Database): Promise<void> {
  await db.execute(
    sql`TRUNCATE users, deposit_addresses, ledger_accounts, ledger_transactions, ledger_entries, deposits, chain_blocks, indexer_state, withdrawals, outbox_events RESTART IDENTITY CASCADE`,
  );
  await db.execute(sql`ALTER SEQUENCE deposit_address_index_seq RESTART`);
}

/** Every cached balance must equal the sum of its entries. */
export async function assertLedgerConsistent(db: Database): Promise<void> {
  const drift = await db.execute<{ id: string }>(sql`
    SELECT a.id
      FROM ledger_accounts a
      LEFT JOIN ledger_entries e ON e.account_id = a.id
     GROUP BY a.id, a.balance
    HAVING a.balance <> COALESCE(SUM(e.amount), 0)`);
  expect(drift.rows).toEqual([]);
}

export const API_KEY = (): string => process.env.API_KEY as string;
export const auth = (): Record<string, string> => ({ authorization: `Bearer ${API_KEY()}` });

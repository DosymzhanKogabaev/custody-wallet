import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgSequence,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Token amounts in base units (wei, or 10^-decimals of a token). uint256 needs
 * up to 78 decimal digits, so NUMERIC(78, 0) on the database side and bigint in
 * TypeScript; a JS number would silently lose precision above 2^53.
 */
export const amount = customType<{ data: bigint; driverData: string }>({
  dataType: () => 'numeric(78, 0)',
  toDriver: (value: bigint): string => value.toString(),
  fromDriver: (value: string): bigint => BigInt(value),
});

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

export const assets = pgTable(
  'assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chainId: integer('chain_id').notNull(),
    symbol: text('symbol').notNull(),
    /** Null for the chain's native coin. */
    contractAddress: text('contract_address'),
    decimals: smallint('decimals').notNull(),
    minDeposit: amount('min_deposit')
      .notNull()
      .default(sql`0`),
    createdAt: createdAt(),
  },
  (t) => [
    unique('assets_chain_contract_uq').on(t.chainId, t.contractAddress).nullsNotDistinct(),
    unique('assets_chain_symbol_uq').on(t.chainId, t.symbol),
  ],
);

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** The operator's own id for the user. */
  externalId: text('external_id').notNull().unique('users_external_id_uq'),
  createdAt: createdAt(),
});

/**
 * Amounts are signed from the ledger's point of view: positive is a credit.
 * User accounts are liabilities (what we owe users), so they stay positive.
 * `custody` is the asset side, what we hold on chain, so it carries a negative
 * balance equal to the sum of everything we owe for that asset.
 */
export const accountKind = pgEnum('account_kind', ['user_available', 'user_held', 'custody', 'network_fees']);

export const ledgerAccounts = pgTable(
  'ledger_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id),
    userId: uuid('user_id').references(() => users.id),
    kind: accountKind('kind').notNull(),
    balance: amount('balance')
      .notNull()
      .default(sql`0`),
    allowNegative: boolean('allow_negative').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('ledger_accounts_owner_uq').on(t.userId, t.assetId, t.kind).nullsNotDistinct(),
    // The last line of defence against overdrafts: even a buggy caller cannot
    // commit a negative user balance.
    check('ledger_accounts_balance_non_negative', sql`${t.allowNegative} OR ${t.balance} >= 0`),
    check(
      'ledger_accounts_owner_matches_kind',
      sql`(${t.kind} IN ('user_available', 'user_held')) = (${t.userId} IS NOT NULL)`,
    ),
  ],
);

export const ledgerTransactionKind = pgEnum('ledger_transaction_kind', [
  'deposit',
  'withdrawal_hold',
  'withdrawal_release',
  'withdrawal_settle',
  'network_fee',
  'adjustment',
]);

export const ledgerTransactions = pgTable('ledger_transactions', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: ledgerTransactionKind('kind').notNull(),
  /** Derived from the business event, e.g. `deposit:<depositId>`; posting twice is a no-op. */
  idempotencyKey: text('idempotency_key').notNull().unique('ledger_transactions_idempotency_key_uq'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
});

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    transactionId: uuid('transaction_id')
      .notNull()
      .references(() => ledgerTransactions.id),
    accountId: uuid('account_id')
      .notNull()
      .references(() => ledgerAccounts.id),
    amount: amount('amount').notNull(),
    /** Account balance right after this entry, for statements without re-summing history. */
    balanceAfter: amount('balance_after').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('ledger_entries_account_id_idx').on(t.accountId, t.id),
    index('ledger_entries_transaction_id_idx').on(t.transactionId),
    check('ledger_entries_amount_non_zero', sql`${t.amount} <> 0`),
  ],
);

export const depositAddressIndex = pgSequence('deposit_address_index_seq', { startWith: 0, minValue: 0 });

export const depositAddresses = pgTable(
  'deposit_addresses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    chainId: integer('chain_id').notNull(),
    /** EIP-55 checksummed. */
    address: text('address').notNull(),
    derivationIndex: integer('derivation_index').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('deposit_addresses_user_chain_uq').on(t.userId, t.chainId),
    unique('deposit_addresses_chain_address_uq').on(t.chainId, t.address),
    unique('deposit_addresses_chain_index_uq').on(t.chainId, t.derivationIndex),
  ],
);

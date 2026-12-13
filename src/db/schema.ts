import { sql } from 'drizzle-orm';
import {
  bigint,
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
  primaryKey,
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

/**
 * The chain as the indexer has verified it: each stored block's parent is the
 * stored block below it. A reorg rewinds this table to the common ancestor.
 * Only a recent window is kept; older blocks are pruned.
 */
export const chainBlocks = pgTable(
  'chain_blocks',
  {
    chainId: integer('chain_id').notNull(),
    number: bigint('number', { mode: 'number' }).notNull(),
    hash: text('hash').notNull(),
    parentHash: text('parent_hash').notNull(),
    indexedAt: timestamp('indexed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'chain_blocks_pk', columns: [t.chainId, t.number] })],
);

/**
 * pending: seen on chain, waiting for confirmations.
 * credited: confirmed and posted to the ledger.
 * orphaned: its block was dropped by a reorg before it was credited.
 * below_minimum: smaller than the asset's minimum deposit; recorded, never credited.
 */
export const depositStatus = pgEnum('deposit_status', ['pending', 'credited', 'orphaned', 'below_minimum']);

export const deposits = pgTable(
  'deposits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chainId: integer('chain_id').notNull(),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    address: text('address').notNull(),
    txHash: text('tx_hash').notNull(),
    /** Position of the Transfer log in the block; null for a native coin transfer. */
    logIndex: integer('log_index'),
    blockNumber: bigint('block_number', { mode: 'number' }).notNull(),
    blockHash: text('block_hash').notNull(),
    amount: amount('amount').notNull(),
    status: depositStatus('status').notNull(),
    ledgerTransactionId: uuid('ledger_transaction_id').references(() => ledgerTransactions.id),
    detectedAt: timestamp('detected_at', { withTimezone: true }).notNull().defaultNow(),
    creditedAt: timestamp('credited_at', { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  (t) => [
    // A transfer is identified by where it was seen. The same transaction mined
    // again in another block after a reorg is a new row with its own confirmations.
    unique('deposits_occurrence_uq').on(t.chainId, t.blockHash, t.txHash, t.logIndex).nullsNotDistinct(),
    index('deposits_pending_idx')
      .on(t.chainId, t.blockNumber)
      .where(sql`${t.status} = 'pending'`),
    index('deposits_user_idx').on(t.userId, t.detectedAt),
    check('deposits_amount_positive', sql`${t.amount} > 0`),
    check('deposits_credited_has_ledger_tx', sql`(${t.status} = 'credited') = (${t.ledgerTransactionId} IS NOT NULL)`),
  ],
);

/** Set when the indexer stops itself (a reorg deeper than the confirmation depth); cleared by an operator. */
export const indexerState = pgTable('indexer_state', {
  chainId: integer('chain_id').primaryKey(),
  haltedReason: text('halted_reason'),
  haltedAt: timestamp('halted_at', { withTimezone: true }),
});

/**
 * pending: funds held, waiting for the signer.
 * signed: nonce assigned and the raw transaction stored, not yet accepted by a node.
 * broadcast: accepted by a node, waiting for confirmations.
 * confirmed: mined, confirmed and settled in the ledger.
 * failed: mined but reverted; the hold was released.
 * cancelled: cancelled before signing; the hold was released.
 */
export const withdrawalStatus = pgEnum('withdrawal_status', [
  'pending',
  'signed',
  'broadcast',
  'confirmed',
  'failed',
  'cancelled',
]);

export const withdrawals = pgTable(
  'withdrawals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chainId: integer('chain_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => assets.id),
    /** The operator's Idempotency-Key header, unique per user. */
    idempotencyKey: text('idempotency_key').notNull(),
    toAddress: text('to_address').notNull(),
    amount: amount('amount').notNull(),
    status: withdrawalStatus('status').notNull().default('pending'),
    fromAddress: text('from_address'),
    nonce: integer('nonce'),
    txHash: text('tx_hash'),
    /** Stored before the first broadcast, so a retry sends the very same transaction. */
    rawTransaction: text('raw_transaction'),
    /** gas limit x max fee per gas: the most this transaction can cost in the native coin. */
    maxFee: amount('max_fee'),
    /** gas used x effective gas price, known once mined. */
    fee: amount('fee'),
    blockNumber: bigint('block_number', { mode: 'number' }),
    failureReason: text('failure_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    signedAt: timestamp('signed_at', { withTimezone: true }),
    lastBroadcastAt: timestamp('last_broadcast_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    unique('withdrawals_user_idempotency_uq').on(t.userId, t.idempotencyKey),
    // Two different transactions must never be signed with one nonce: only one of them could be mined.
    unique('withdrawals_sender_nonce_uq').on(t.chainId, t.fromAddress, t.nonce),
    unique('withdrawals_tx_hash_uq').on(t.txHash),
    index('withdrawals_open_idx')
      .on(t.chainId, t.status, t.createdAt)
      .where(sql`${t.status} IN ('pending', 'signed', 'broadcast')`),
    index('withdrawals_user_idx').on(t.userId, t.assetId, t.createdAt),
    check('withdrawals_amount_positive', sql`${t.amount} > 0`),
    check(
      'withdrawals_signed_has_transaction',
      sql`(${t.status} IN ('pending', 'cancelled')) = (${t.rawTransaction} IS NULL)`,
    ),
    check(
      'withdrawals_transaction_complete',
      sql`(${t.rawTransaction} IS NULL) = (${t.txHash} IS NULL AND ${t.nonce} IS NULL AND ${t.fromAddress} IS NULL)`,
    ),
  ],
);

/**
 * Transactional outbox. An event row is written in the same transaction as the
 * change it describes, so there is never a change without its event or an event
 * without its change. The relay publishes rows to Kafka in id order and marks them.
 */
export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    /** The id consumers deduplicate by; also the webhook-id. */
    eventId: uuid('event_id').notNull().unique('outbox_events_event_id_uq'),
    type: text('type').notNull(),
    /** Kafka message key: one user's events stay in order on one partition. */
    key: text('key').notNull(),
    /** The full event envelope as published. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    index('outbox_events_unpublished_idx')
      .on(t.id)
      .where(sql`${t.publishedAt} IS NULL`),
  ],
);

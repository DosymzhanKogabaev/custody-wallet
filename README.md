# custody-wallet

A custodial wallet backend for EVM chains, built the way a casino, exchange or payment app would need one: every user gets a deposit address, on-chain deposits are credited only after enough confirmations and survive chain reorganisations, balances live in a double-entry ledger that cannot be overdrawn, and the operator is notified of every change through Kafka and signed webhooks.

**Stack:** Node.js 22, TypeScript, NestJS 12 on Fastify, PostgreSQL 17 with Drizzle ORM, viem, Kafka (Redpanda locally), Docker Compose, Vitest.

## Status

| Phase | Scope                                                                             | State   |
| ----- | --------------------------------------------------------------------------------- | ------- |
| 1     | Ledger, users, HD deposit addresses, operator API, Docker, CI                     | done    |
| 2     | Deposit indexer: block scanning, confirmations, reorg handling                    | next    |
| 3     | Withdrawals: holds, limits, signing, nonce management, confirmation tracking      | planned |
| 4     | Transactional outbox, Kafka, signed webhooks with retries and a dead-letter topic | planned |
| 5     | Two API replicas behind nginx, leader election for workers, metrics               | planned |

## How money is modelled

Balances are a double-entry ledger in PostgreSQL. A ledger transaction is a set of entries that sums to zero, and amounts are integers in the asset's base units (wei for ETH), stored as `NUMERIC(78, 0)` and handled as `bigint`, so a uint256 never loses precision.

Every user has two accounts per asset: `available` and `held` (funds reserved for a pending withdrawal). Each asset has a `custody` account for what the wallet holds on chain. Amounts are signed from the ledger's side, so user accounts (liabilities) are positive and `custody` is negative by the same total:

| Event                         | Entries                           |
| ----------------------------- | --------------------------------- |
| Deposit of 100 confirmed      | user available +100, custody -100 |
| Withdrawal of 30 requested    | user available -30, user held +30 |
| Withdrawal confirmed on chain | user held -30, custody +30        |
| Withdrawal failed             | user held -30, user available +30 |

The database enforces the rules itself, so a bug in the application cannot break them:

- a `CHECK` constraint keeps user balances non-negative, which also makes concurrent spends safe without explicit locks;
- a deferred constraint trigger rejects, at commit, any transaction whose entries do not sum to zero or mix assets;
- triggers make the ledger append-only: corrections are new transactions, never edits;
- every ledger transaction carries an idempotency key derived from the business event, so retrying an event cannot post it twice.

Why these choices and not the alternatives: see [DECISIONS.md](DECISIONS.md).

## Deposit addresses

Addresses follow the standard path `m/44'/60'/0'/0/i` and are derived from an account-level **xpub**. The API process never holds a private key: anyone who reads its config can watch deposits but cannot move funds.

## Running it

Requires Docker.

```bash
docker compose up --build
```

This starts PostgreSQL, runs the migrations as a one-off job, then starts the API on port 3000. OpenAPI docs are at <http://localhost:3000/docs>.

```bash
KEY=dev-api-key-change-me-0123456789abcdef

# Create a user (safe to retry: the second call returns the same user and address)
curl -X PUT -H "Authorization: Bearer $KEY" localhost:3000/v1/users/player-1

# Balances per asset, as strings in base units
curl -H "Authorization: Bearer $KEY" localhost:3000/v1/users/player-1

# Ledger history, newest first, with cursor pagination
curl -H "Authorization: Bearer $KEY" "localhost:3000/v1/users/player-1/entries?limit=20"
```

## Tests

```bash
npm ci
npm test                                          # unit tests
docker compose -f docker-compose.test.yml up -d   # PostgreSQL for integration tests
npm run test:int                                  # integration tests against a real database
```

The integration tests run against PostgreSQL, not mocks. Among other things they check that 25 concurrent withdrawals racing for one balance never overdraw it, that transfers locking the same accounts in opposite directions never deadlock, that the database refuses an unbalanced or edited ledger even when the service is bypassed, and that concurrent creation of one user yields one user and one address.

## Layout

```
src/
  assets/     configured assets, registered in the database on start
  common/     errors, API key guard, error filter
  config/     environment schema (zod), validated at start
  db/         Drizzle schema, migrations runner
  ledger/     double-entry posting, balances, history
  users/      operator API for users
  wallet/     HD deposit address derivation from an xpub
drizzle/      SQL migrations, including the ledger invariants
test/         integration tests
```

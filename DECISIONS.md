# Decisions

Why the project is built the way it is, and what would make me change each choice.

## Amounts: integers in base units, `NUMERIC(78, 0)` and `bigint`

Token amounts are uint256 on chain. A JavaScript `number` is exact only up to 2^53 (about 0.009 ETH in wei), and a float column rounds. So amounts are integers in base units end to end: `NUMERIC(78, 0)` in PostgreSQL (78 digits hold any uint256), `bigint` in TypeScript, decimal strings in the API. Formatting to "1.5 ETH" is the client's job, using the `decimals` the API returns.

Rejected: `DOUBLE PRECISION` (rounds), `BIGINT` (overflows at 9.2 ETH in wei), a decimal library in the domain (still needs an exact database type, and `bigint` is native).

## Double-entry ledger with signed amounts

Each ledger transaction is a set of entries summing to zero, so money is never created or lost by a bug in one code path: it can only move between accounts. Amounts are signed from the ledger's side (credit positive). User accounts are liabilities and stay positive; the asset's `custody` account is the other side and carries the negative total of what is owed.

Separate debit and credit columns would read more like accounting textbooks, but signed amounts make the zero-sum rule a single `SUM` and keep balance updates a single addition.

## Overdrafts are stopped by the database, not by a read-then-write check

The naive check (read the balance, compare, then write) is a race: two withdrawals both read 100 and both spend 80. The usual fix is `SELECT ... FOR UPDATE` before the comparison. Here the balance changes with a single atomic `UPDATE ... SET balance = balance + $amount`, and a `CHECK (allow_negative OR balance >= 0)` constraint rejects the result if it would go negative. PostgreSQL serialises concurrent updates of one row, so the constraint sees every final value. The integration tests race 25 holds of 10 against a balance of 100 and expect exactly 10 to succeed.

Accounts within one transaction are always updated in id order, so two transactions touching the same pair of accounts lock them in the same order and cannot deadlock (also covered by a test).

What would change this: if a balance rule ever depended on several rows (for example a credit limit shared across accounts), I would lock explicitly with `FOR UPDATE` in a fixed order.

## The database enforces the ledger invariants too

The service validates every posting, but the rules that matter most are also enforced by PostgreSQL, because a ledger is exactly where a "this can't happen" bug is expensive:

- a deferred constraint trigger checks at commit that each transaction sums to zero and uses a single asset;
- `ledger_entries` and `ledger_transactions` reject `UPDATE` and `DELETE`, so history is append-only and corrections are new transactions;
- each entry stores `balance_after`, and a test checks that every cached balance equals the sum of its entries.

Caveat: row triggers do not fire on `TRUNCATE`. The tests use it to reset state; in production the application role must not have the `TRUNCATE` privilege.

## Idempotency keys come from the business event

Every ledger transaction has a unique key derived from what caused it (`deposit:<id>`, and later `withdrawal:<id>:hold`). Posting inserts with `ON CONFLICT DO NOTHING`: a duplicate returns the original transaction and changes nothing. If two posts with one key run at once, the second waits on the unique index until the first commits, then sees the conflict. Reusing a key for a different kind of operation is an error rather than a silent no-op.

## Deposit addresses come from an xpub; the API holds no private keys

Deposit addresses use the standard path `m/44'/60'/0'/0/i`, derived from an account-level extended public key. The API can create addresses and recognise deposits but cannot sign anything, so leaking its config or memory does not lose funds. Signing for withdrawals will live in a separate worker (phase 3), and in production its key would sit in a KMS or HSM rather than an environment variable. The derivation index comes from a PostgreSQL sequence, so concurrent user creation never reuses an index; gaps from rolled-back transactions are harmless.

The deriver refuses an extended private key and an xpub from the wrong depth, two easy configuration mistakes that would otherwise produce valid-looking but wrong addresses.

## Migrations run once, as a separate job

Running migrations from every replica at start is a race. In Compose they run as a one-off `migrate` service that the app waits for (`service_completed_successfully`); in Kubernetes it would be a Job or an init step of the release. The runner also takes a PostgreSQL advisory lock, so even two runners started at once apply each migration exactly once.

## Drizzle ORM

The ledger depends on exact SQL: atomic updates, `ON CONFLICT`, `NULLS NOT DISTINCT` unique constraints, deferred constraint triggers. Drizzle keeps queries close to SQL while staying typed, and its migrations are plain SQL files that can be reviewed and extended by hand (the invariants migration is hand-written). TypeORM and Prisma hide more of the SQL and make the hand-written parts harder to keep in sync.

## NestJS 12 on Fastify, ESM, Vitest

NestJS 12 is ESM-only, so the project is ESM. Jest cannot load ESM dependencies on Node 22 without experimental flags, so tests run on Vitest, with SWC compiling TypeScript because Nest's dependency injection needs decorator metadata that esbuild does not emit. Fastify is used for its lower per-request overhead than Express.

## One operator, one API key

The wallet serves one operator (the casino or exchange backend), authenticated by a bearer key compared in constant time. Multi-tenancy (a tenant id on every row and per-tenant keys) is a known extension point, not needed to show the money flows.

## Docker image

Multi-stage build on `node:22-alpine`: the runtime image has compiled JavaScript, production dependencies and migrations only, and runs as the unprivileged `node` user, about 530 MB uncompressed. Production `node_modules` is about 250 MB, a third of it `viem` and its `ox` dependency; bundling the app could shrink it further, at the cost of a less transparent build.

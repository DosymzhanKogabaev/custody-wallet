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

Deposit addresses use the standard path `m/44'/60'/0'/0/i`, derived from an account-level extended public key. The API can create addresses and recognise deposits but cannot sign anything, so leaking its config or memory does not lose funds. Withdrawals are signed by a separate worker with its own hot wallet key (see below); in production that key would sit in a KMS or HSM rather than an environment variable. The derivation index comes from a PostgreSQL sequence, so concurrent user creation never reuses an index; gaps from rolled-back transactions are harmless.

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

## Deposits: one block at a time, verified by parent hash

The indexer stores each block it processes (number, hash, parent hash) and accepts the next block only if its parent hash is the stored tip's hash. That makes `chain_blocks` a chain the indexer has verified itself, and turns reorg detection into a comparison of two hashes. Only the last `MAX_REORG_DEPTH` blocks are kept.

Processing one block per step is slow for catching up on a long history, but every step is a small transaction that is easy to reason about. A faster version would fetch logs for a range of blocks that are already below the reorg window, where the parent-hash check matters less, and keep block-by-block processing near the head.

Within a block, logs are fetched by block hash, not by number: if the chain reorganises between two RPC calls, a query by number could mix logs of two different blocks. For the same reason, a native transfer's receipt must come from the block being processed, or the step is retried.

## Confirmations count from the verified tip

A deposit in block `b` has `tip - b + 1` confirmations, where `tip` is the newest block the indexer has verified, not the node's latest block. The node may already be on a branch where the deposit's block no longer exists; until the indexer has walked that far, it has not seen the evidence. Counting from the node's head would credit on the strength of blocks nobody checked.

The default is 12 confirmations, the traditional Ethereum figure from proof-of-work days. Since the Merge, many custodians wait for finality instead (about two epochs, 64 blocks), and a production setup would set the depth per chain and per asset, or follow the `finalized` block tag on chains that have one.

## Reorgs: orphan what is pending, halt on what is credited

When the indexer finds that its tip was replaced, it walks back until a stored block's hash matches the node's block at that height, and in one transaction deletes the stored blocks above that ancestor and marks their pending deposits `orphaned`.

A deposit is identified by where it was seen (block hash, transaction hash, log index), not by the transaction alone. If the same transaction is mined again on the new branch, it is a new deposit that waits for its own confirmations. The log index may change between branches anyway, so it cannot be the identity of a transfer across a reorg. The old row stays as `orphaned`, so the history shows what happened.

A reorg that would remove a credited deposit is deeper than the confirmation depth, which by definition should not happen. The indexer does not try to reverse the credit: by then the user may have bet or withdrawn the funds, and the reversal might not even fit in their balance. It halts, records the reason, and waits for an operator. Stopping deposits is the safe failure mode for a custodian; silently guessing is not.

The rewind locks the affected deposit rows (`SELECT ... FOR UPDATE`), so a credit running at the same moment either commits first and is then seen as credited, or waits and then finds the deposit no longer pending.

## What deposits are not seen

- Native coin sent by a contract (an internal transaction) carries no log and does not appear in the block's transaction list; seeing it needs trace APIs (`debug_traceBlock` or a provider's equivalent). Exchanges usually accept that limitation or run tracing nodes.
- Only configured tokens are watched. Tokens that charge fees on transfer or rebase would need balance-based accounting instead of event-based accounting.
- Deposits below the asset's minimum are recorded as `below_minimum` and not credited. Dust sent to many addresses is a common way to poison address histories, and crediting it costs more in sweeping gas than it is worth.

## Leader election with a PostgreSQL advisory lock

Exactly one process should index a chain. Workers compete for a session-level advisory lock on a dedicated connection; the holder indexes, the others retry every few seconds. If the leader crashes or its connection breaks, PostgreSQL releases the lock and a standby takes over. This needs no extra infrastructure, since PostgreSQL is already the source of truth.

The lock has no fencing token, so a leader that lost its connection can still finish the step it was in. Every write the indexer makes tolerates that: blocks are inserted with `ON CONFLICT DO NOTHING`, deposits are unique by where they were seen, and crediting is a guarded status transition (`pending` to `credited` under a row lock) whose ledger posting has an idempotency key. Something like etcd or Kubernetes leases would give fencing, at the cost of another moving part.

## A local chain for tests: Anvil

The tests run against Anvil, a local EVM node. It can take snapshots and revert to them, which is how the tests stage reorgs: snapshot, send a deposit, let the indexer see it, revert, mine a different branch. That exercises the same RPC calls a real node answers, so the tests cover the code that talks to the chain, not a mock of it.

The test token is a minimal ERC-20 written for this project (`contracts/TestUSD.sol`) with no constructor state. Its compiled runtime code is placed at the configured address with `anvil_setCode`, so the token address is the same on every run without depending on deployment order.

## Withdrawals: hold first, sign later, in another process

A withdrawal request does three things in one database transaction: it creates the withdrawal, checks the limits, and moves the amount from `available` to `held`. Either all of it happens or none of it, so there is never a withdrawal without its hold, and the user cannot spend the same funds twice while the transaction is on its way.

Signing is a separate step in the withdrawals worker. That keeps the API fast and stateless, and it keeps the hot wallet key out of the API replicas, which face the network. In production the key would sit in a KMS or HSM and the worker would ask it to sign; `HotWallet` has a one-method interface so that swap is local.

## Idempotency of requests

The operator sends an `Idempotency-Key` header, unique per user. The same key with the same asset, amount and destination returns the existing withdrawal (200 instead of 201); the same key with different parameters is a 409, because that is a bug on the operator's side that should not be silently "fixed" by returning an unrelated withdrawal. A unique constraint on `(user_id, idempotency_key)` makes concurrent retries safe: the second insert waits for the first transaction and then sees the conflict.

## Limits, and why the daily limit needs a lock

Each asset has a per-withdrawal and a daily limit, configured explicitly; an asset without limits cannot be withdrawn at all, so forgetting to configure one fails closed. The daily limit counts every withdrawal of the last 24 hours that did not return the money (cancelled and failed ones do not count).

Summing "today's withdrawals" and then inserting is a read-then-write race: ten parallel requests could each see room for one more. The request locks the user's `available` account row for that asset before summing, which serialises one user's withdrawals of one asset while leaving everyone else unaffected. The integration test fires ten requests at a limit that fits three and expects exactly three to succeed; without the lock it fails.

A real operator would add more checks here: address screening (sanctions and stolen-funds lists), a manual approval queue above a threshold, and a cool-down after a password or 2FA change. They fit the same place in the flow.

## Nonces: allocated by the service, never reused

An account's transactions are mined strictly in nonce order, and two different transactions with the same nonce cannot both be mined. The worker allocates nonces itself rather than asking the node each time, because the node's pending count does not know about transactions the worker has signed but not yet sent:

- the next nonce is one past the highest nonce this service has signed from that address; the very first one comes from the chain;
- allocation runs under a transaction-scoped advisory lock, so it is sequential even if two signers ever overlapped;
- a unique constraint on `(chain_id, from_address, nonce)` is the backstop: the database refuses a second transaction for a nonce.

If the chain's nonce for the hot wallet is ahead of the highest nonce the service signed, something else has sent from the key. The worker refuses to sign anything more: either the key leaked or someone used it by hand, and in both cases continuing would produce transactions that can never be mined.

## Store the signed transaction before sending it

The worker signs, stores the raw transaction and its hash in the same transaction that assigns the nonce, and only then sends it. Every failure between those steps resolves the same way: the next tick sends the stored bytes. Re-sending identical bytes is harmless; the node answers "already known" or "nonce too low", which the worker treats as success. A withdrawal sent but never recorded as sent, or sent twice, cannot pay twice, because it is the same transaction.

The same mechanism handles a node that drops a transaction from its mempool: a sent withdrawal with no receipt after `WITHDRAWAL_REBROADCAST_MS` is sent again.

What it does not handle yet is a transaction stuck because its fee is too low. Fixing that means a replacement transaction with the same nonce and a higher fee, which has a different hash; the worker would then have to track every hash it signed for that nonce and settle on whichever one is mined. That needs an "attempts" table per withdrawal and is the next thing I would add.

## Hot wallet balance checks are conservative

Before signing, the worker checks that the hot wallet can pay the amount plus the maximum gas, after subtracting everything already signed or sent but not settled. A transaction that is mined but not yet confirmed is subtracted twice (once by the chain, once by the worker), which can delay a withdrawal by a few blocks but can never sign more than the wallet holds. An under-funded withdrawal is not failed: it stays pending, the worker logs it, and it goes out once the wallet is topped up.

## Gas is the operator's cost, booked in the native coin

The user receives exactly the amount they requested; the operator pays gas. Every mined withdrawal books its real fee (`gasUsed x effectiveGasPrice`) as a separate ledger transaction moving value from `custody` to the `network_fees` expense account, in the native coin, also when the withdrawal was a token transfer. A reverted transaction still paid gas, so it is booked too, while the user's hold is released. The integration test checks that the booked fee equals what the hot wallet's on-chain balance actually lost.

## Confirmations for withdrawals come from the node

Deposits count confirmations from the indexer's verified chain; withdrawals use the node's head and the transaction receipt. If a reorg removes a withdrawal's block before it is confirmed, the receipt disappears and the worker simply keeps waiting; the transaction is valid on the new branch too and is normally mined again. If it is not (another transaction took the nonce), the withdrawal stays `broadcast` and the stale-rebroadcast path keeps retrying, which an alert on old `broadcast` withdrawals would catch.

## Not built: sweeping and cold storage

Deposits stay on the users' deposit addresses, and withdrawals are paid from a separately funded hot wallet. A complete custodian also sweeps deposits into the hot wallet (for tokens that first requires sending gas to each deposit address, or using deposit contracts) and keeps most funds in cold storage, refilling the hot wallet in batches. The ledger already supports this: sweeps and refills move funds between the wallet's own addresses and do not change any user balance, only how `custody` is split.

## Events: a transactional outbox, not "write, then publish"

Writing to the database and then publishing to Kafka is two systems without a shared transaction: a crash between the two loses the event, and publishing first can announce a change that then rolls back. The outbox avoids both. The event is a row written in the same transaction as the change (a deposit credited, a withdrawal confirmed), and a separate relay publishes rows to Kafka and marks them. The database commit is the single point where both the change and its event become real.

The relay polls every few hundred milliseconds. Change data capture (Debezium reading the write-ahead log) would cut the latency and the polling load, at the cost of running Kafka Connect; at this volume polling is simpler to run and to reason about.

Events are published in outbox id order by a single relay (leader election as for the indexer). Ids are assigned at insert, not at commit, so two transactions committing in the opposite order can publish their events in the opposite order. That only matters for events of the same user written by concurrent transactions; each event carries the full current state of its deposit or withdrawal, so consumers apply the latest state they have seen rather than rely on exact order.

## Delivery is at least once; consumers deduplicate

There is no exactly-once delivery across a database, Kafka and an HTTP endpoint. Each hop can repeat: the relay can publish a batch again if it dies after Kafka's acknowledgement but before marking the rows, and the webhook consumer can deliver again if it dies after the HTTP call but before committing the offset. Every event has a stable id (it is also the `webhook-id`), so receivers keep a record of ids they have processed. The idempotent producer removes the duplicates its own retries would cause, but not the ones above.

## Kafka client: @platformatic/kafka

KafkaJS, the usual choice in Node.js, has not had a release since early 2023. Confluent's client wraps librdkafka, a native library, which makes the Alpine image and the build more fragile. `@platformatic/kafka` is pure TypeScript, maintained, supports idempotent producers and consumer groups, and is fast. The code touches it in one service (`KafkaService`), so swapping clients is a local change.

## Webhook retries go through retry topics, not sleeps

Kafka keeps a partition strictly ordered. A consumer that retried a failing delivery in place (sleep, try again) would hold every later event on that partition until the endpoint recovered, so one broken webhook would delay all deliveries. Instead a failed event is forwarded to a retry topic and the original offset is committed. Each retry topic has one delay (`retry.0` waits 5 s, `retry.1` 30 s, ...), so within a topic messages fall due in the order they arrive, and its consumer can simply wait for the head message's `not-before` time. After the last retry the event goes to a dead-letter topic with its attempt count and last error.

The dead-letter topic is where a person looks: usually the operator's endpoint was down or rejecting requests. Re-driving parked events (reading the topic and re-publishing to the first retry topic) is a small tool I have not written yet; until then `rpk` can do it.

Webhook delivery needs no leader: Kafka's consumer group spreads partitions across however many webhook workers run, and moves them when one dies.

## Webhook signatures follow Standard Webhooks

The signature is HMAC-SHA256 over `id.timestamp.body` with headers `webhook-id`, `webhook-timestamp` and `webhook-signature`, as in the Standard Webhooks spec, so operators can verify with an existing library. Signing the timestamp lets the receiver refuse requests older than a few minutes, which stops replays of a captured request. The signature header may carry several signatures, which is how a secret is rotated without downtime. `scripts/webhook-receiver.mjs` is a working receiver in about 40 lines.

## Metrics: wallet state is read at scrape time

Counters of things that happen (requests, webhook deliveries, published events) live in the process that does them. The state of the wallet (indexer position, open withdrawals, outbox backlog, hot wallet balance) is read from the database and the node when Prometheus scrapes. Kept in memory, it would belong to whichever process is leader, go stale on a standby, and reset on restart; read from the source of truth, every process reports the same numbers and the alert rules simply take `max()`. The cost is a handful of indexed queries per scrape.

Each scrape builds these gauges in a fresh registry. A dependency that cannot be read then leaves its gauges out rather than reporting the last value or a zero; a zero indexed block would read as an indexer thousands of blocks behind. `wallet_dependency_up` says which source failed.

HTTP metrics are labelled by route pattern (`/v1/users/:externalId`), never by URL, or every user would become a time series. Amounts are exported in whole units as floats: precise enough to compare a balance with a threshold, and never used for accounting, which stays in the ledger in integers.

`/metrics` needs no API key, like the health checks. nginx does not route it; Prometheus reaches each process on the internal network. In production it would go on a separate port or behind a network policy.

## Alerts start from symptoms

The first alerts are on what a user or the operator would notice: deposits credited late (indexer lag), a withdrawal open for 15 minutes, queued withdrawals larger than the hot wallet balance, events not reaching Kafka, webhooks dead-lettered, API errors and latency. These fire whatever the cause. Alerts on causes are kept to those that need a person at once and that the symptoms would report too late or not at all: the indexer halted after a deep reorg (deposits stop, by design, until someone looks), a background job without a leader, a node that stopped producing blocks.

Each rule has a `for:` long enough to ride out a restart. The rules have unit tests (`promtool test rules`) that feed sample series and expect exact alerts, including that a small lag does not fire and that a balance gauge reported by two processes is not counted twice. Counters with labels are created at 0 on start, because Prometheus cannot see an increase from a missing series to 1, and the first dead-lettered webhook would not alert.

There is no Alertmanager in the local stack: routing alerts to a pager or chat is a property of the deployment, not of the service.

## Load balancing: nginx with passive health checks

API replicas are stateless, so any of them can serve any request. nginx resolves the `api` service name through Docker's DNS and re-resolves it every few seconds, so scaling needs no config change. Open-source nginx has no active health checks; it notices a bad replica when a request to it fails, and then retries on the other replica, but only if the retry is safe. nginx retries a POST only if it never reached a replica, while GET and PUT (a user upsert) may be retried after a 502 or 503. A POST that failed after reaching a replica surfaces to the operator, who can retry it: withdrawal requests require an `Idempotency-Key` for exactly this.

Restarting replicas under load showed two things. A replica that is shutting down answers some requests with 502, which nginx retries elsewhere. A replica that has stopped leaves an address that nothing answers on, so nginx waited out its 2-second connect timeout before trying the other replica. Inside one network a connection takes well under a millisecond, so the connect timeout is now 500 ms; the slowest request during a restart went from 2 s to 0.5 s, with no failed requests either way. On Kubernetes, readiness probes and a short pre-stop delay take the replica out of rotation before it stops, which removes both effects.

## Rate limiting at the edge

The limit is in nginx, in front of the replicas, so all of them share one budget; a limit inside each replica would multiply with the number of replicas unless they shared a store such as Redis. It is per client address and applies before authentication, so requests with made-up API keys cannot dodge it. The API has one operator as its client; the limit protects the service from a runaway loop on the operator's side more than from strangers. Behind a cloud load balancer the client address comes from `X-Forwarded-For` through nginx's real-IP module.

## Request ids are assigned by Fastify

With nestjs-pino on Fastify, the id on log lines is Fastify's own request id; a `genReqId` given to pino-http is ignored. The first version set it there, so an incoming `X-Request-Id` was silently replaced by `req-1`, `req-2` and so on. It showed up only when nginx started sending ids. Fastify now takes the incoming id when it is a short token (letters, digits, `.`, `:`, `-`, `_`, so nothing can inject a line break into logs) and otherwise makes a UUID, and the API returns it in the response.

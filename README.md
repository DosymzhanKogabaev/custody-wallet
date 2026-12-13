# custody-wallet

A custodial wallet backend for EVM chains, built the way a casino, exchange or payment app would need one: every user gets a deposit address, on-chain deposits are credited only after enough confirmations and survive chain reorganisations, balances live in a double-entry ledger that cannot be overdrawn, and the operator is notified of every change through Kafka and signed webhooks.

**Stack:** Node.js 22, TypeScript, NestJS 12 on Fastify, PostgreSQL 17 with Drizzle ORM, viem, Kafka (Redpanda locally), nginx, Prometheus, Docker Compose, Vitest.

```
                     operator backend
                            | API key
                            v
          nginx: rate limit, request id, failover
                 |                       |
               api-1                   api-2           stateless, no keys
                 |                       |
                 v                       v
     PostgreSQL: ledger, deposits, withdrawals, outbox
                            ^
                            |
   worker: deposit indexer, withdrawal sender, outbox relay   (one leader each)
           webhook delivery                                  (Kafka consumer group)
        |                      |                              |
        v                      v                              v
     EVM node          Kafka: events, retry topics,     operator webhook endpoint
                       dead-letter topic

   Prometheus scrapes every API replica and the worker
```

## Status

| Phase | Scope                                                                             | State |
| ----- | --------------------------------------------------------------------------------- | ----- |
| 1     | Ledger, users, HD deposit addresses, operator API, Docker, CI                     | done  |
| 2     | Deposit indexer: block scanning, confirmations, reorg handling                    | done  |
| 3     | Withdrawals: holds, limits, signing, nonce management, confirmation tracking      | done  |
| 4     | Transactional outbox, Kafka, signed webhooks with retries and a dead-letter topic | done  |
| 5     | Two API replicas behind nginx, metrics, alerting                                  | done  |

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

## Deposits

A worker follows the chain block by block and keeps a verified copy of its recent part: a block is stored only if its parent hash matches the stored block below it. In each block it looks for native coin transfers and ERC-20 `Transfer` logs of the configured tokens into deposit addresses.

```
detected ──(N confirmations)──> pending ──> credited      (posted to the ledger in the same transaction)
              │                    │
              │                    └──(its block replaced by a reorg)──> orphaned
              └──(below the asset's minimum)──> below_minimum
```

- **Confirmations** are counted from the indexer's own verified tip, not from the node's head, so a deposit is never credited on the strength of blocks nobody has checked.
- **Reorgs.** When a new block's parent hash does not match, or the stored tip disappears (the new chain can be shorter), the indexer walks back to the common ancestor and drops everything above it in one transaction. Pending deposits in the dropped blocks become `orphaned`; if the same transaction is mined again, it is a new deposit that waits for its own confirmations, so it is credited exactly once.
- **Deeper reorgs.** A credited deposit is never reversed automatically. If a reorg would remove one, the indexer halts and records why; deposits stop being processed until an operator reconciles and clears the halt.
- **One indexer at a time.** Any number of worker replicas can run; a PostgreSQL advisory lock picks the one that indexes, and a standby takes over within seconds when it dies.

The test suite stages these situations on a real local chain (Anvil): a deposit whose block is replaced, a replacement chain shorter than the indexed one, a transaction mined again in a different block, and a reorg deeper than the confirmation depth.

## Withdrawals

```
request ──> pending ──(signer)──> signed ──(node accepts)──> broadcast ──(N confirmations)──> confirmed
   │           │                                                  └──(reverted on chain)──> failed
   │           └──(cancel)──> cancelled
   └── rejected: limits, insufficient funds, own address
```

- **Request.** The operator sends an `Idempotency-Key` header; a retry returns the same withdrawal. The request is checked against a per-withdrawal and a daily limit per asset, and the amount moves from `available` to `held` in the same transaction that creates the withdrawal. Concurrent requests of one user are serialised, so together they cannot exceed the daily limit.
- **Signing** happens in the withdrawals worker, the only process with the hot wallet key; API replicas have none. Nonces are allocated one after another under a lock, and a unique `(sender, nonce)` constraint makes it impossible to sign two transactions with one nonce. If the hot wallet cannot cover a withdrawal plus gas, the withdrawal waits.
- **Sending.** The signed transaction is stored before it is first sent. After a crash, or when a node drops it, the very same bytes are sent again, so a retry can never pay twice.
- **Settling.** After N confirmations the held amount leaves the ledger, and the gas the hot wallet paid is booked as a network fee, also for token withdrawals and reverted transactions. A reverted withdrawal releases its hold back to the user.
- **Safety stop.** If the hot wallet's nonce on chain is ahead of what the service has signed, something else is using the key, and the worker stops signing.

## Events and webhooks

Every change the operator cares about produces an event: `deposit.detected`, `deposit.credited`, `deposit.orphaned`, `withdrawal.broadcast`, `withdrawal.confirmed`, `withdrawal.failed`, `withdrawal.cancelled`.

```
state change + outbox row        outbox relay           webhook dispatcher
(one DB transaction)      ──>    (one leader)    ──>    (consumer group)    ──>  operator endpoint
                                 Kafka: <prefix>.events     │ on failure
                                                            v
                                 <prefix>.webhooks.retry.0 -> .retry.1 -> ... -> <prefix>.webhooks.dlq
```

- **Transactional outbox.** The event row is written in the same database transaction as the change it describes, so a change cannot happen without its event, and an event cannot describe a change that was rolled back.
- **Kafka.** A relay publishes outbox rows in order with an idempotent producer, keyed by user, so one user's events stay in order on one partition. Anything else can consume the same topic: analytics, notifications, a risk engine.
- **Webhooks.** A consumer group delivers each event to the operator's URL, signed with HMAC-SHA256 as in the [Standard Webhooks](https://www.standardwebhooks.com/) spec (`webhook-id`, `webhook-timestamp`, `webhook-signature`). A failed delivery does not block the partition: the event moves to a retry topic with a delay, then to the next one, and after the last to a dead-letter topic.
- **At least once.** An event can arrive twice (after a crash or a retry), so receivers deduplicate by `webhook-id`. Each event carries the full current state of its deposit or withdrawal.

[`scripts/webhook-receiver.mjs`](scripts/webhook-receiver.mjs) is a dependency-free example of the receiving side: signature check, timestamp tolerance and deduplication. The local stack runs it as the "operator".

## Operations

- **Two API replicas behind nginx.** API processes hold no state and no keys, so they scale out. nginx finds the replicas through Docker's DNS and re-resolves it, so replicas can come and go. Open-source nginx checks health passively: a replica that refuses connections or answers 502/503 is skipped for a few seconds, and the request goes to the other one if that is safe (GET, PUT, or any request that never reached a replica). Withdrawal requests carry an `Idempotency-Key`, so the operator can always retry them.
- **Rate limit** in nginx, per client address and shared by all replicas: 100 requests/s with bursts of 200, then a 429 in the API's own error format.
- **Request ids.** nginx passes the caller's `X-Request-Id` on, or makes one. The API logs it on every line and returns it, so one id finds a request in both logs.
- **Metrics.** Each process serves `/metrics`, which nginx does not route. Next to HTTP and Node.js runtime metrics it reports the state of the wallet, read from the database and the node at each scrape:

| Metric                                                                          | Shows                                                |
| ------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `wallet_chain_head_block`, `wallet_indexer_block`, `wallet_indexer_halted`      | how far behind the indexer is; whether it stopped    |
| `wallet_withdrawals_open{status}`, `wallet_withdrawals_oldest_open_age_seconds` | withdrawals in flight, and how old the oldest one is |
| `wallet_withdrawals_queued_amount{asset}`, `wallet_hot_wallet_balance{asset}`   | what the hot wallet must pay next, and what it holds |
| `wallet_outbox_unpublished`, `wallet_outbox_oldest_unpublished_age_seconds`     | events not yet in Kafka                              |
| `wallet_webhook_deliveries_total{result}`                                       | webhooks delivered, retried, dead-lettered           |
| `wallet_leader{role}`                                                           | which process runs each background job               |
| `wallet_dependency_up{dependency}`                                              | whether the database and the node could be read      |

- **Alerts** ([`ops/prometheus/alerts.yml`](ops/prometheus/alerts.yml)) start from what users notice: deposits credited late, withdrawals stuck, queued withdrawals the hot wallet cannot cover, events not reaching Kafka, webhooks dead-lettered, API errors and latency. A few causes page at once: the indexer halted after a deep reorg, a job with no leader, a node that stopped producing blocks. `promtool` unit tests check each alert against sample series in CI.

Checked on the local stack: under about 60 requests/s through nginx (reads, user upserts and withdrawal requests), stopping and restarting each API replica in turn failed none of 2,750 requests; nginx moved 7 of them to the other replica, and the slowest took half a second. Stopping the worker fired `WorkerDown` after a minute.

## Running it

Requires Docker.

```bash
docker compose up --build
```

This starts PostgreSQL and a local chain (Anvil, a block every 2 seconds, with a test token TUSD and a funded hot wallet), runs the migrations as a one-off job, then starts Redpanda (Kafka), two API replicas behind nginx on port 3000, a worker that runs the deposit indexer, the withdrawal sender, the outbox relay and webhook delivery, a webhook receiver that plays the operator, and Prometheus on port 9090. Deposits are credited after 6 confirmations. OpenAPI docs are at <http://localhost:3000/docs>.

```bash
KEY=dev-api-key-change-me-0123456789abcdef

# Create a user (safe to retry: the second call returns the same user and address)
curl -X PUT -H "Authorization: Bearer $KEY" localhost:3000/v1/users/player-1

# Balances per asset, as strings in base units
curl -H "Authorization: Bearer $KEY" localhost:3000/v1/users/player-1

# Ledger history, newest first, with cursor pagination
curl -H "Authorization: Bearer $KEY" "localhost:3000/v1/users/player-1/entries?limit=20"
```

To make a deposit, send funds to the user's `depositAddress` from a prefunded Anvil account:

```bash
ADDRESS=0x...   # depositAddress from the PUT above
PAYER=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d   # Anvil's public dev key #1
RPC="--rpc-url http://127.0.0.1:8545 --private-key $PAYER"

docker compose exec anvil cast send $RPC $ADDRESS --value 0.25ether
docker compose exec anvil cast send $RPC 0x5FbDB2315678afecb367f032d93F642f64180aa3 "mint(address,uint256)" $ADDRESS 25000000

# Watch the confirmations grow until both are credited (about 12 seconds)
curl -H "Authorization: Bearer $KEY" localhost:3000/v1/users/player-1/deposits
```

Then withdraw part of it:

```bash
curl -X POST -H "Authorization: Bearer $KEY" -H "Idempotency-Key: payout-1" -H "Content-Type: application/json" \
  -d '{"asset":"ETH","amount":"100000000000000000","to":"0x000000000000000000000000000000000000bEEF"}' \
  localhost:3000/v1/users/player-1/withdrawals

# pending -> signed -> broadcast -> confirmed, with the nonce, tx hash and fee
curl -H "Authorization: Bearer $KEY" localhost:3000/v1/withdrawals/<id>
```

Every step arrives at the operator as a signed webhook:

```bash
docker compose logs -f webhook-receiver
# deposit.detected user=player-1 250000000000000000 ETH status=pending tx=0x...
# deposit.credited user=player-1 250000000000000000 ETH status=credited tx=0x...
# withdrawal.broadcast user=player-1 100000000000000000 ETH status=broadcast tx=0x...
# withdrawal.confirmed user=player-1 100000000000000000 ETH status=confirmed tx=0x...
```

Prometheus shows its scrape targets (both replicas and the worker) at <http://localhost:9090/targets> and the alerts at <http://localhost:9090/alerts>. To see one fire, stop the worker for a minute: `docker compose stop worker`.

## Tests

```bash
npm ci
npm test                                          # unit tests
docker compose -f docker-compose.test.yml up -d   # PostgreSQL, Anvil and Redpanda for integration tests
npm run test:int                                  # integration tests against a real database, chain and broker
npm run test:ops                                  # alert rule unit tests (promtool) and nginx config check
```

The integration tests run against PostgreSQL, Anvil and Redpanda, not mocks. Among other things they check that 25 concurrent withdrawals racing for one balance never overdraw it, that transfers locking the same accounts in opposite directions never deadlock, that the database refuses an unbalanced or edited ledger even when the service is bypassed, and that concurrent creation of one user yields one user and one address.

## Layout

```
src/
  assets/       configured assets, registered in the database on start
  chain/        JSON-RPC client
  common/       errors, API key guard, error filter
  config/       environment schema (zod), validated at start
  db/           Drizzle schema, migrations runner
  deposits/     block scanner, indexer with reorg handling, deposits API
  kafka/        producer, consumers and topic setup
  ledger/       double-entry posting, balances, history
  metrics/      Prometheus metrics: HTTP, jobs, and wallet state read at scrape time
  outbox/       events written with each change, relay to Kafka
  users/        operator API for users
  wallet/       HD deposit address derivation from an xpub, hot wallet signer
  webhooks/     signed delivery with retry topics and a dead-letter topic
  withdrawals/  requests and limits, signing with nonce management, confirmation tracking
  workers/      leader election for background jobs
contracts/      TestUSD, a minimal ERC-20 for local use, and its compiled runtime code (npm run contracts:build)
drizzle/        SQL migrations, including the ledger invariants
ops/            nginx config, Prometheus config, alert rules and their tests
scripts/        webhook receiver example, xpub derivation, contract build
test/           integration tests
```

## Not built

Things a production deployment would need that this project leaves out, on purpose or for now:

- **Sweeping.** Deposits stay on their deposit addresses; nothing moves them to the hot wallet or to cold storage, and the hot wallet is topped up by hand.
- **Key management.** The hot wallet key comes from an environment variable. The signer interface is narrow so a KMS or HSM signer can replace it.
- **Dead-letter redrive.** Parked webhooks are re-sent with `rpk`, not with a tool of the service.
- **More chains.** One EVM chain per deployment.

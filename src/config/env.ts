import { getAddress, isAddress } from 'viem';
import { z } from 'zod';

const SYMBOL = /^[A-Z0-9]{2,10}$/;

export interface TokenConfig {
  symbol: string;
  contractAddress: `0x${string}`;
  decimals: number;
  minDeposit: bigint;
}

const baseUnits = z
  .string()
  .regex(/^\d+$/, 'must be a non-negative integer in base units')
  .transform((value) => BigInt(value));

/**
 * TOKENS is a comma-separated list of `SYMBOL:0xContract:decimals[:minDeposit]`,
 * for example `TUSD:0x5FbDB2315678afecb367f032d93F642f64180aa3:6:1000000`.
 * minDeposit is in base units; smaller deposits are recorded but never credited.
 */
const tokens = z
  .string()
  .default('')
  .transform((raw, ctx): TokenConfig[] => {
    const specs = raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const result: TokenConfig[] = [];
    for (const spec of specs) {
      const [symbol, address, decimals, minDeposit = '0'] = spec.split(':');
      if (!symbol || !SYMBOL.test(symbol) || !address || !isAddress(address) || !decimals) {
        ctx.addIssue({ code: 'custom', message: `bad token spec "${spec}"` });
        continue;
      }
      const parsedDecimals = Number(decimals);
      if (!Number.isInteger(parsedDecimals) || parsedDecimals < 0 || parsedDecimals > 36 || !/^\d+$/.test(minDeposit)) {
        ctx.addIssue({ code: 'custom', message: `bad decimals or minDeposit in "${spec}"` });
        continue;
      }
      result.push({
        symbol,
        contractAddress: getAddress(address),
        decimals: parsedDecimals,
        minDeposit: BigInt(minDeposit),
      });
    }
    return result;
  });

/** Background jobs this process runs. API replicas run none; one worker deployment runs them. */
export const WORKER_NAMES = ['indexer', 'withdrawals', 'outbox', 'webhooks'] as const;
export type WorkerName = (typeof WORKER_NAMES)[number];

const workers = z
  .string()
  .default('')
  .transform((raw) =>
    raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.enum(WORKER_NAMES)));

const commaList = z
  .string()
  .default('')
  .transform((raw) =>
    raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );

export interface WithdrawalLimit {
  maxPerTransaction: bigint;
  maxPerDay: bigint;
}

/**
 * WITHDRAWAL_LIMITS is a comma-separated list of `SYMBOL:maxPerTransaction:maxPerDay` in base units.
 * An asset without an entry cannot be withdrawn: limits are opt-in per asset, never unlimited by omission.
 */
const withdrawalLimits = z
  .string()
  .default('')
  .transform((raw, ctx) => {
    const limits = new Map<string, WithdrawalLimit>();
    for (const spec of raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)) {
      const [symbol, perTransaction, perDay] = spec.split(':');
      if (!symbol || !SYMBOL.test(symbol) || !perTransaction || !perDay || !/^\d+$/.test(perTransaction + perDay)) {
        ctx.addIssue({ code: 'custom', message: `bad withdrawal limit "${spec}"` });
        continue;
      }
      const limit = { maxPerTransaction: BigInt(perTransaction), maxPerDay: BigInt(perDay) };
      if (limit.maxPerTransaction === 0n || limit.maxPerTransaction > limit.maxPerDay) {
        ctx.addIssue({ code: 'custom', message: `"${spec}": need 0 < maxPerTransaction <= maxPerDay` });
        continue;
      }
      limits.set(symbol, limit);
    }
    return limits;
  });

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    /** Serve OpenAPI docs at /docs. Defaults to on everywhere except production. */
    API_DOCS: z.enum(['true', 'false']).optional(),

    DATABASE_URL: z.string().startsWith('postgres'),
    DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

    /** The operator's API key. Compared in constant time; never logged. */
    API_KEY: z.string().min(32),

    CHAIN_ID: z.coerce.number().int().positive(),
    NATIVE_SYMBOL: z.string().regex(SYMBOL).default('ETH'),
    NATIVE_MIN_DEPOSIT: baseUnits.default(0n),
    TOKENS: tokens,

    /**
     * Account-level extended public key (m/44'/60'/0'). Deposit addresses are
     * derived from it as 0/i, so the API never holds a private key.
     */
    DEPOSIT_XPUB: z.string().startsWith('xpub'),

    /** JSON-RPC endpoint of a node for CHAIN_ID. */
    RPC_URL: z.url({ protocol: /^https?$/ }),
    /** A deposit is credited once its block has this many confirmations (the block itself counts as one). */
    CONFIRMATIONS: z.coerce.number().int().min(1).max(10_000).default(12),
    /**
     * How far back the indexer looks for a common ancestor. A reorg deeper than
     * this, or one that removes an already credited deposit, halts the indexer.
     */
    MAX_REORG_DEPTH: z.coerce.number().int().min(1).max(10_000).default(128),
    /** First block to index on an empty database. Defaults to the chain head at first start. */
    INDEXER_START_BLOCK: z.coerce.number().int().min(0).optional(),
    INDEXER_POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(2000),
    WORKERS: workers,

    WITHDRAWAL_LIMITS: withdrawalLimits,
    /**
     * Key of the hot wallet that sends withdrawals. Only the process running the
     * `withdrawals` worker gets it; API replicas never do. In production it would
     * live in a KMS or HSM, and the worker would ask it to sign.
     */
    HOT_WALLET_PRIVATE_KEY: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, 'must be a 32-byte hex private key')
      .optional(),
    /** A broadcast withdrawal with no receipt after this long is sent to the node again. */
    WITHDRAWAL_REBROADCAST_MS: z.coerce.number().int().min(1000).default(60_000),

    /** Kafka bootstrap brokers, `host:port` comma-separated. Needed by the outbox and webhooks workers. */
    KAFKA_BROKERS: commaList.pipe(z.array(z.string().regex(/^[\w.-]+:\d+$/, 'must be host:port'))),
    /** Topics are `<prefix>.events`, `<prefix>.webhooks.retry.<n>` and `<prefix>.webhooks.dlq`. */
    KAFKA_TOPIC_PREFIX: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{0,100}$/)
      .default('wallet'),
    OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(10).default(500),

    /** The operator's endpoint for event notifications. */
    WEBHOOK_URL: z.url({ protocol: /^https?$/ }).optional(),
    /** `whsec_` followed by a base64 key, as in the Standard Webhooks spec. */
    WEBHOOK_SECRET: z
      .string()
      .regex(/^whsec_[A-Za-z0-9+/]{32,}={0,2}$/, 'must be whsec_ followed by at least 24 bytes in base64')
      .optional(),
    WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(100).default(5_000),
    /**
     * Wait before each redelivery of a failed webhook. With `5000,30000,300000` an
     * event is tried four times over about six minutes, then parked in the dead-letter topic.
     */
    WEBHOOK_RETRY_DELAYS_MS: z
      .string()
      .default('5000,30000,300000')
      .transform((raw) => raw.split(',').map((part) => part.trim()))
      .pipe(
        z
          .array(z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(10)))
          .min(1)
          .max(10),
      ),
  })
  .refine((env) => env.MAX_REORG_DEPTH >= env.CONFIRMATIONS, {
    message: 'MAX_REORG_DEPTH must be at least CONFIRMATIONS',
    path: ['MAX_REORG_DEPTH'],
  })
  .refine(
    (env) =>
      [...env.WITHDRAWAL_LIMITS.keys()].every(
        (symbol) => symbol === env.NATIVE_SYMBOL || env.TOKENS.some((token) => token.symbol === symbol),
      ),
    { message: 'WITHDRAWAL_LIMITS names an asset that is not configured', path: ['WITHDRAWAL_LIMITS'] },
  )
  .refine(
    (env) =>
      !env.WORKERS.some((worker) => worker === 'outbox' || worker === 'webhooks') || env.KAFKA_BROKERS.length > 0,
    { message: 'the outbox and webhooks workers need KAFKA_BROKERS', path: ['KAFKA_BROKERS'] },
  )
  .refine((env) => !env.WORKERS.includes('webhooks') || (env.WEBHOOK_URL && env.WEBHOOK_SECRET), {
    message: 'the webhooks worker needs WEBHOOK_URL and WEBHOOK_SECRET',
    path: ['WEBHOOK_URL'],
  })
  .refine((env) => !env.WORKERS.includes('withdrawals') || env.HOT_WALLET_PRIVATE_KEY, {
    message: 'the withdrawals worker needs HOT_WALLET_PRIVATE_KEY',
    path: ['HOT_WALLET_PRIVATE_KEY'],
  });

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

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
export const WORKER_NAMES = ['indexer'] as const;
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
  })
  .refine((env) => env.MAX_REORG_DEPTH >= env.CONFIRMATIONS, {
    message: 'MAX_REORG_DEPTH must be at least CONFIRMATIONS',
    path: ['MAX_REORG_DEPTH'],
  });

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

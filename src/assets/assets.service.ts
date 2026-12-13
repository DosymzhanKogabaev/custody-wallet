import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import type { Address } from 'viem';
import { NotFoundError } from '../common/errors.js';
import { AppConfig } from '../config/config.module.js';
import { Database, DB } from '../db/db.module.js';
import { assets } from '../db/schema.js';

export interface Asset {
  id: string;
  chainId: number;
  symbol: string;
  /** Null for the native coin. */
  contractAddress: Address | null;
  decimals: number;
  minDeposit: bigint;
}

/**
 * Assets come from configuration and are registered in the database on start.
 * Every replica runs this; the upsert makes that safe. Decimals of a registered
 * asset can never change: existing balances would silently change meaning.
 */
@Injectable()
export class AssetsService implements OnModuleInit {
  private readonly bySymbol = new Map<string, Asset>();
  private readonly byId = new Map<string, Asset>();

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly config: AppConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    const { env } = this.config;
    const wanted = [
      { symbol: env.NATIVE_SYMBOL, contractAddress: null, decimals: 18, minDeposit: env.NATIVE_MIN_DEPOSIT },
      ...env.TOKENS,
    ];
    for (const spec of wanted) {
      await this.db
        .insert(assets)
        .values({ chainId: env.CHAIN_ID, ...spec })
        .onConflictDoUpdate({
          target: [assets.chainId, assets.contractAddress],
          set: { minDeposit: spec.minDeposit },
        });
      const [row] = await this.db
        .select()
        .from(assets)
        .where(
          and(
            eq(assets.chainId, env.CHAIN_ID),
            spec.contractAddress ? eq(assets.contractAddress, spec.contractAddress) : isNull(assets.contractAddress),
          ),
        );
      if (!row) {
        throw new Error(`asset ${spec.symbol} was not registered`);
      }
      if (row.decimals !== spec.decimals || row.symbol !== spec.symbol) {
        throw new Error(
          `asset ${row.symbol} is registered with ${row.decimals} decimals; config says ${spec.symbol} with ${spec.decimals}. Refusing to start.`,
        );
      }
      const asset: Asset = { ...row, contractAddress: row.contractAddress as Address | null };
      this.bySymbol.set(asset.symbol, asset);
      this.byId.set(asset.id, asset);
    }
  }

  list(): Asset[] {
    return [...this.bySymbol.values()];
  }

  getBySymbol(symbol: string): Asset {
    const asset = this.bySymbol.get(symbol);
    if (!asset) {
      throw new NotFoundError(`Unknown asset ${symbol}`, { asset: symbol });
    }
    return asset;
  }

  getById(id: string): Asset {
    const asset = this.byId.get(id);
    if (!asset) {
      throw new Error(`asset ${id} is not configured`);
    }
    return asset;
  }

  native(): Asset {
    return this.getBySymbol(this.config.env.NATIVE_SYMBOL);
  }

  tokens(): Asset[] {
    return this.list().filter((asset) => asset.contractAddress !== null);
  }
}

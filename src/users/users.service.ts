import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { Address } from 'viem';
import { AssetsService } from '../assets/assets.service.js';
import { NotFoundError } from '../common/errors.js';
import { AppConfig } from '../config/config.module.js';
import { Database, DB, Transaction } from '../db/db.module.js';
import { depositAddresses, users } from '../db/schema.js';
import { EntryView, LedgerService } from '../ledger/ledger.service.js';
import { DepositAddressDeriver } from '../wallet/deposit-address-deriver.js';

export interface UserView {
  id: string;
  externalId: string;
  depositAddress: Address;
  createdAt: Date;
}

export interface BalanceView {
  asset: string;
  decimals: number;
  available: bigint;
  held: bigint;
  total: bigint;
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly config: AppConfig,
    private readonly deriver: DepositAddressDeriver,
    private readonly ledger: LedgerService,
    private readonly assets: AssetsService,
  ) {}

  /**
   * Creates the user on first call and returns the same user afterwards, so the
   * operator can safely retry. Two concurrent calls for one externalId resolve
   * to one user: the second INSERT waits on the unique index, then does nothing.
   */
  async upsert(externalId: string): Promise<{ user: UserView; created: boolean }> {
    return this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(users)
        .values({ externalId })
        .onConflictDoNothing({ target: users.externalId })
        .returning();
      const user = inserted ?? (await tx.select().from(users).where(eq(users.externalId, externalId)))[0];
      if (!user) {
        throw new Error(`user ${externalId} disappeared mid-transaction`);
      }
      const depositAddress = inserted
        ? await this.allocateDepositAddress(tx, user.id)
        : await this.depositAddressOf(tx, user.id);
      return { user: { ...user, depositAddress }, created: Boolean(inserted) };
    });
  }

  async get(externalId: string): Promise<UserView> {
    const [row] = await this.db
      .select({
        id: users.id,
        externalId: users.externalId,
        createdAt: users.createdAt,
        depositAddress: depositAddresses.address,
      })
      .from(users)
      .innerJoin(
        depositAddresses,
        and(eq(depositAddresses.userId, users.id), eq(depositAddresses.chainId, this.config.env.CHAIN_ID)),
      )
      .where(eq(users.externalId, externalId));
    if (!row) {
      throw new NotFoundError(`User ${externalId} not found`);
    }
    return { ...row, depositAddress: row.depositAddress as Address };
  }

  /** Every configured asset, with zeros for assets the user never touched. */
  async balances(userId: string): Promise<BalanceView[]> {
    const stored = new Map((await this.ledger.userBalances(userId)).map((balance) => [balance.assetId, balance]));
    return this.assets.list().map((asset) => {
      const balance = stored.get(asset.id);
      const available = balance?.available ?? 0n;
      const held = balance?.held ?? 0n;
      return { asset: asset.symbol, decimals: asset.decimals, available, held, total: available + held };
    });
  }

  async entries(userId: string, options: { asset?: string; before?: number; limit: number }): Promise<EntryView[]> {
    const assetId = options.asset ? this.assets.getBySymbol(options.asset).id : undefined;
    return this.ledger.userEntries(userId, { assetId, before: options.before, limit: options.limit });
  }

  private async allocateDepositAddress(tx: Transaction, userId: string): Promise<Address> {
    const result = await tx.execute<{ index: number }>(sql`SELECT nextval('deposit_address_index_seq')::int AS index`);
    const index = result.rows[0]?.index;
    if (index === undefined) {
      throw new Error('deposit address sequence returned nothing');
    }
    const address = this.deriver.addressAt(index);
    await tx
      .insert(depositAddresses)
      .values({ userId, chainId: this.config.env.CHAIN_ID, address, derivationIndex: index });
    return address;
  }

  private async depositAddressOf(tx: Transaction, userId: string): Promise<Address> {
    const [row] = await tx
      .select({ address: depositAddresses.address })
      .from(depositAddresses)
      .where(and(eq(depositAddresses.userId, userId), eq(depositAddresses.chainId, this.config.env.CHAIN_ID)));
    if (!row) {
      throw new Error(`user ${userId} has no deposit address on chain ${this.config.env.CHAIN_ID}`);
    }
    return row.address as Address;
  }
}

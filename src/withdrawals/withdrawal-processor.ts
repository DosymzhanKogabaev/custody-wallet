import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, max, sql } from 'drizzle-orm';
import {
  encodeFunctionData,
  erc20Abi,
  keccak256,
  TransactionReceiptNotFoundError,
  type Address,
  type Hash,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import { Asset, AssetsService } from '../assets/assets.service.js';
import { CHAIN_CLIENT, type ChainClient } from '../chain/chain.module.js';
import { errorMessage, sleep } from '../common/sleep.js';
import { AppConfig } from '../config/config.module.js';
import { Database, DB, Transaction } from '../db/db.module.js';
import { withdrawals } from '../db/schema.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { HOT_WALLET, HotWallet } from '../wallet/hot-wallet.js';
import { LockNamespace } from '../workers/leader-lock.js';
import { releaseHold, Withdrawal } from './withdrawals.service.js';

const NATIVE_TRANSFER_GAS = 21_000n;
/** At most this many withdrawals are signed per tick, to keep one tick short. */
const SIGN_BATCH = 20;

/** The hot wallet's nonce on chain is ahead of ours: something else sent from it. Signing stops. */
export class NonceConflictError extends Error {}

interface Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/**
 * Sends withdrawals from the hot wallet. Runs in one process at a time.
 *
 * Each tick:
 * 1. sends any transaction that is signed but not yet accepted by a node;
 * 2. checks receipts of sent transactions, settles the confirmed ones and
 *    re-sends those that have waited too long without a receipt;
 * 3. signs pending withdrawals the hot wallet can pay for, and sends them.
 *
 * A transaction is signed and stored before it is first sent. If the process
 * dies in between, the next tick sends the stored bytes: the same transaction,
 * with the same hash and nonce, so a retry can never pay twice.
 */
@Injectable()
export class WithdrawalProcessor {
  private readonly logger = new Logger(WithdrawalProcessor.name);

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(CHAIN_CLIENT) private readonly client: ChainClient,
    @Inject(HOT_WALLET) private readonly hotWallet: HotWallet | null,
    private readonly config: AppConfig,
    private readonly ledger: LedgerService,
    private readonly assets: AssetsService,
    private readonly outbox: OutboxService,
  ) {}

  private get chainId(): number {
    return this.config.env.CHAIN_ID;
  }

  private get wallet(): HotWallet {
    if (!this.hotWallet) throw new Error('HOT_WALLET_PRIVATE_KEY is not configured in this process');
    return this.hotWallet;
  }

  async run(signal: AbortSignal): Promise<void> {
    const nodeChainId = await this.client.getChainId();
    if (nodeChainId !== this.chainId) {
      throw new Error(`RPC node is on chain ${nodeChainId}, expected ${this.chainId}`);
    }
    this.logger.log(`Sending withdrawals from ${this.wallet.address}`);
    const interval = this.config.env.INDEXER_POLL_INTERVAL_MS;
    let failures = 0;
    while (!signal.aborted) {
      try {
        await this.tick();
        failures = 0;
        await sleep(interval, signal);
      } catch (error) {
        failures++;
        this.logger.error(`Tick failed (${failures} in a row): ${errorMessage(error)}`);
        await sleep(Math.min(interval * 2 ** failures, 60_000), signal);
      }
    }
  }

  async tick(): Promise<void> {
    await this.broadcastSigned();
    await this.trackBroadcast();
    await this.signPending();
    await this.broadcastSigned();
  }

  /** Assigns nonces and signs, without sending. Exposed for tests that simulate a crash before broadcasting. */
  async signPending(): Promise<number> {
    const pending = await this.db
      .select()
      .from(withdrawals)
      .where(and(eq(withdrawals.chainId, this.chainId), eq(withdrawals.status, 'pending')))
      .orderBy(asc(withdrawals.createdAt), asc(withdrawals.id))
      .limit(SIGN_BATCH);
    if (pending.length === 0) return 0;

    const fees = await this.client.estimateFeesPerGas();
    const funds = await this.spendable();
    let signed = 0;
    for (const withdrawal of pending) {
      const asset = this.assets.getById(withdrawal.assetId);
      const gas = await this.gasLimit(asset, withdrawal);
      const maxFee = gas * fees.maxFeePerGas;
      const native = this.assets.native().id;
      const needNative = maxFee + (asset.id === native ? withdrawal.amount : 0n);
      const enough =
        (funds.get(native) ?? 0n) >= needNative &&
        (asset.id === native || (funds.get(asset.id) ?? 0n) >= withdrawal.amount);
      if (!enough) {
        // Not an error for the withdrawal: it stays pending until the hot wallet is topped up.
        this.logger.warn(`Hot wallet cannot cover withdrawal ${withdrawal.id} (${asset.symbol}); leaving it pending`);
        continue;
      }
      if (await this.sign(withdrawal.id, asset, gas, fees, maxFee)) {
        funds.set(native, (funds.get(native) ?? 0n) - needNative);
        if (asset.id !== native) funds.set(asset.id, (funds.get(asset.id) ?? 0n) - withdrawal.amount);
        signed++;
      }
    }
    return signed;
  }

  /**
   * What the hot wallet can still spend per asset: its on-chain balance minus
   * everything signed or sent but not settled. Deliberately conservative: a
   * transaction already mined but not yet confirmed is subtracted twice, which
   * can delay a withdrawal but never overspend.
   */
  private async spendable(): Promise<Map<string, bigint>> {
    const address = this.wallet.address;
    const native = this.assets.native();
    const funds = new Map<string, bigint>([[native.id, await this.client.getBalance({ address })]]);
    for (const token of this.assets.tokens()) {
      funds.set(
        token.id,
        await this.client.readContract({
          address: token.contractAddress!,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [address],
        }),
      );
    }
    const inFlight = await this.db
      .select({ assetId: withdrawals.assetId, amount: withdrawals.amount, maxFee: withdrawals.maxFee })
      .from(withdrawals)
      .where(and(eq(withdrawals.chainId, this.chainId), inArray(withdrawals.status, ['signed', 'broadcast'])));
    for (const row of inFlight) {
      funds.set(row.assetId, (funds.get(row.assetId) ?? 0n) - row.amount);
      funds.set(native.id, (funds.get(native.id) ?? 0n) - (row.maxFee ?? 0n));
    }
    return funds;
  }

  private async gasLimit(asset: Asset, withdrawal: Withdrawal): Promise<bigint> {
    if (!asset.contractAddress) return NATIVE_TRANSFER_GAS;
    const estimate = await this.client
      .estimateGas({ account: this.wallet.address, ...this.call(asset, withdrawal) })
      .catch(() => 100_000n);
    return (estimate * 12n) / 10n;
  }

  private call(asset: Asset, withdrawal: Withdrawal): { to: Address; value: bigint; data?: Hex } {
    if (!asset.contractAddress) {
      return { to: withdrawal.toAddress as Address, value: withdrawal.amount };
    }
    return {
      to: asset.contractAddress,
      value: 0n,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'transfer',
        args: [withdrawal.toAddress as Address, withdrawal.amount],
      }),
    };
  }

  private async sign(id: string, asset: Asset, gas: bigint, fees: Fees, maxFee: bigint): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [withdrawal] = await tx
        .select()
        .from(withdrawals)
        .where(and(eq(withdrawals.id, id), eq(withdrawals.status, 'pending')))
        .for('update');
      if (!withdrawal) return false; // cancelled meanwhile

      const nonce = await this.nextNonce(tx);
      const raw = await this.wallet.sign({
        chainId: this.chainId,
        type: 'eip1559',
        nonce,
        gas,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        ...this.call(asset, withdrawal),
      });
      const now = new Date();
      await tx
        .update(withdrawals)
        .set({
          status: 'signed',
          fromAddress: this.wallet.address,
          nonce,
          txHash: keccak256(raw),
          rawTransaction: raw,
          maxFee,
          signedAt: now,
          updatedAt: now,
        })
        .where(eq(withdrawals.id, id));
      this.logger.log(`Signed withdrawal ${id} with nonce ${nonce}`);
      return true;
    });
  }

  /**
   * The next nonce is one past the highest this service has signed. The
   * transaction-scoped advisory lock makes allocation strictly sequential even
   * if two signers ever ran at once, and the unique (from, nonce) constraint is
   * the backstop.
   */
  private async nextNonce(tx: Transaction): Promise<number> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${LockNamespace.nonces}, ${this.chainId})`);
    const address = this.wallet.address;
    const [row] = await tx
      .select({ last: max(withdrawals.nonce) })
      .from(withdrawals)
      .where(and(eq(withdrawals.chainId, this.chainId), eq(withdrawals.fromAddress, address)));
    if (row?.last === null || row?.last === undefined) {
      // First withdrawal from this wallet: start where the chain is, counting its mempool.
      return this.client.getTransactionCount({ address, blockTag: 'pending' });
    }
    const next = row.last + 1;
    const mined = await this.client.getTransactionCount({ address, blockTag: 'latest' });
    if (mined > next) {
      throw new NonceConflictError(
        `hot wallet ${address} has nonce ${mined} on chain but this service has only used up to ${row.last}: ` +
          'something else is sending from it',
      );
    }
    return next;
  }

  /** Sends signed transactions in nonce order. A failure stops the batch: later nonces could not be mined anyway. */
  private async broadcastSigned(): Promise<void> {
    const signed = await this.db
      .select()
      .from(withdrawals)
      .where(and(eq(withdrawals.chainId, this.chainId), eq(withdrawals.status, 'signed')))
      .orderBy(asc(withdrawals.nonce));
    for (const withdrawal of signed) {
      if (!(await this.send(withdrawal))) return;
      await this.db.transaction(async (tx) => {
        const now = new Date();
        const [sent] = await tx
          .update(withdrawals)
          .set({ status: 'broadcast', lastBroadcastAt: now, updatedAt: now })
          .where(and(eq(withdrawals.id, withdrawal.id), eq(withdrawals.status, 'signed')))
          .returning();
        // Only the first time: a re-send after a crash finds the status already changed.
        if (sent && !withdrawal.lastBroadcastAt) await this.outbox.withdrawal(tx, 'withdrawal.broadcast', sent);
      });
    }
  }

  /** True if the node has the transaction, now or already. */
  private async send(withdrawal: Withdrawal): Promise<boolean> {
    try {
      await this.client.sendRawTransaction({ serializedTransaction: withdrawal.rawTransaction as Hex });
      return true;
    } catch (error) {
      // Re-sending a transaction the node already has, or that is already mined, is the expected retry case.
      if (/already known|already imported|known transaction|nonce too low/i.test(errorMessage(error))) {
        return true;
      }
      this.logger.warn(
        `Could not send withdrawal ${withdrawal.id} (nonce ${withdrawal.nonce}): ${errorMessage(error)}`,
      );
      return false;
    }
  }

  private async trackBroadcast(): Promise<void> {
    const sent = await this.db
      .select()
      .from(withdrawals)
      .where(and(eq(withdrawals.chainId, this.chainId), eq(withdrawals.status, 'broadcast')))
      .orderBy(asc(withdrawals.nonce));
    if (sent.length === 0) return;

    const head = await this.client.getBlockNumber();
    const staleBefore = new Date(Date.now() - this.config.env.WITHDRAWAL_REBROADCAST_MS);
    for (const withdrawal of sent) {
      const receipt = await this.receipt(withdrawal.txHash as Hash);
      if (!receipt) {
        // Dropped from the mempool, or the node restarted: send the same bytes again.
        if (withdrawal.lastBroadcastAt && withdrawal.lastBroadcastAt < staleBefore && (await this.send(withdrawal))) {
          await this.db
            .update(withdrawals)
            .set({ lastBroadcastAt: new Date(), updatedAt: new Date() })
            .where(eq(withdrawals.id, withdrawal.id));
        }
        continue;
      }
      if (head - receipt.blockNumber + 1n < BigInt(this.config.env.CONFIRMATIONS)) continue;
      await this.complete(withdrawal.id, receipt);
    }
  }

  private async receipt(hash: Hash): Promise<TransactionReceipt | undefined> {
    try {
      return await this.client.getTransactionReceipt({ hash });
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) return undefined;
      throw error;
    }
  }

  /**
   * Settles a confirmed withdrawal, or releases the hold of a reverted one.
   * Either way the gas was paid, from the hot wallet's native coin, and is
   * booked as a network fee.
   */
  private async complete(id: string, receipt: TransactionReceipt): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [withdrawal] = await tx
        .select()
        .from(withdrawals)
        .where(and(eq(withdrawals.id, id), eq(withdrawals.status, 'broadcast')))
        .for('update');
      if (!withdrawal) return;

      const fee = receipt.gasUsed * receipt.effectiveGasPrice;
      const succeeded = receipt.status === 'success';
      if (succeeded) {
        const { held } = await this.ledger.userAccounts(tx, withdrawal.userId, withdrawal.assetId);
        const custody = await this.ledger.systemAccount(tx, withdrawal.assetId, 'custody');
        await this.ledger.post(tx, {
          kind: 'withdrawal_settle',
          idempotencyKey: `withdrawal:${id}:settle`,
          metadata: { withdrawalId: id, txHash: withdrawal.txHash },
          lines: [
            { accountId: held, amount: -withdrawal.amount },
            { accountId: custody, amount: withdrawal.amount },
          ],
        });
      } else {
        await releaseHold(tx, this.ledger, withdrawal, 'reverted on chain');
      }
      if (fee > 0n) {
        const native = this.assets.native().id;
        await this.ledger.post(tx, {
          kind: 'network_fee',
          idempotencyKey: `withdrawal:${id}:fee`,
          metadata: { withdrawalId: id, txHash: withdrawal.txHash, gasUsed: receipt.gasUsed.toString() },
          lines: [
            { accountId: await this.ledger.systemAccount(tx, native, 'custody'), amount: fee },
            { accountId: await this.ledger.systemAccount(tx, native, 'network_fees'), amount: -fee },
          ],
        });
      }
      const now = new Date();
      const [completed] = await tx
        .update(withdrawals)
        .set({
          status: succeeded ? 'confirmed' : 'failed',
          fee,
          blockNumber: Number(receipt.blockNumber),
          failureReason: succeeded ? null : 'transaction reverted on chain',
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(withdrawals.id, id))
        .returning();
      await this.outbox.withdrawal(tx, succeeded ? 'withdrawal.confirmed' : 'withdrawal.failed', completed!);
      const level = succeeded ? 'log' : 'warn';
      this.logger[level](`Withdrawal ${id} ${succeeded ? 'confirmed' : 'reverted'} in block ${receipt.blockNumber}`);
    });
  }
}

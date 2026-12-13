import { Inject, Injectable } from '@nestjs/common';
import {
  BlockNotFoundError,
  getAddress,
  TransactionReceiptNotFoundError,
  parseAbiItem,
  type Address,
  type Hash,
} from 'viem';
import { AssetsService } from '../assets/assets.service.js';
import { CHAIN_CLIENT, type ChainClient } from '../chain/chain.module.js';

export const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

export interface ChainBlock {
  number: number;
  hash: Hash;
  parentHash: Hash;
  transactions: { hash: Hash; to: Address | null; value: bigint }[];
}

export interface ObservedTransfer {
  assetId: string;
  userId: string;
  to: Address;
  txHash: Hash;
  /** Null for a native coin transfer. */
  logIndex: number | null;
  amount: bigint;
}

/** Thrown when the node's answers stop describing one block, i.e. the chain moved under us. Retry the tick. */
export class ChainMovedError extends Error {}

/**
 * Finds transfers into deposit addresses in one block.
 *
 * - Native coin: top-level transactions with value to a deposit address whose
 *   receipt succeeded. Transfers made by contracts (internal transactions) are
 *   not seen; that would need trace APIs (see DECISIONS.md).
 * - Tokens: Transfer logs of the configured token contracts. Logs are fetched
 *   by block hash, not number, so they belong to exactly this block even if
 *   the chain reorganises while we read.
 */
@Injectable()
export class BlockScanner {
  constructor(
    @Inject(CHAIN_CLIENT) private readonly client: ChainClient,
    private readonly assets: AssetsService,
  ) {}

  async head(): Promise<number> {
    return Number(await this.client.getBlockNumber());
  }

  async chainId(): Promise<number> {
    return this.client.getChainId();
  }

  /** The block, or undefined if the node has no block at that height (the chain is shorter). */
  async fetchBlock(number: number): Promise<ChainBlock | undefined> {
    try {
      const block = await this.client.getBlock({ blockNumber: BigInt(number), includeTransactions: true });
      return {
        number: Number(block.number),
        hash: block.hash,
        parentHash: block.parentHash,
        transactions: block.transactions.map((tx) => ({ hash: tx.hash, to: tx.to ?? null, value: tx.value })),
      };
    } catch (error) {
      if (error instanceof BlockNotFoundError) return undefined;
      throw error;
    }
  }

  async blockHash(number: number): Promise<Hash | undefined> {
    try {
      return (await this.client.getBlock({ blockNumber: BigInt(number) })).hash;
    } catch (error) {
      if (error instanceof BlockNotFoundError) return undefined;
      throw error;
    }
  }

  /**
   * @param ownersAmong maps those of the given addresses that are deposit addresses to their user ids.
   */
  async scan(
    block: ChainBlock,
    ownersAmong: (addresses: Address[]) => Promise<Map<Address, string>>,
  ): Promise<ObservedTransfer[]> {
    const native = this.assets.native();
    const candidates: Omit<ObservedTransfer, 'userId'>[] = block.transactions
      .filter((tx) => tx.to !== null && tx.value > 0n)
      .map((tx) => ({ assetId: native.id, to: getAddress(tx.to!), txHash: tx.hash, logIndex: null, amount: tx.value }));

    const tokens = this.assets.tokens();
    if (tokens.length > 0) {
      const assetByContract = new Map(tokens.map((token) => [token.contractAddress!, token.id]));
      const logs = await this.client.getLogs({
        address: tokens.map((token) => token.contractAddress!),
        event: TRANSFER_EVENT,
        blockHash: block.hash,
        // ERC-721 Transfer has the same signature with an indexed third argument; strict decoding skips it.
        strict: true,
      });
      for (const log of logs) {
        if (log.blockHash !== block.hash) {
          throw new ChainMovedError(`log of block ${log.blockHash} returned for ${block.hash}`);
        }
        const assetId = assetByContract.get(getAddress(log.address));
        if (!assetId || log.args.value === 0n) continue;
        candidates.push({
          assetId,
          to: getAddress(log.args.to),
          txHash: log.transactionHash,
          logIndex: log.logIndex,
          amount: log.args.value,
        });
      }
    }
    if (candidates.length === 0) return [];

    const owners = await ownersAmong([...new Set(candidates.map((candidate) => candidate.to))]);
    const ours: ObservedTransfer[] = candidates.flatMap((candidate) => {
      const userId = owners.get(candidate.to);
      return userId ? [{ ...candidate, userId }] : [];
    });

    // A reverted transaction still sits in the block with its value set, but moved nothing.
    // Token transfers need no check: a reverted transaction emits no logs.
    for (const transfer of ours.filter((candidate) => candidate.logIndex === null)) {
      const receipt = await this.client.getTransactionReceipt({ hash: transfer.txHash }).catch((error: unknown) => {
        if (error instanceof TransactionReceiptNotFoundError) {
          throw new ChainMovedError(`transaction ${transfer.txHash} has no receipt any more`);
        }
        throw error;
      });
      if (receipt.blockHash !== block.hash) {
        throw new ChainMovedError(`transaction ${transfer.txHash} is no longer in block ${block.hash}`);
      }
      if (receipt.status !== 'success') {
        ours.splice(ours.indexOf(transfer), 1);
      }
    }
    return ours;
  }
}

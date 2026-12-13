import type { Address, Hex, TransactionSerializableEIP1559 } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

export const HOT_WALLET = Symbol('HOT_WALLET');

/**
 * The account withdrawals are sent from. Only processes running the
 * `withdrawals` worker have it; elsewhere the provider is null.
 * Signing is local; the interface is narrow so a KMS-backed signer could replace it.
 */
export class HotWallet {
  private readonly account: PrivateKeyAccount;

  constructor(privateKey: Hex) {
    this.account = privateKeyToAccount(privateKey);
  }

  get address(): Address {
    return this.account.address;
  }

  sign(transaction: TransactionSerializableEIP1559): Promise<Hex> {
    return this.account.signTransaction(transaction);
  }
}

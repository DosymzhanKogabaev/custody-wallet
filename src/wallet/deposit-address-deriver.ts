import { secp256k1 } from '@noble/curves/secp256k1';
import { type Address, toHex } from 'viem';
import { HDKey, publicKeyToAddress } from 'viem/accounts';

const MAX_NON_HARDENED_INDEX = 2 ** 31 - 1;

/**
 * Derives deposit addresses from an account-level xpub (m/44'/60'/0'), as the
 * standard path m/44'/60'/0'/0/i. Only public keys are involved: whoever reads
 * this process's memory or config can watch deposits but cannot move funds.
 */
export class DepositAddressDeriver {
  private readonly externalChain: HDKey;

  constructor(xpub: string) {
    const account = HDKey.fromExtendedKey(xpub);
    if (account.depth !== 3) {
      throw new Error(`DEPOSIT_XPUB must be an account-level key (m/44'/60'/0', depth 3), got depth ${account.depth}`);
    }
    if (account.privateKey) {
      throw new Error('DEPOSIT_XPUB must be a public key; never give the API a private key');
    }
    this.externalChain = account.deriveChild(0);
  }

  addressAt(index: number): Address {
    if (!Number.isInteger(index) || index < 0 || index > MAX_NON_HARDENED_INDEX) {
      throw new RangeError(`derivation index out of range: ${index}`);
    }
    const publicKey = this.externalChain.deriveChild(index).publicKey;
    if (!publicKey) {
      throw new Error(`no public key at index ${index}`);
    }
    // HD keys are compressed (33 bytes); an Ethereum address hashes the uncompressed point.
    const uncompressed = secp256k1.ProjectivePoint.fromHex(publicKey).toRawBytes(false);
    return publicKeyToAddress(toHex(uncompressed));
  }
}

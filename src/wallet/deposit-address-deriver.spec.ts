import { describe, expect, it } from 'vitest';
import { mnemonicToSeedSync } from '@scure/bip39';
import { HDKey, mnemonicToAccount } from 'viem/accounts';
import { DepositAddressDeriver } from './deposit-address-deriver.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const root = HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC));
const accountXpub = root.derive("m/44'/60'/0'").publicExtendedKey;

describe('DepositAddressDeriver', () => {
  it("derives the same addresses as the private-key path m/44'/60'/0'/0/i", () => {
    const deriver = new DepositAddressDeriver(accountXpub);
    for (const index of [0, 1, 2, 7, 1000]) {
      expect(deriver.addressAt(index)).toBe(mnemonicToAccount(MNEMONIC, { addressIndex: index }).address);
    }
  });

  it('refuses an extended private key', () => {
    const xprv = root.derive("m/44'/60'/0'").privateExtendedKey;
    expect(() => new DepositAddressDeriver(xprv)).toThrow(/public key/);
  });

  it('refuses an xpub from the wrong depth', () => {
    expect(() => new DepositAddressDeriver(root.derive("m/44'/60'").publicExtendedKey)).toThrow(/depth 3/);
  });

  it('refuses indexes outside the non-hardened range', () => {
    const deriver = new DepositAddressDeriver(accountXpub);
    expect(() => deriver.addressAt(-1)).toThrow(RangeError);
    expect(() => deriver.addressAt(2 ** 31)).toThrow(RangeError);
    expect(() => deriver.addressAt(1.5)).toThrow(RangeError);
  });
});

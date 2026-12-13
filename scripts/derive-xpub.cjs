#!/usr/bin/env node
// Prints the account-level xpub (m/44'/60'/0') for a BIP-39 mnemonic, for DEPOSIT_XPUB.
// Run it offline: the mnemonic controls every deposit address.
//   node scripts/derive-xpub.js "word1 word2 ... word12"
const { HDKey } = require('viem/accounts');
const { mnemonicToSeedSync, validateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english');

const mnemonic = process.argv[2];
if (!mnemonic || !validateMnemonic(mnemonic, wordlist)) {
  console.error('usage: node scripts/derive-xpub.js "<valid BIP-39 mnemonic>"');
  process.exit(1);
}
const account = HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic)).derive("m/44'/60'/0'");
console.log(account.publicExtendedKey);

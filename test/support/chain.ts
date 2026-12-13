import { readFileSync } from 'node:fs';
import {
  createPublicClient,
  encodeAbiParameters,
  keccak256,
  createTestClient,
  createWalletClient,
  defineChain,
  http,
  parseAbi,
  type Address,
  type Hash,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const TUSD_ADDRESS: Address = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
export const TUSD_ABI = parseAbi([
  'function mint(address to, uint256 value)',
  'function transfer(address to, uint256 value) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);
/** Storage slot of TestUSD's balanceOf mapping (after totalSupply at slot 0). */
const BALANCE_OF_SLOT = 1n;

// Anvil's well-known development account #1. It holds test ETH on every Anvil chain and nothing anywhere else.
const PAYER_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

const anvil = defineChain({
  id: 31337,
  name: 'Anvil',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [] } },
});

/** Drives the local Anvil chain from tests: transfers, mining, and snapshots to stage reorgs. */
export class TestChain {
  private readonly transport = http(process.env.RPC_URL);
  readonly public = createPublicClient({ chain: anvil, transport: this.transport, cacheTime: 0 });
  readonly control = createTestClient({ chain: anvil, mode: 'anvil', transport: this.transport });
  readonly payer = createWalletClient({
    chain: anvil,
    account: privateKeyToAccount(PAYER_KEY),
    transport: this.transport,
  });

  /** Puts the TestUSD runtime code at its fixed address; it has no constructor state to set up. */
  async installToken(): Promise<void> {
    const code = readFileSync(new URL('../../contracts/TestUSD.runtime.hex', import.meta.url), 'utf8').trim() as Hex;
    await this.control.setCode({ address: TUSD_ADDRESS, bytecode: code });
  }

  head(): Promise<bigint> {
    return this.public.getBlockNumber();
  }

  mine(blocks: number): Promise<void> {
    return this.control.mine({ blocks });
  }

  snapshot(): Promise<Hex> {
    return this.control.snapshot();
  }

  /** Back to the snapshot; the snapshot is used up. */
  revert(id: Hex): Promise<void> {
    return this.control.revert({ id });
  }

  /** Signs without sending, so a test can broadcast the same transaction again after a reorg. */
  async signEthTransfer(to: Address, value: bigint): Promise<Hex> {
    const request = await this.payer.prepareTransactionRequest({ to, value });
    return this.payer.signTransaction(request);
  }

  async broadcast(serializedTransaction: Hex): Promise<Hash> {
    const hash = await this.payer.sendRawTransaction({ serializedTransaction });
    await this.public.waitForTransactionReceipt({ hash, pollingInterval: 50 });
    return hash;
  }

  async sendEth(to: Address, value: bigint): Promise<Hash> {
    return this.broadcast(await this.signEthTransfer(to, value));
  }

  async mintToken(to: Address, value: bigint): Promise<Hash> {
    const hash = await this.payer.writeContract({
      address: TUSD_ADDRESS,
      abi: TUSD_ABI,
      functionName: 'mint',
      args: [to, value],
    });
    await this.public.waitForTransactionReceipt({ hash, pollingInterval: 50 });
    return hash;
  }

  async transferToken(to: Address, value: bigint): Promise<Hash> {
    const hash = await this.payer.writeContract({
      address: TUSD_ADDRESS,
      abi: TUSD_ABI,
      functionName: 'transfer',
      args: [to, value],
    });
    await this.public.waitForTransactionReceipt({ hash, pollingInterval: 50 });
    return hash;
  }

  ethBalance(address: Address): Promise<bigint> {
    return this.public.getBalance({ address });
  }

  tokenBalance(address: Address): Promise<bigint> {
    return this.public.readContract({
      address: TUSD_ADDRESS,
      abi: TUSD_ABI,
      functionName: 'balanceOf',
      args: [address],
    });
  }

  setEthBalance(address: Address, value: bigint): Promise<void> {
    return this.control.setBalance({ address, value });
  }

  /** Overwrites a TUSD balance directly in storage, e.g. to make a signed transfer revert when it is mined. */
  setTokenBalance(address: Address, value: bigint): Promise<void> {
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [address, BALANCE_OF_SLOT]));
    return this.control.setStorageAt({
      address: TUSD_ADDRESS,
      index: slot,
      value: encodeAbiParameters([{ type: 'uint256' }], [value]),
    });
  }

  nonceOf(address: Address): Promise<number> {
    return this.public.getTransactionCount({ address, blockTag: 'latest' });
  }
}

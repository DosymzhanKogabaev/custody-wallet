import { Global, Module } from '@nestjs/common';
import type { Hex } from 'viem';
import { AppConfig } from '../config/config.module.js';
import { DepositAddressDeriver } from './deposit-address-deriver.js';
import { HOT_WALLET, HotWallet } from './hot-wallet.js';

@Global()
@Module({
  providers: [
    {
      provide: DepositAddressDeriver,
      inject: [AppConfig],
      useFactory: ({ env }: AppConfig) => new DepositAddressDeriver(env.DEPOSIT_XPUB),
    },
    {
      provide: HOT_WALLET,
      inject: [AppConfig],
      useFactory: ({ env }: AppConfig): HotWallet | null =>
        env.HOT_WALLET_PRIVATE_KEY ? new HotWallet(env.HOT_WALLET_PRIVATE_KEY as Hex) : null,
    },
  ],
  exports: [DepositAddressDeriver, HOT_WALLET],
})
export class WalletModule {}

import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../config/config.module.js';
import { DepositAddressDeriver } from './deposit-address-deriver.js';

@Global()
@Module({
  providers: [
    {
      provide: DepositAddressDeriver,
      inject: [AppConfig],
      useFactory: ({ env }: AppConfig) => new DepositAddressDeriver(env.DEPOSIT_XPUB),
    },
  ],
  exports: [DepositAddressDeriver],
})
export class WalletModule {}

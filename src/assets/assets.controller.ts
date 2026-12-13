import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AssetsService } from './assets.service.js';

@ApiTags('assets')
@ApiBearerAuth()
@Controller('v1/assets')
export class AssetsController {
  constructor(private readonly assets: AssetsService) {}

  @Get()
  @ApiOperation({ summary: 'Assets this wallet accepts. Amounts everywhere are strings in base units.' })
  list() {
    return {
      data: this.assets.list().map((asset) => ({
        symbol: asset.symbol,
        chainId: asset.chainId,
        contractAddress: asset.contractAddress,
        decimals: asset.decimals,
        minDeposit: asset.minDeposit.toString(),
      })),
    };
  }
}

import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { AssetsService } from '../assets/assets.service.js';
import { AppConfig } from '../config/config.module.js';
import { ExternalIdPipe } from '../users/users.dto.js';
import { UsersService } from '../users/users.service.js';
import { DepositsService } from './deposits.service.js';

export class DepositsQuery {
  @ApiPropertyOptional({ default: 50, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit: number = 50;
}

@ApiTags('deposits')
@ApiBearerAuth()
@Controller('v1/users/:externalId/deposits')
export class DepositsController {
  constructor(
    private readonly users: UsersService,
    private readonly deposits: DepositsService,
    private readonly assets: AssetsService,
    private readonly config: AppConfig,
  ) {}

  @Get()
  @ApiOperation({ summary: "The user's on-chain deposits, newest first, with their confirmation progress." })
  async list(@Param('externalId', ExternalIdPipe) externalId: string, @Query() query: DepositsQuery) {
    const user = await this.users.get(externalId);
    const deposits = await this.deposits.forUser(user.id, query.limit);
    return {
      data: deposits.map((deposit) => ({
        id: deposit.id,
        asset: this.assets.getById(deposit.assetId).symbol,
        amount: deposit.amount.toString(),
        status: deposit.status,
        txHash: deposit.txHash,
        logIndex: deposit.logIndex,
        blockNumber: deposit.blockNumber,
        confirmations: deposit.confirmations,
        requiredConfirmations: this.config.env.CONFIRMATIONS,
        detectedAt: deposit.detectedAt.toISOString(),
        creditedAt: deposit.creditedAt?.toISOString() ?? null,
      })),
    };
  }
}

import { Controller, Get, Param, Put, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { AssetsService } from '../assets/assets.service.js';
import { EntriesQuery, ExternalIdPipe } from './users.dto.js';
import { BalanceView, UsersService, UserView } from './users.service.js';

@ApiTags('users')
@ApiBearerAuth()
@Controller('v1/users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly assets: AssetsService,
  ) {}

  @Put(':externalId')
  @ApiOperation({ summary: 'Create the user if needed and return it with its deposit address. Safe to retry.' })
  async upsert(
    @Param('externalId', ExternalIdPipe) externalId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { user, created } = await this.users.upsert(externalId);
    reply.status(created ? 201 : 200);
    return toUserResponse(user, await this.users.balances(user.id));
  }

  @Get(':externalId')
  @ApiOperation({ summary: 'The user, its deposit address and balances per asset.' })
  async get(@Param('externalId', ExternalIdPipe) externalId: string) {
    const user = await this.users.get(externalId);
    return toUserResponse(user, await this.users.balances(user.id));
  }

  @Get(':externalId/entries')
  @ApiOperation({ summary: "The user's ledger entries, newest first." })
  async entries(@Param('externalId', ExternalIdPipe) externalId: string, @Query() query: EntriesQuery) {
    const user = await this.users.get(externalId);
    const entries = await this.users.entries(user.id, query);
    return {
      data: entries.map((entry) => ({
        id: entry.id,
        transactionId: entry.transactionId,
        type: entry.transactionKind,
        asset: this.assets.getById(entry.assetId).symbol,
        bucket: entry.accountKind === 'user_available' ? 'available' : 'held',
        amount: entry.amount.toString(),
        balanceAfter: entry.balanceAfter.toString(),
        metadata: entry.metadata,
        createdAt: entry.createdAt.toISOString(),
      })),
      nextCursor: entries.length === query.limit ? entries.at(-1)?.id : null,
    };
  }
}

function toUserResponse(user: UserView, balances: BalanceView[]) {
  return {
    id: user.id,
    externalId: user.externalId,
    depositAddress: user.depositAddress,
    createdAt: user.createdAt.toISOString(),
    balances: balances.map((balance) => ({
      asset: balance.asset,
      decimals: balance.decimals,
      available: balance.available.toString(),
      held: balance.held.toString(),
      total: balance.total.toString(),
    })),
  };
}

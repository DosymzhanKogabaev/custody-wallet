import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { AssetsService } from '../assets/assets.service.js';
import { ExternalIdPipe } from '../users/users.dto.js';
import { UsersService } from '../users/users.service.js';
import { CreateWithdrawalBody, parseAddress, parseIdempotencyKey, WithdrawalsQuery } from './withdrawals.dto.js';
import { Withdrawal, WithdrawalsService } from './withdrawals.service.js';

@ApiTags('withdrawals')
@ApiBearerAuth()
@Controller('v1/users/:externalId/withdrawals')
export class UserWithdrawalsController {
  constructor(
    private readonly users: UsersService,
    private readonly withdrawals: WithdrawalsService,
    private readonly assets: AssetsService,
  ) {}

  @Post()
  @ApiOperation({
    summary: 'Request a withdrawal. The amount is held at once and sent on chain by the withdrawals worker.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Retrying with the same key returns the same withdrawal.',
  })
  async create(
    @Param('externalId', ExternalIdPipe) externalId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: CreateWithdrawalBody,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    const to = parseAddress(body.to);
    const asset = this.assets.getBySymbol(body.asset);
    const user = await this.users.get(externalId);
    const { withdrawal, created } = await this.withdrawals.request({
      userId: user.id,
      idempotencyKey: key,
      asset,
      amount: BigInt(body.amount),
      to,
    });
    reply.status(created ? 201 : 200);
    return toWithdrawalResponse(withdrawal, this.assets);
  }

  @Get()
  @ApiOperation({ summary: "The user's withdrawals, newest first." })
  async list(@Param('externalId', ExternalIdPipe) externalId: string, @Query() query: WithdrawalsQuery) {
    const user = await this.users.get(externalId);
    const rows = await this.withdrawals.forUser(user.id, query.limit);
    return { data: rows.map((row) => toWithdrawalResponse(row, this.assets)) };
  }
}

@ApiTags('withdrawals')
@ApiBearerAuth()
@Controller('v1/withdrawals')
export class WithdrawalsController {
  constructor(
    private readonly withdrawals: WithdrawalsService,
    private readonly assets: AssetsService,
  ) {}

  @Get(':id')
  @ApiOperation({ summary: 'One withdrawal with its on-chain progress.' })
  async get(@Param('id', ParseUUIDPipe) id: string) {
    return toWithdrawalResponse(await this.withdrawals.get(id), this.assets);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel a withdrawal that is not signed yet, releasing the held funds.' })
  async cancel(@Param('id', ParseUUIDPipe) id: string) {
    return toWithdrawalResponse(await this.withdrawals.cancel(id), this.assets);
  }
}

function toWithdrawalResponse(withdrawal: Withdrawal, assets: AssetsService) {
  return {
    id: withdrawal.id,
    asset: assets.getById(withdrawal.assetId).symbol,
    amount: withdrawal.amount.toString(),
    to: withdrawal.toAddress,
    status: withdrawal.status,
    txHash: withdrawal.txHash,
    nonce: withdrawal.nonce,
    fee: withdrawal.fee?.toString() ?? null,
    blockNumber: withdrawal.blockNumber,
    failureReason: withdrawal.failureReason,
    createdAt: withdrawal.createdAt.toISOString(),
    completedAt: withdrawal.completedAt?.toISOString() ?? null,
  };
}

import { BadRequestException } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { getAddress, isAddress, type Address } from 'viem';

export class CreateWithdrawalBody {
  @ApiProperty({ example: 'ETH' })
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset!: string;

  @ApiProperty({ description: 'Amount in base units (wei for ETH), as a string.', example: '100000000000000000' })
  @Matches(/^[1-9][0-9]{0,77}$/, { message: 'amount must be a positive integer in base units, as a string' })
  amount!: string;

  @ApiProperty({ description: 'Destination address. Mixed case must be a valid EIP-55 checksum.' })
  @Matches(/^0x[0-9a-fA-F]{40}$/, { message: 'to must be a 0x-prefixed 20-byte hex address' })
  to!: string;
}

export class WithdrawalsQuery {
  @ApiPropertyOptional({ default: 50, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit: number = 50;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export function parseIdempotencyKey(value: string | undefined): string {
  if (!value || !IDEMPOTENCY_KEY.test(value)) {
    throw new BadRequestException('Idempotency-Key header is required: 1-128 characters of letters, digits and ._:-');
  }
  return value;
}

/** Lowercase addresses carry no checksum; a mixed-case one must have a valid EIP-55 checksum. */
export function parseAddress(value: string): Address {
  if (!isAddress(value)) {
    throw new BadRequestException('to has an invalid EIP-55 checksum');
  }
  return getAddress(value);
}

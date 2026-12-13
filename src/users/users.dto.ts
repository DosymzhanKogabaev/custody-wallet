import { BadRequestException, PipeTransform } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Matches, Max, Min } from 'class-validator';

const EXTERNAL_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The operator's user id: 1-128 characters of letters, digits and `._:-`. */
export class ExternalIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!EXTERNAL_ID.test(value)) {
      throw new BadRequestException('externalId must be 1-128 characters of letters, digits and ._:-');
    }
    return value;
  }
}

export class EntriesQuery {
  @ApiPropertyOptional({ example: 'ETH' })
  @IsOptional()
  @Matches(/^[A-Z0-9]{2,10}$/)
  asset?: string;

  @ApiPropertyOptional({
    description: 'Return entries older than this entry id (the nextCursor of the previous page).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  before?: number;

  @ApiPropertyOptional({ default: 50, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit: number = 50;
}

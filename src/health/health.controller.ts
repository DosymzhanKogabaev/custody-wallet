import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Pool } from 'pg';
import { Public } from '../common/api-key.guard.js';
import { PG_POOL } from '../db/db.module.js';

@ApiTags('health')
@Public()
@Controller('health')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** The process is up. Used as the liveness probe: no dependencies checked. */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** The process can serve traffic: the database answers. */
  @Get('ready')
  async ready() {
    try {
      await this.pool.query('SELECT 1');
    } catch {
      throw new ServiceUnavailableException('database unavailable');
    }
    return { status: 'ok' };
  }
}

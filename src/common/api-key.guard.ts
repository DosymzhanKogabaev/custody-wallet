import { CanActivate, ExecutionContext, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AppConfig } from '../config/config.module.js';

const PUBLIC_ROUTE = 'publicRoute';
/** Marks a route that needs no API key (health checks). */
export const Public = () => SetMetadata(PUBLIC_ROUTE, true);

/**
 * The operator authenticates with `Authorization: Bearer <API_KEY>`. Both sides
 * are hashed first so the comparison is constant-time regardless of length.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  private readonly expected: Buffer;

  constructor(
    config: AppConfig,
    private readonly reflector: Reflector,
  ) {
    this.expected = sha256(config.env.API_KEY);
  }

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }
    const header = context.switchToHttp().getRequest<FastifyRequest>().headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
    if (!token || !timingSafeEqual(sha256(token), this.expected)) {
      throw new UnauthorizedException('Missing or invalid API key');
    }
    return true;
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

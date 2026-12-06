import { Controller, Delete, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiNoContentResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { RevokeSessionsResult, UserSessionList } from '@repo/core';
import type { FastifyRequest } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ALL_ROLES, Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { BEARER_AUTH } from '../openapi/openapi';
import { IDEMPOTENCY_HEADER } from '../platform/platform.headers';
import { RevokeSessionsResultDto, UserSessionListDto, UserSessionParamsDto } from './sessions.dto';
import { SessionsService } from './sessions.service';

/** The signed-in user's own login sessions (both apps). Ownership always from the JWT. */
@ApiTags('me')
@ApiBearerAuth(BEARER_AUTH)
@Controller('me/sessions')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(...ALL_ROLES)
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @ApiOperation({ summary: 'Own login sessions, most recently used first (`current` = this one)' })
  @ZodResponse({ status: 200, description: 'Sessions', type: UserSessionListDto })
  @Get()
  list(@CurrentUser() user: AuthUser): Promise<UserSessionList> {
    return this.sessions.list(user);
  }

  @ApiOperation({
    summary: 'Sign out of every other session',
    description:
      'Revokes every session of the caller except the one making the request (end that one with ' +
      '`POST /v1/auth/logout`). Access tokens already issued expire within 15 minutes.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'Sessions revoked', type: RevokeSessionsResultDto })
  @Post('revoke-all')
  @HttpCode(200)
  @Idempotent()
  revokeAll(
    @CurrentUser() user: AuthUser,
    @Req() request: FastifyRequest,
  ): Promise<RevokeSessionsResult> {
    return this.sessions.revokeOthers(user, request);
  }

  @ApiOperation({
    summary: 'Sign out of one own session',
    description: "Unknown, expired or another user's session → 404 `auth.error.session-not-found`.",
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiNoContentResponse({ description: 'Revoked' })
  @Delete(':id')
  @HttpCode(204)
  @Idempotent()
  revoke(
    @CurrentUser() user: AuthUser,
    @Param() params: UserSessionParamsDto,
    @Req() request: FastifyRequest,
  ): Promise<void> {
    return this.sessions.revoke(user, params.id, request);
  }
}

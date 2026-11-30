import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { PlatformUser, PlatformUserDetail, PlatformUserPage } from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import { AuditAction } from '../audit/audit-action';
import type { AuditEntry } from '../audit/audit.service';
import { PendingAudit } from '../audit/pending-audit.decorator';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { BEARER_AUTH } from '../openapi/openapi';
import {
  PlatformRoleGrantDto,
  PlatformUserBanDto,
  PlatformUserDetailDto,
  PlatformUserDto,
  PlatformUserListQueryDto,
  PlatformUserPageDto,
  PlatformUserParamsDto,
  PlatformUserRoleParamsDto,
} from './platform.dto';
import { IDEMPOTENCY_HEADER } from './platform.headers';
import { PlatformUsersService } from './platform-users.service';

@ApiTags('platform')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform/users')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
export class PlatformUsersController {
  constructor(private readonly users: PlatformUsersService) {}

  @ApiOperation({ summary: 'Users, newest first; `q` matches email or name' })
  @ZodResponse({ status: 200, description: 'One page', type: PlatformUserPageDto })
  @Get()
  @Roles('PLATFORM_STAFF', 'PLATFORM_ADMIN')
  list(@Query() query: PlatformUserListQueryDto): Promise<PlatformUserPage> {
    return this.users.list(query);
  }

  @ApiOperation({
    summary: 'Grant PLATFORM_STAFF / PLATFORM_ADMIN (admin only)',
    description:
      'The user sees the role from their next access-token refresh. Already held: no-op.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The user', type: PlatformUserDto })
  @Post(':id/roles')
  @HttpCode(200)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  @AuditAction('user.role.grant', { targetType: 'user', inTransaction: true })
  grant(
    @CurrentUser() user: AuthUser,
    @Param() params: PlatformUserParamsDto,
    @Body() body: PlatformRoleGrantDto,
    @PendingAudit() audit: AuditEntry,
  ): Promise<PlatformUser> {
    return this.users.grant(user.id, params.id, body.role, audit);
  }

  @ApiOperation({
    summary: 'Revoke PLATFORM_STAFF / PLATFORM_ADMIN (admin only)',
    description:
      'An admin cannot remove their own PLATFORM_ADMIN (403 `common.error.forbidden`); the last ' +
      'admin cannot be removed (409 `common.error.conflict`). Not held: no-op.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The user', type: PlatformUserDto })
  @Delete(':id/roles/:role')
  @HttpCode(200)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  @AuditAction('user.role.revoke', { targetType: 'user', targetParam: 'id', inTransaction: true })
  revoke(
    @CurrentUser() user: AuthUser,
    @Param() params: PlatformUserRoleParamsDto,
    @PendingAudit() audit: AuditEntry,
  ): Promise<PlatformUser> {
    return this.users.revoke(user.id, params.id, params.role, audit);
  }

  @ApiOperation({ summary: 'One user: status, ban details, terms acceptance, orders, shops' })
  @ZodResponse({ status: 200, description: 'The user', type: PlatformUserDetailDto })
  @Get(':id')
  @Roles('PLATFORM_STAFF', 'PLATFORM_ADMIN')
  detail(@Param() params: PlatformUserParamsDto): Promise<PlatformUserDetail> {
    return this.users.detail(params.id);
  }

  @ApiOperation({
    summary: 'Ban a user (admin only)',
    description:
      'Refuses their OAuth login, refresh and live access tokens (403 `auth.error.account-banned`). ' +
      'Not yourself (403 `self-ban`), not a PLATFORM_ADMIN (403 `target-is-admin`), not a deleted ' +
      'account (409 `account-deleted`). Already banned: no-op.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The user', type: PlatformUserDetailDto })
  @Post(':id/ban')
  @HttpCode(200)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  ban(
    @CurrentUser() user: AuthUser,
    @Param() params: PlatformUserParamsDto,
    @Body() body: PlatformUserBanDto,
  ): Promise<PlatformUserDetail> {
    return this.users.ban(user.id, params.id, body.reason);
  }

  @ApiOperation({
    summary: 'Lift a ban (admin only)',
    description: 'BANNED → ACTIVE; the user signs in again. Not banned: no-op.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The user', type: PlatformUserDetailDto })
  @Post(':id/unban')
  @HttpCode(200)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  unban(
    @CurrentUser() user: AuthUser,
    @Param() params: PlatformUserParamsDto,
  ): Promise<PlatformUserDetail> {
    return this.users.unban(user.id, params.id);
  }
}

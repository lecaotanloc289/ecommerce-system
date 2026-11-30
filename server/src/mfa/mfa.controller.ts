import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiNoContentResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type {
  MfaEnrollment,
  MfaEnrollmentResult,
  MfaRecoveryCodes,
  MfaResetResult,
  MfaStatus,
  TokenResponse,
} from '@repo/core';
import type { FastifyRequest } from 'fastify';
import { ZodResponse } from 'nestjs-zod';
import { TokenResponseDto } from '../auth/auth.dto';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { MfaExempt } from '../auth/decorators/mfa-exempt.decorator';
import { ALL_ROLES, Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuditAction } from '../audit/audit-action';
import type { AuditEntry } from '../audit/audit.service';
import { PendingAudit } from '../audit/pending-audit.decorator';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { RateLimit } from '../common/rate-limit';
import { BEARER_AUTH } from '../openapi/openapi';
import { IDEMPOTENCY_HEADER } from '../platform/platform.headers';
import {
  MfaChallengeDto,
  MfaEnrollmentDto,
  MfaEnrollmentResultDto,
  MfaRecoveryCodesDto,
  MfaResetDto,
  MfaResetResultDto,
  MfaStatusDto,
  MfaTotpBodyDto,
  MfaUserParamsDto,
} from './mfa.dto';
import { MfaService } from './mfa.service';

/**
 * The caller's own second factor (decision G9). `@Roles(...ALL_ROLES)` + `@MfaExempt()`: the
 * second-factor policy of RolesGuard never blocks the screens that let a session pass it (the
 * service still demands the caller's live admin session). Golden Rule #3 exemption: only `disable` is `@Idempotent()` — the others return
 * a secret (TOTP secret, recovery codes, an access token) that must not sit in the 24 h
 * idempotency cache, and a repeat has no extra effect (a new pending secret replaces the old one;
 * an already-used code is refused by the anti-replay check).
 */
@ApiTags('auth')
@ApiBearerAuth(BEARER_AUTH)
@Controller('auth/mfa')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(...ALL_ROLES)
@MfaExempt()
export class MfaController {
  constructor(private readonly mfa: MfaService) {}

  @ApiOperation({ summary: 'Own 2FA state and whether this session must still pass it' })
  @ZodResponse({ status: 200, description: 'Status', type: MfaStatusDto })
  @Get()
  status(@CurrentUser() user: AuthUser): Promise<MfaStatus> {
    return this.mfa.status(user);
  }

  @ApiOperation({
    summary: 'Start TOTP enrolment (vendor / platform users)',
    description:
      'Returns a new pending secret + `otpauth://` URI (shown once). Already enabled → 409 ' +
      '`auth.error.mfa-already-enabled`; no key configured → 503 `auth.error.mfa-unavailable`.',
  })
  @ZodResponse({ status: 201, description: 'Pending secret', type: MfaEnrollmentDto })
  @Post('enrollment')
  @RateLimit('strict')
  startEnrollment(@CurrentUser() user: AuthUser): Promise<MfaEnrollment> {
    return this.mfa.startEnrollment(user);
  }

  @ApiOperation({
    summary: 'Confirm enrolment with a TOTP code',
    description:
      'Turns the factor on, marks this admin session verified and returns its new access token ' +
      'plus the recovery codes (shown once). Wrong code → 422 `auth.error.mfa-code-invalid`.',
  })
  @ZodResponse({ status: 200, description: 'Enabled', type: MfaEnrollmentResultDto })
  @Post('enrollment/confirm')
  @HttpCode(200)
  @RateLimit('strict')
  confirmEnrollment(
    @CurrentUser() user: AuthUser,
    @Body() body: MfaTotpBodyDto,
    @Req() request: FastifyRequest,
  ): Promise<MfaEnrollmentResult> {
    return this.mfa.confirmEnrollment(user, body.code, request);
  }

  @ApiOperation({
    summary: 'Pass the second factor for this session (TOTP or recovery code)',
    description:
      'Returns an access token carrying `mfa: verified`; later refreshes of the session keep it. ' +
      'Five wrong codes lock the factor for 15 minutes (429 `auth.error.mfa-locked`).',
  })
  @ZodResponse({ status: 200, description: 'Verified access token', type: TokenResponseDto })
  @Post('verify')
  @HttpCode(200)
  @RateLimit('strict')
  verify(
    @CurrentUser() user: AuthUser,
    @Body() body: MfaChallengeDto,
    @Req() request: FastifyRequest,
  ): Promise<TokenResponse> {
    return this.mfa.verify(user, body.code, request);
  }

  @ApiOperation({ summary: 'Issue new recovery codes (the old ones stop working)' })
  @ZodResponse({ status: 200, description: 'New codes', type: MfaRecoveryCodesDto })
  @Post('recovery-codes')
  @HttpCode(200)
  @RateLimit('strict')
  regenerateRecoveryCodes(
    @CurrentUser() user: AuthUser,
    @Body() body: MfaChallengeDto,
    @Req() request: FastifyRequest,
  ): Promise<MfaRecoveryCodes> {
    return this.mfa.regenerateRecoveryCodes(user, body.code, request);
  }

  @ApiOperation({ summary: 'Turn own 2FA off (needs a valid code)' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiNoContentResponse({ description: 'Disabled' })
  @Post('disable')
  @HttpCode(204)
  @RateLimit('strict')
  @Idempotent()
  disable(
    @CurrentUser() user: AuthUser,
    @Body() body: MfaChallengeDto,
    @Req() request: FastifyRequest,
  ): Promise<void> {
    return this.mfa.disable(user, body.code, request);
  }
}

/** Another admin resets a user's 2FA (lost device). */
@ApiTags('platform')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform/users')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
@Roles('PLATFORM_ADMIN')
export class PlatformUserMfaController {
  constructor(private readonly mfa: MfaService) {}

  @ApiOperation({
    summary: "Reset a user's 2FA and sign them out everywhere (admin only, not yourself)",
    description:
      'Deletes the factor + recovery codes and revokes every session; the user enrols again at ' +
      'the next sign-in. Audited with the reason. Self → 403 `common.error.forbidden`.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'Reset', type: MfaResetResultDto })
  @Post(':id/mfa/reset')
  @HttpCode(200)
  @RateLimit('strict')
  @Idempotent()
  @AuditAction('user.mfa.reset', { targetType: 'user', targetParam: 'id', inTransaction: true })
  reset(
    @CurrentUser() user: AuthUser,
    @Param() params: MfaUserParamsDto,
    @Body() _body: MfaResetDto,
    @PendingAudit() audit: AuditEntry,
  ): Promise<MfaResetResult> {
    return this.mfa.reset(user.id, params.id, audit);
  }
}

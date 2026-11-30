import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { CouponAdmin, CouponAdminPage, CouponDetail, CouponInput } from '@repo/core';
import { ZodResponse, ZodValidationPipe } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { BEARER_AUTH } from '../openapi/openapi';
import { IDEMPOTENCY_HEADER } from '../platform/platform.headers';
import {
  CouponAdminDto,
  CouponAdminPageDto,
  CouponDetailDto,
  CouponInputDto,
  CouponListQueryDto,
  CouponParamsDto,
} from './coupons.dto';
import { type CouponOwner, CouponsService } from './coupons.service';

const PLATFORM: CouponOwner = { scope: 'PLATFORM' };

/** Platform-funded coupons (plan 2026-11-30 T11.3). Reads: staff + admin; writes: admin. */
@ApiTags('platform')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform/coupons')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
export class PlatformCouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @ApiOperation({
    summary: 'Platform coupons, newest first; filter by derived `status`, `q` = code',
  })
  @ZodResponse({ status: 200, description: 'One page', type: CouponAdminPageDto })
  @Get()
  @Roles('PLATFORM_STAFF', 'PLATFORM_ADMIN')
  list(@Query() query: CouponListQueryDto): Promise<CouponAdminPage> {
    return this.coupons.list(PLATFORM, query);
  }

  @ApiOperation({ summary: 'One platform coupon with its usage statistics' })
  @ZodResponse({ status: 200, description: 'Coupon + stats', type: CouponDetailDto })
  @Get(':id')
  @Roles('PLATFORM_STAFF', 'PLATFORM_ADMIN')
  detail(@Param() params: CouponParamsDto): Promise<CouponDetail> {
    return this.coupons.detail(PLATFORM, params.id);
  }

  @ApiOperation({
    summary: 'Create a platform coupon (admin)',
    description:
      'Code used by another platform coupon (case-insensitive) → 409 ' +
      '`common.error.conflict {field: code}`; shop coupons with the same code are allowed (an ' +
      'active platform coupon takes precedence at checkout); currency not supported → 422.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({ type: CouponInputDto })
  @ZodResponse({ status: 201, description: 'The coupon', type: CouponAdminDto })
  @Post()
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CouponInputDto)) body: CouponInput,
  ): Promise<CouponAdmin> {
    return this.coupons.create(PLATFORM, user.id, body);
  }

  @ApiOperation({
    summary: 'Replace a platform coupon (admin)',
    description:
      'Once redeemed, only endsAt / maxRedemptions / perUserLimit / isActive may change → ' +
      'otherwise 409 `coupon.error.in-use {field}`; maxRedemptions below the uses counted → 422.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The coupon', type: CouponAdminDto })
  @ApiBody({ type: CouponInputDto })
  @Put(':id')
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  update(
    @CurrentUser() user: AuthUser,
    @Param() params: CouponParamsDto,
    @Body(new ZodValidationPipe(CouponInputDto)) body: CouponInput,
  ): Promise<CouponAdmin> {
    return this.coupons.update(PLATFORM, user.id, params.id, body);
  }

  @ApiOperation({ summary: 'Switch a platform coupon on (admin)' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The coupon', type: CouponAdminDto })
  @Post(':id/activate')
  @HttpCode(200)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  activate(@CurrentUser() user: AuthUser, @Param() params: CouponParamsDto): Promise<CouponAdmin> {
    return this.coupons.setActive(PLATFORM, user.id, params.id, true);
  }

  @ApiOperation({ summary: 'Switch a platform coupon off (admin)' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The coupon', type: CouponAdminDto })
  @Post(':id/deactivate')
  @HttpCode(200)
  @Roles('PLATFORM_ADMIN')
  @Idempotent()
  deactivate(
    @CurrentUser() user: AuthUser,
    @Param() params: CouponParamsDto,
  ): Promise<CouponAdmin> {
    return this.coupons.setActive(PLATFORM, user.id, params.id, false);
  }
}

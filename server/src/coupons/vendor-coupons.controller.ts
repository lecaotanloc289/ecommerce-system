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
import { RolesGuard } from '../auth/guards/roles.guard';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { BEARER_AUTH } from '../openapi/openapi';
import { IDEMPOTENCY_HEADER } from '../platform/platform.headers';
import { VendorMembershipGuard } from '../vendor/vendor-membership.guard';
import { requireVendorId } from '../vendor/vendor-scope';
import {
  CouponAdminDto,
  CouponAdminPageDto,
  CouponDetailDto,
  CouponInputDto,
  CouponListQueryDto,
  CouponParamsDto,
} from './coupons.dto';
import { type CouponOwner, CouponsService } from './coupons.service';

const vendorOf = (user: AuthUser): CouponOwner => ({
  scope: 'VENDOR',
  vendorId: requireVendorId(user),
});

/**
 * The signed-in vendor's own coupons (vendor-funded discounts on its sub-orders). Owner + staff
 * read (staff pick vouchers for CRM drafts); only the owner creates / edits / switches them,
 * re-checked in the DB (the discount comes out of the shop's revenue).
 */
@ApiTags('vendor-coupons')
@ApiBearerAuth(BEARER_AUTH)
@Controller('vendor/coupons')
@UseGuards(JwtAuthGuard, RolesGuard, VendorMembershipGuard)
export class VendorCouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @ApiOperation({ summary: 'Own coupons, newest first; filter by derived `status`, `q` = code' })
  @ZodResponse({ status: 200, description: 'One page', type: CouponAdminPageDto })
  @Get()
  @Roles('VENDOR_OWNER', 'VENDOR_STAFF')
  list(
    @CurrentUser() user: AuthUser,
    @Query() query: CouponListQueryDto,
  ): Promise<CouponAdminPage> {
    return this.coupons.list(vendorOf(user), query);
  }

  @ApiOperation({ summary: 'One own coupon with its usage statistics' })
  @ZodResponse({ status: 200, description: 'Coupon + stats', type: CouponDetailDto })
  @Get(':id')
  @Roles('VENDOR_OWNER', 'VENDOR_STAFF')
  detail(@CurrentUser() user: AuthUser, @Param() params: CouponParamsDto): Promise<CouponDetail> {
    return this.coupons.detail(vendorOf(user), params.id);
  }

  @ApiOperation({
    summary: 'Create a coupon (owner)',
    description:
      'Currency = the shop wallet currency (else 422); a code the shop already uses → 409 ' +
      '`common.error.conflict {field: code}`. Platform codes are never revealed here; an ' +
      'active platform coupon with the same code takes precedence at checkout.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ApiBody({ type: CouponInputDto })
  @ZodResponse({ status: 201, description: 'The coupon', type: CouponAdminDto })
  @Post()
  @Roles('VENDOR_OWNER')
  @Idempotent()
  create(
    @CurrentUser() user: AuthUser,
    @Body(new ZodValidationPipe(CouponInputDto)) body: CouponInput,
  ): Promise<CouponAdmin> {
    return this.coupons.create(vendorOf(user), user.id, body);
  }

  @ApiOperation({
    summary: 'Replace an own coupon (owner)',
    description:
      'Once redeemed, only endsAt / maxRedemptions / perUserLimit / isActive may change → ' +
      'otherwise 409 `coupon.error.in-use {field}`; maxRedemptions below the uses counted → 422.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The coupon', type: CouponAdminDto })
  @ApiBody({ type: CouponInputDto })
  @Put(':id')
  @Roles('VENDOR_OWNER')
  @Idempotent()
  update(
    @CurrentUser() user: AuthUser,
    @Param() params: CouponParamsDto,
    @Body(new ZodValidationPipe(CouponInputDto)) body: CouponInput,
  ): Promise<CouponAdmin> {
    return this.coupons.update(vendorOf(user), user.id, params.id, body);
  }

  @ApiOperation({ summary: 'Switch an own coupon on (owner)' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The coupon', type: CouponAdminDto })
  @Post(':id/activate')
  @HttpCode(200)
  @Roles('VENDOR_OWNER')
  @Idempotent()
  activate(@CurrentUser() user: AuthUser, @Param() params: CouponParamsDto): Promise<CouponAdmin> {
    return this.coupons.setActive(vendorOf(user), user.id, params.id, true);
  }

  @ApiOperation({ summary: 'Switch an own coupon off (owner)' })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The coupon', type: CouponAdminDto })
  @Post(':id/deactivate')
  @HttpCode(200)
  @Roles('VENDOR_OWNER')
  @Idempotent()
  deactivate(
    @CurrentUser() user: AuthUser,
    @Param() params: CouponParamsDto,
  ): Promise<CouponAdmin> {
    return this.coupons.setActive(vendorOf(user), user.id, params.id, false);
  }
}

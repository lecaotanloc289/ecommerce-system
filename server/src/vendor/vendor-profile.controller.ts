import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { VendorProfile } from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { BEARER_AUTH } from '../openapi/openapi';
import { VendorProfileDto, VendorProfileUpdateDto } from './vendor.dto';
import { VendorMembershipGuard } from './vendor-membership.guard';
import { VendorProfileService } from './vendor-profile.service';
import { requireVendorId } from './vendor-scope';

const IDEMPOTENCY_HEADER = {
  name: 'Idempotency-Key',
  required: true,
  description: 'Client-generated ULID; a retry with the same key replays the first response.',
} as const;

/** The signed-in owner's shop profile (vendor from the JWT, owner role re-checked in the DB). */
@ApiTags('vendor-catalog')
@ApiBearerAuth(BEARER_AUTH)
@Controller('vendor/profile')
@UseGuards(JwtAuthGuard, RolesGuard, VendorMembershipGuard)
@Roles('VENDOR_OWNER')
export class VendorProfileController {
  constructor(private readonly profile: VendorProfileService) {}

  @ApiOperation({
    summary: 'Shop profile: name, logo, banner, description, policies, support hours',
  })
  @ZodResponse({ status: 200, description: 'The profile', type: VendorProfileDto })
  @Get()
  get(@CurrentUser() user: AuthUser): Promise<VendorProfile> {
    return this.profile.get(requireVendorId(user), user.id);
  }

  @ApiOperation({
    summary: 'Replace the shop profile (owner)',
    description:
      'Texts replace the stored values (blank = cleared). `logoKey` (`vendor-logo` upload) / ' +
      '`bannerKey` (`vendor-banner` upload): omit to keep, `null` to remove; a key that is not ' +
      'this shop’s media upload → 422 `upload.error.invalid-key`. The slug cannot change.',
  })
  @ApiHeader(IDEMPOTENCY_HEADER)
  @ZodResponse({ status: 200, description: 'The profile', type: VendorProfileDto })
  @Put()
  @Idempotent()
  update(
    @CurrentUser() user: AuthUser,
    @Body() body: VendorProfileUpdateDto,
  ): Promise<VendorProfile> {
    return this.profile.update(requireVendorId(user), user.id, body);
  }
}

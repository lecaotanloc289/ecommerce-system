import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DomainError, type PresignResponse } from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { BEARER_AUTH } from '../openapi/openapi';
import { type StorageOwner, StorageService } from './storage.service';
import { UploadQuotaService } from './upload-quota.service';
import { PresignRequestDto, PresignResponseDto } from './uploads.dto';

@ApiTags('uploads')
@Controller('uploads')
export class UploadsController {
  constructor(
    private readonly storage: StorageService,
    private readonly quota: UploadQuotaService,
  ) {}

  /**
   * No `@Idempotent()`: presigning creates no server state apart from the quota counter (a retry
   * just yields another unused key and counts once more). Default rate-limit bucket applies, plus
   * a per-owner daily quota (`UploadQuotaService`): 429 `upload.error.quota-exceeded`.
   */
  @ApiOperation({
    summary: 'Presign an upload (PUT to the returned URL with the returned headers)',
    description:
      '`kyc` requires CUSTOMER; `product-image` / `vendor-logo` / `vendor-banner` require VENDOR_OWNER ' +
      'or VENDOR_STAFF (vendor taken from the access token). The PUT body must be exactly `size` bytes. ' +
      'Daily quota per user (kyc) / per vendor (media): 429 `upload.error.quota-exceeded`.',
  })
  @ApiBearerAuth(BEARER_AUTH)
  @ZodResponse({ status: 200, description: 'Presigned PUT target', type: PresignResponseDto })
  @Post('presign')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('CUSTOMER', 'VENDOR_OWNER', 'VENDOR_STAFF')
  async presign(
    @CurrentUser() user: AuthUser,
    @Body() body: PresignRequestDto,
  ): Promise<PresignResponse> {
    const owner = presignOwner(user, body.purpose);
    // Validates type + size and signs locally (no side effect); only a valid request is counted.
    const presigned = await this.storage.presignPut(
      body.purpose,
      owner,
      body.contentType,
      body.size,
    );
    await this.quota.consume(owner);
    return presigned;
  }
}

/** kyc → the caller (CUSTOMER); media → the caller's vendor from the access token. */
function presignOwner(user: AuthUser, purpose: PresignRequestDto['purpose']): StorageOwner {
  if (purpose === 'kyc') {
    if (!user.roles.includes('CUSTOMER')) throw new DomainError('common.error.forbidden');
    return { type: 'user', userId: user.id };
  }
  const isVendorUser = user.roles.includes('VENDOR_OWNER') || user.roles.includes('VENDOR_STAFF');
  if (!isVendorUser || !user.vendorId) throw new DomainError('common.error.forbidden');
  return { type: 'vendor', vendorId: user.vendorId };
}

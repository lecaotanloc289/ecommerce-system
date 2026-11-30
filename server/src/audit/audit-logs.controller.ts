import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuditLogPage } from '@repo/core';
import { ZodResponse } from 'nestjs-zod';
import type { AuthUser } from '../auth/auth.schemas';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlatformRoleGuard } from '../auth/guards/platform-role.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { assertVendorOwner } from '../crm/crm-access';
import { BEARER_AUTH } from '../openapi/openapi';
import { PrismaService } from '../prisma/prisma.service';
import { VendorMembershipGuard } from '../vendor/vendor-membership.guard';
import { requireVendorId } from '../vendor/vendor-scope';
import { AuditLogListQueryDto, AuditLogPageDto, VendorAuditLogListQueryDto } from './audit.dto';
import { AuditService } from './audit.service';

/** Platform console: the whole trail (read only — no endpoint edits or deletes a row). */
@ApiTags('platform')
@ApiBearerAuth(BEARER_AUTH)
@Controller('platform/audit-logs')
@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)
@Roles('PLATFORM_ADMIN')
export class PlatformAuditLogsController {
  constructor(private readonly audit: AuditService) {}

  @ApiOperation({
    summary: 'Audit log, newest first (admin only)',
    description:
      'Filters: `actorId`, `action` (prefix), `vendorId`, `targetType` + `targetId`, `from` / `to` ' +
      '(inclusive instants). Request bodies in `metadata` are redacted.',
  })
  @ZodResponse({ status: 200, description: 'One page', type: AuditLogPageDto })
  @Get()
  list(@Query() query: AuditLogListQueryDto): Promise<AuditLogPage> {
    return this.audit.list(query);
  }
}

/** A shop owner's view of their own shop's trail (never another shop's; no emails or IPs). */
@ApiTags('vendor')
@ApiBearerAuth(BEARER_AUTH)
@Controller('vendor/audit-logs')
@UseGuards(JwtAuthGuard, RolesGuard, VendorMembershipGuard)
@Roles('VENDOR_OWNER')
export class VendorAuditLogsController {
  constructor(
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
  ) {}

  @ApiOperation({
    summary: 'Audit log of the own shop, newest first (owner only)',
    description: 'Filters: `actorId`, `action` (prefix), `from` / `to`.',
  })
  @ZodResponse({ status: 200, description: 'One page', type: AuditLogPageDto })
  @Get()
  async list(
    @CurrentUser() user: AuthUser,
    @Query() query: VendorAuditLogListQueryDto,
  ): Promise<AuditLogPage> {
    const vendorId = requireVendorId(user);
    // JWT roles are not per vendor: re-check VENDOR_OWNER on THIS shop.
    await assertVendorOwner(this.prisma.client, user.id, vendorId);
    return this.audit.listForVendor(vendorId, query);
  }
}

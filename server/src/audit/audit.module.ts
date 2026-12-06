import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AuthModule } from '../auth/auth.module';
import { VendorMembershipGuard } from '../vendor/vendor-membership.guard';
import { AuditInterceptor } from './audit.interceptor';
import { PlatformAuditLogsController, VendorAuditLogsController } from './audit-logs.controller';
import { AuditService } from './audit.service';

/**
 * Audit log (decision G10): the global `AuditInterceptor` (every successful `/v1/platform/*` and
 * `/v1/vendor/*` mutation), the read-only lists, and `AuditService` — global, so any module can
 * `record` an explicit security event (MFA, sessions) without importing this one.
 */
@Global()
@Module({
  imports: [AuthModule],
  controllers: [PlatformAuditLogsController, VendorAuditLogsController],
  providers: [
    AuditService,
    VendorMembershipGuard,
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
  ],
  exports: [AuditService],
})
export class AuditModule {}

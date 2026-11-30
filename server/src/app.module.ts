import { Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { ZodSerializerInterceptor, ZodValidationPipe } from 'nestjs-zod';
import { AnalyticsModule } from './analytics/analytics.module';
import { AuthModule } from './auth/auth.module';
import { CartModule } from './cart/cart.module';
import { CatalogModule } from './catalog/catalog.module';
import { DomainErrorFilter } from './common/domain-error.filter';
import { API_PROXY_SECRET_HEADER } from './common/api-proxy';
import { redactRequestUrl } from './common/log-redaction';
import { SSR_CLIENT_KEY_HEADER } from './common/rate-limit';
import { IdempotencyModule } from './common/idempotency/idempotency.module';
import { ConfigModule } from './config/config.module';
import { CrmModule } from './crm/crm.module';
import { CrmConsentModule } from './crm-consent/crm-consent.module';
import { HealthModule } from './health/health.module';
import { MeModule } from './me/me.module';
import { NotificationsModule } from './notifications/notifications.module';
import { OrdersModule } from './orders/orders.module';
import { PlatformModule } from './platform/platform.module';
import { PaymentsModule } from './payments/payments.module';
import { devLiveRoutesEnabled, LiveModule } from './live/live.module';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { ReviewsModule } from './reviews/reviews.module';
import { RefundsModule } from './refunds/refunds.module';
import { SeasonalEventsModule } from './seasonal-events/seasonal-events.module';
import { StorageModule } from './storage/storage.module';
import { VendorApplicationsModule } from './vendor-applications/vendor-applications.module';
import { VendorStaffModule } from './vendor-staff/vendor-staff.module';
import { VendorModule } from './vendor/vendor.module';
import { VendorOrdersModule } from './vendor-orders/vendor-orders.module';
import { ZaloModule } from './zalo/zalo.module';
import { PayoutsModule } from './payouts/payouts.module';
import { CouponsModule } from './coupons/coupons.module';
import { AuditModule } from './audit/audit.module';
import { MfaModule } from './mfa/mfa.module';
import { SessionsModule } from './sessions/sessions.module';

const isDev = process.env.NODE_ENV !== 'production';

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        redact: [
          'req.headers.authorization',
          'req.headers.cookie',
          `req.headers["${SSR_CLIENT_KEY_HEADER}"]`,
          'res.headers["set-cookie"]',
          `req.headers["${API_PROXY_SECRET_HEADER}"]`,
        ],
        // Query-string credentials (CRM one-click unsubscribe `?token=`, OAuth callback `?code=` /
        // `?state=`) never reach the log, neither in `req.url` nor in `req.query`.
        serializers: { req: redactRequestUrl },
        ...(isDev && {
          transport: { target: 'pino-pretty', options: { singleLine: true } },
        }),
      },
    }),
    ConfigModule,
    PrismaModule,
    RedisModule,
    HealthModule,
    AuthModule,
    IdempotencyModule,
    MeModule,
    CartModule,
    CatalogModule,
    OrdersModule,
    ReviewsModule,
    PlatformModule,
    PaymentsModule,
    StorageModule,
    VendorApplicationsModule,
    VendorModule,
    VendorStaffModule,
    RefundsModule,
    VendorOrdersModule,
    CrmModule,
    NotificationsModule,
    CrmConsentModule,
    ZaloModule,
    SeasonalEventsModule,
    LiveModule.register({ devRoutes: devLiveRoutesEnabled(process.env) }),
    PayoutsModule,
    CouponsModule,
    AuditModule,
    MfaModule,
    SessionsModule,
    AnalyticsModule,
  ],
  providers: [
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    { provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor },
    { provide: APP_FILTER, useClass: DomainErrorFilter },
  ],
})
export class AppModule {}

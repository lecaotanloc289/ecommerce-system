import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MfaController, PlatformUserMfaController } from './mfa.controller';
import { MfaService } from './mfa.service';

/** Admin TOTP 2FA (decision G9): `/v1/auth/mfa/*` + the platform reset. */
@Module({
  imports: [AuthModule],
  controllers: [MfaController, PlatformUserMfaController],
  providers: [MfaService],
})
export class MfaModule {}

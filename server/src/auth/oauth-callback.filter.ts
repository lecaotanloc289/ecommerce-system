import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { DomainError, type ErrorCode } from '@repo/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import {
  oauthRedirectUrl,
  oauthStateApp,
  oauthStateCookieApp,
  readOAuthStateParam,
} from './auth.http';

/** Failure codes the app may show as is; every other failure is reported as `oauth-failed`. */
const FORWARDED_CODES: ReadonlySet<ErrorCode> = new Set(['auth.error.account-banned']);

/**
 * The OAuth callback is a browser navigation, not an XHR — so instead of a JSON error the user
 * is redirected back to the app that started the flow with `?error=auth.error.oauth-failed`
 * (state mismatch, consent denied, provider error, …). The cause is logged, never exposed —
 * except a banned account (`?error=auth.error.account-banned`, decision G7).
 */
@Catch()
@Injectable()
export class OAuthCallbackFilter implements ExceptionFilter {
  private readonly logger = new Logger(OAuthCallbackFilter.name);

  constructor(@Inject(ENV) private readonly env: Env) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    this.logger.warn({ err: exception }, 'oauth callback failed');

    // Unverified unless the guard set `oauthApp`: the app named by `?state`, else the one whose
    // state cookie the browser holds. It only picks one of two fixed landing pages.
    const app =
      request.oauthApp ??
      oauthStateApp(readOAuthStateParam(request)) ??
      oauthStateCookieApp(request) ??
      'web';
    const code =
      exception instanceof DomainError && FORWARDED_CODES.has(exception.code)
        ? exception.code
        : 'auth.error.oauth-failed';
    void reply.redirect(oauthRedirectUrl(this.env, app, code), 302);
  }
}

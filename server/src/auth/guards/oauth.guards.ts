import { timingSafeEqual } from 'node:crypto';
import { type ExecutionContext, Inject, Injectable, mixin, type Type } from '@nestjs/common';
import { AuthGuard, type IAuthModuleOptions, type IAuthGuard } from '@nestjs/passport';
import { DomainError } from '@repo/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ENV } from '../../config/config.module';
import type { Env } from '../../config/env';
import { AuthAppSchema } from '../auth.schemas';
import {
  clearOAuthStateCookie,
  createOAuthState,
  oauthCallbackUrl,
  oauthStateApp,
  type OAuthStrategyName,
  readOAuthStateCookie,
  readOAuthStateParam,
  setOAuthStateCookie,
} from '../auth.http';

export type { OAuthStrategyName };

/**
 * Passport's redirect writes `res.statusCode`, `res.setHeader()` and `res.end()` (Node http API);
 * Fastify's reply has no such methods, so the start guard hands Passport this adapter.
 */
interface PassportRedirectResponse {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(): void;
}

function redirectAdapter(reply: FastifyReply): PassportRedirectResponse {
  return {
    get statusCode() {
      return reply.statusCode;
    },
    set statusCode(code: number) {
      void reply.code(code);
    },
    setHeader: (name, value) => {
      void reply.header(name, value);
    },
    end: () => {
      void reply.send();
    },
  };
}

const StartQuerySchema = z.object({ app: AuthAppSchema.catch('web') }).catch({ app: 'web' });

/**
 * `GET /auth/<provider>`: generates an OAuth `state` naming the requesting app, binds it to the
 * browser with that app's HttpOnly state cookie, and lets Passport redirect to the provider with
 * that app's callback URL. The route handler never runs — the reply is already sent by the redirect.
 */
export function OAuthStartGuard(strategy: OAuthStrategyName): Type<IAuthGuard> {
  @Injectable()
  class StartGuard extends AuthGuard(strategy) {
    constructor(@Inject(ENV) private readonly env: Env) {
      super();
    }

    override getAuthenticateOptions(context: ExecutionContext): IAuthModuleOptions {
      const http = context.switchToHttp();
      const { app } = StartQuerySchema.parse(http.getRequest<FastifyRequest>().query);
      const state = createOAuthState(app);
      setOAuthStateCookie(http.getResponse<FastifyReply>(), app, state);
      return { session: false, state, callbackURL: oauthCallbackUrl(this.env, app, strategy) };
    }

    getResponse(context: ExecutionContext): PassportRedirectResponse {
      return redirectAdapter(context.switchToHttp().getResponse<FastifyReply>());
    }
  }
  return mixin(StartGuard);
}

/**
 * `GET /auth/<provider>/callback`: rejects the request unless `?state` equals the state cookie of
 * the app it names, then lets Passport exchange the code (with that app's callback URL — the
 * provider requires the one the login started with) and stores the normalized profile on
 * `request.oauthProfile` and the app on `request.oauthApp`. Failures surface as exceptions for
 * OAuthCallbackFilter.
 */
export function OAuthCallbackGuard(strategy: OAuthStrategyName): Type<IAuthGuard> {
  @Injectable()
  class CallbackGuard extends AuthGuard(strategy) {
    constructor(@Inject(ENV) private readonly env: Env) {
      super();
    }

    override canActivate(context: ExecutionContext) {
      const http = context.switchToHttp();
      const request = http.getRequest<FastifyRequest>();
      const presented = readOAuthStateParam(request);
      const app = oauthStateApp(presented);
      const expected = app ? readOAuthStateCookie(request, app) : undefined;
      if (app) clearOAuthStateCookie(http.getResponse<FastifyReply>(), app);
      if (!app || !expected || !presented || !safeEqual(expected, presented)) {
        throw new DomainError('auth.error.oauth-failed');
      }
      request.oauthApp = app;
      return super.canActivate(context);
    }

    override getAuthenticateOptions(context: ExecutionContext): IAuthModuleOptions {
      const app = context.switchToHttp().getRequest<FastifyRequest>().oauthApp;
      if (!app) throw new DomainError('auth.error.oauth-failed');
      return {
        session: false,
        property: 'oauthProfile',
        callbackURL: oauthCallbackUrl(this.env, app, strategy),
      };
    }
  }
  return mixin(CallbackGuard);
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

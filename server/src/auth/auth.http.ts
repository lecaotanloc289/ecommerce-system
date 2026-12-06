import { randomBytes } from 'node:crypto';
import type {} from '@fastify/cookie';
import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { trustedProxyHops } from '../common/api-proxy';
import { clientIp } from '../common/rate-limit';
import type { Env } from '../config/env';
import { type AuthApp, AuthAppSchema } from './auth.schemas';
import { type SessionMeta, truncateUserAgent } from './session-index';

/** Cookies are scoped to the auth routes so they are never sent to the rest of the API. */
const AUTH_COOKIE_PATH = '/v1/auth';

export const REFRESH_COOKIE = 'refresh_token';
const OAUTH_STATE_TTL_SECONDS = 10 * 60;

export type OAuthStrategyName = 'google' | 'facebook';

const baseCookie: CookieSerializeOptions = {
  path: AUTH_COOKIE_PATH,
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
};

export function setRefreshCookie(reply: FastifyReply, token: string, env: Env): void {
  reply.setCookie(REFRESH_COOKIE, token, { ...baseCookie, maxAge: env.JWT_REFRESH_TTL });
}

export function clearRefreshCookie(reply: FastifyReply): void {
  reply.clearCookie(REFRESH_COOKIE, baseCookie);
}

export function readRefreshCookie(request: FastifyRequest): string | undefined {
  return request.cookies[REFRESH_COOKIE] || undefined;
}

/**
 * One state cookie per app (`oauth_state_web`, `oauth_state_admin`). In production each app
 * reaches the API through its own origin, so it only ever holds its own; on a shared API host
 * (local dev) a web and an admin login running side by side do not overwrite each other.
 */
export function oauthStateCookieName(app: AuthApp): string {
  return `oauth_state_${app}`;
}

/**
 * New OAuth `state`: `<app>.<random>`. The provider echoes it to the callback, which reads the
 * app from it to pick the state cookie to compare with and the app to send the browser back to.
 */
export function createOAuthState(app: AuthApp): string {
  return `${app}.${randomBytes(32).toString('base64url')}`;
}

/** The app a `state` value names. Proves nothing until the state equals that app's cookie. */
export function oauthStateApp(state: string | undefined): AuthApp | null {
  const parsed = AuthAppSchema.safeParse(state?.split('.')[0]);
  return parsed.success ? parsed.data : null;
}

const CallbackQuerySchema = z.object({ state: z.string().optional() });

/** `?state` of an OAuth callback request. */
export function readOAuthStateParam(request: FastifyRequest): string | undefined {
  return CallbackQuerySchema.safeParse(request.query).data?.state;
}

/** OAuth `state` is bound to the browser via this cookie (login-CSRF protection). */
export function setOAuthStateCookie(reply: FastifyReply, app: AuthApp, state: string): void {
  reply.setCookie(oauthStateCookieName(app), state, {
    ...baseCookie,
    maxAge: OAUTH_STATE_TTL_SECONDS,
  });
}

export function clearOAuthStateCookie(reply: FastifyReply, app: AuthApp): void {
  reply.clearCookie(oauthStateCookieName(app), baseCookie);
}

export function readOAuthStateCookie(request: FastifyRequest, app: AuthApp): string | undefined {
  return request.cookies[oauthStateCookieName(app)] || undefined;
}

/**
 * The app whose state cookie this browser holds, when it holds exactly one (deployed, an app
 * origin only ever has its own). Used to pick the failure landing page of a callback whose
 * `?state` names no app; it is no proof that the login started there.
 */
export function oauthStateCookieApp(request: FastifyRequest): AuthApp | null {
  const held = AuthAppSchema.options.filter((app) => readOAuthStateCookie(request, app));
  return held.length === 1 ? (held[0] ?? null) : null;
}

/**
 * Where the provider sends the browser back to for a login started from `app`: the callback
 * route on the origin that app reaches the API through (`OAUTH_CALLBACK_ORIGIN_WEB|ADMIN`). The
 * same URL must be registered as a redirect URI in the provider console.
 */
export function oauthCallbackUrl(env: Env, app: AuthApp, provider: OAuthStrategyName): string {
  const origin = app === 'admin' ? env.OAUTH_CALLBACK_ORIGIN_ADMIN : env.OAUTH_CALLBACK_ORIGIN_WEB;
  return new URL(`/v1/auth/${provider}/callback`, origin).toString();
}

/** Post-login landing page for the app that started the flow; `error` is an i18n errorCode. */
export function oauthRedirectUrl(env: Env, app: AuthApp, error?: string): string {
  const url = new URL(app === 'admin' ? env.AUTH_REDIRECT_URL_ADMIN : env.AUTH_REDIRECT_URL_WEB);
  if (error) url.searchParams.set('error', error);
  return url.toString();
}

/** Client IP (same rules as the rate limiter) + user agent, recorded on the login session. */
export function sessionMeta(request: FastifyRequest, env: Env): SessionMeta {
  return {
    ip: clientIp(request, trustedProxyHops(request, env)),
    userAgent: truncateUserAgent(request.headers['user-agent']),
  };
}

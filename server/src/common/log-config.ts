import { NOTIFICATION_AUTH_HEADER, STREAM_SIGNATURE_HEADER } from '@repo/streaming';
import type { Options } from 'pino-http';
import { API_PROXY_SECRET_HEADER } from './api-proxy';
import { serializeRequest } from './log-redaction';
import { SSR_CLIENT_KEY_HEADER } from './rate-limit';

/**
 * The API's `pinoHttp` options (`LoggerModule.forRoot` in `app.module.ts`).
 *
 * Request headers are allow-listed by `serializeRequest` (anything not listed is dropped) and the
 * `token` / `code` / `state` query values are redacted. `redact` is the second layer: the known credential headers,
 * should one ever be added to the allow-list, and the response's `set-cookie`.
 */
export function pinoHttpOptions(isDev: boolean): Options {
  return {
    redact: [
      'req.headers.authorization',
      'req.headers.cookie',
      `req.headers["${SSR_CLIENT_KEY_HEADER}"]`,
      `req.headers["${API_PROXY_SECRET_HEADER}"]`,
      `req.headers["${NOTIFICATION_AUTH_HEADER}"]`,
      `req.headers["${STREAM_SIGNATURE_HEADER}"]`,
      'res.headers["set-cookie"]',
    ],
    serializers: { req: serializeRequest },
    ...(isDev && {
      transport: { target: 'pino-pretty', options: { singleLine: true } },
    }),
  };
}

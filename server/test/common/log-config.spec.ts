import { once } from 'node:events';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { pinoHttp } from 'pino-http';
import { pinoHttpOptions } from '../../src/common/log-config';

/**
 * The real pino-http logger with the API's options, on a real HTTP server: what one
 * "request completed" line contains. `query` mimics the Nest Fastify middie hook, which copies
 * the parsed query onto the raw request before nestjs-pino runs.
 */
async function logLine(
  path: string,
  headers: Record<string, string>,
  query?: Record<string, string>,
): Promise<string> {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const logger = pinoHttp(pinoHttpOptions(false), sink);
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (query) Object.assign(req, { query });
    logger(req, res);
    res.setHeader('set-cookie', 'refresh=SET_COOKIE_SECRET; HttpOnly');
    res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers });
    await res.text();
    // The completion line is written on the response's `finish`; give it a tick.
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    server.close();
  }
  return lines.join('');
}

describe('pinoHttpOptions (request log)', () => {
  it('never logs credential headers, incl. the Cloudflare Notifications secret', async () => {
    const line = await logLine('/v1/webhooks/cloudflare/live-input', {
      'cf-webhook-auth': 'CF_NOTIF_SECRET',
      'webhook-signature': 'time=1,sig1=STREAM_SIG',
      authorization: 'Bearer ACCESS_JWT',
      cookie: 'refresh=COOKIE_SECRET',
      'x-ssr-client-key': 'SSR_KEY_SECRET',
      'x-api-proxy-secret': 'PROXY_SECRET',
      'x-some-future-secret': 'FUTURE_SECRET',
      'user-agent': 'Cloudflare-Notifications/1',
      'content-type': 'application/json',
    });
    expect(line).toContain('request completed');
    for (const secret of [
      'CF_NOTIF_SECRET',
      'STREAM_SIG',
      'ACCESS_JWT',
      'COOKIE_SECRET',
      'SET_COOKIE_SECRET',
      'SSR_KEY_SECRET',
      'PROXY_SECRET',
      'FUTURE_SECRET',
    ]) {
      expect(line).not.toContain(secret);
    }
    // Useful, non-secret request context is kept.
    expect(line).toContain('Cloudflare-Notifications/1');
    expect(line).toContain('application/json');
    expect(line).toContain('/v1/webhooks/cloudflare/live-input');
  });

  it('never logs the one-click unsubscribe token, neither in url nor in the parsed query', async () => {
    const line = await logLine(
      '/v1/crm/unsubscribe/one-click?token=UNSUB_TOKEN&scope=ALL',
      { 'content-type': 'application/x-www-form-urlencoded' },
      { token: 'UNSUB_TOKEN', scope: 'ALL' },
    );
    expect(line).toContain('request completed');
    expect(line).not.toContain('UNSUB_TOKEN');
    expect(line).toContain('/v1/crm/unsubscribe/one-click?token=%5Bredacted%5D&scope=ALL');
  });
});

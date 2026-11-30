import http from 'node:http';
import { ulid } from 'ulid';
import { prepareGracefulShutdown } from '../../src/common/graceful-shutdown';
import { liveKeys } from '../../src/live/live-redis-keys';
import { makePlatformSettings, makeUser, makeVendor } from '../support';
import { createLiveTestApp, type LiveTestApp, liveSession } from '../support/live';
import { eventually } from '../support/sse';

type StreamOutcome = 'ended' | 'cut';

/** A raw SSE client: `outcome` tells a clean end of the chunked body from a cut connection. */
function openRawSse(url: string) {
  let text = '';
  let resolveOutcome: (outcome: StreamOutcome) => void = () => undefined;
  const outcome = new Promise<StreamOutcome>((resolve) => (resolveOutcome = resolve));
  const request = http.get(url, (response) => {
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => (text += chunk));
    response.on('end', () => resolveOutcome('ended'));
    response.on('error', () => resolveOutcome('cut'));
    response.on('close', () => resolveOutcome('cut')); // no-op after 'end'
  });
  request.on('error', () => resolveOutcome('cut'));
  return { outcome, text: () => text };
}

/**
 * `prepareGracefulShutdown` on the real AppModule (what SIGTERM does on Fly, minus the signal and
 * `process.exit`): live SSE streams end cleanly, a request in flight still gets Redis + Postgres,
 * and only then are they closed.
 */
describe('graceful shutdown (real app)', () => {
  let ctx: LiveTestApp;
  let isShutDown = false;

  beforeAll(async () => {
    ctx = await createLiveTestApp();
  });

  afterAll(async () => {
    if (!isShutDown) await ctx?.close();
  });

  it('ends SSE streams, serves the in-flight chat POST, then closes Redis and exits 0', async () => {
    const exit = jest.fn<void, [number]>();
    const shutdown = prepareGracefulShutdown(ctx.app, { exit });
    await ctx.app.listen(0, '127.0.0.1');
    const address = ctx.app.getHttpServer().address();
    if (address === null || typeof address === 'string') throw new Error('no TCP address');
    const base = `http://127.0.0.1:${address.port}/v1`;

    await makePlatformSettings(ctx.db, { liveChatCooldownSeconds: 0 });
    const vendor = await makeVendor(ctx.db);
    const { sessionId } = await liveSession(ctx, vendor);
    const customerId = (await makeUser(ctx.db)).id;

    const stream = openRawSse(`${base}/live-sessions/${sessionId}/events`);
    await eventually(() => stream.text().includes(': connected'));
    await eventually(async () => (await ctx.redis.zcard(liveKeys.viewers(sessionId))) === 1);

    // A chat POST whose body is still on its way when the shutdown starts.
    const body = JSON.stringify({ clientMessageId: ulid(), text: 'still here' });
    const post = http.request(`${base}/live-sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        ...(await ctx.authHeader({ id: customerId })),
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    });
    const answered = new Promise<{ status: number; connection: string | undefined; body: string }>(
      (resolve, reject) => {
        post.on('response', (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (text += chunk));
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              connection: response.headers.connection,
              body: text,
            }),
          );
        });
        post.on('error', reject);
      },
    );
    const received = new Promise<void>((resolve) =>
      ctx.app.getHttpServer().once('request', () => resolve()),
    );
    post.write(body.slice(0, 10));
    await received;

    const disconnect = jest.spyOn(ctx.db, '$disconnect');
    const done = shutdown('SIGTERM');

    expect(await stream.outcome).toBe('ended');
    // The stream leaves the viewer ZSET: Redis is still open while the POST is in flight.
    await eventually(async () => (await ctx.redis.zcard(liveKeys.viewers(sessionId))) === 0);
    // Destroy hooks have run (the stream ended); Prisma waits for the drain.
    expect(disconnect).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    post.end(body.slice(10));
    const result = await answered;
    expect(result.status).toBe(201); // XADD in Redis, display name from Postgres
    expect(result.connection).toBe('close');
    expect(JSON.parse(result.body)).toMatchObject({
      sessionId,
      userId: customerId,
      text: 'still here',
    });

    await done;
    isShutDown = true;
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(ctx.redis.status).toBe('end'); // closed by RedisModule after the drain
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});

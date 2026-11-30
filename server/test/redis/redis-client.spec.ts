import net, { type AddressInfo } from 'node:net';
import type Redis from 'ioredis';
import {
  closeRedisClient,
  createRedisClient,
  REDIS_COMMAND_TIMEOUT_MS,
} from '../../src/redis/redis.module';

/**
 * A TCP server that speaks just enough RESP to look like Redis, then stops answering:
 * - `answerHandshake: false` — accepts the connection and never replies (blackholed / stuck at
 *   connect: the client never gets `ready`, commands wait in the offline queue);
 * - `answerHandshake: true` — answers ioredis' connection handshake (`CLIENT SETINFO`, the
 *   `INFO` ready check) and then goes silent (stalled server / half-open TCP after a network drop:
 *   the client is `ready` and writes commands that are never answered).
 */
async function startSilentRedis(answerHandshake: boolean) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffer = '';
    let isSilent = !answerHandshake;
    socket.on('data', (chunk) => {
      if (isSilent) return;
      buffer += chunk.toString('utf8');
      for (let command = takeCommand(); command; command = takeCommand()) {
        if (command === 'INFO') {
          const info = '# Server\r\nredis_version:7.4.0\r\nloading:0\r\n';
          socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
          isSilent = true; // handshake done — from now on nothing is answered
          return;
        }
        socket.write('+OK\r\n'); // CLIENT SETINFO …
      }
    });
    /** Removes one complete RESP array command from the buffer and returns its name. */
    function takeCommand(): string | null {
      const header = /^\*(\d+)\r\n/.exec(buffer);
      if (!header) return null;
      let offset = header[0].length;
      const args: string[] = [];
      for (let i = 0; i < Number(header[1]); i += 1) {
        const length = /^\$(\d+)\r\n/.exec(buffer.slice(offset));
        if (!length) return null;
        const start = offset + length[0].length;
        const end = start + Number(length[1]);
        if (buffer.length < end + 2) return null;
        args.push(buffer.slice(start, end));
        offset = end + 2;
      }
      buffer = buffer.slice(offset);
      return (args[0] ?? '').toUpperCase();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return {
    url: `redis://127.0.0.1:${(address satisfies AddressInfo).port}`,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; error: unknown }> {
  const startedAt = Date.now();
  try {
    await fn();
    return { ms: Date.now() - startedAt, error: null };
  } catch (error) {
    return { ms: Date.now() - startedAt, error };
  }
}

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('API Redis client', () => {
  let redis: Redis | null = null;
  let fake: Awaited<ReturnType<typeof startSilentRedis>> | null = null;

  afterEach(async () => {
    if (redis && redis.status !== 'end') redis.disconnect();
    redis = null;
    await fake?.stop();
    fake = null;
  });

  it('fails a command after the command timeout when the server never answers', async () => {
    fake = await startSilentRedis(false);
    const client = createRedisClient(fake.url);
    redis = client;
    client.on('error', () => undefined);

    const { ms, error } = await timed(() => client.get('rl:any'));

    expect(error).toBeInstanceOf(Error);
    expect(ms).toBeGreaterThanOrEqual(REDIS_COMMAND_TIMEOUT_MS - 50);
    expect(ms).toBeLessThan(REDIS_COMMAND_TIMEOUT_MS + 1_500);
  });

  it('fails a command after the command timeout when a ready connection stalls', async () => {
    fake = await startSilentRedis(true);
    const client = createRedisClient(fake.url);
    redis = client;
    client.on('error', () => undefined);
    await until(() => client.status === 'ready');

    const { ms, error } = await timed(() => client.get('rl:any'));

    expect(error).toEqual(expect.objectContaining({ message: 'Command timed out' }));
    expect(ms).toBeGreaterThanOrEqual(REDIS_COMMAND_TIMEOUT_MS - 50);
    expect(ms).toBeLessThan(REDIS_COMMAND_TIMEOUT_MS + 1_500);
  });

  it('closes without waiting for a stalled or unreachable server', async () => {
    fake = await startSilentRedis(true);
    const stalled = createRedisClient(fake.url);
    redis = stalled;
    stalled.on('error', () => undefined);
    await until(() => stalled.status === 'ready');

    // QUIT is never answered: it times out and the socket is dropped instead.
    const quit = await timed(() => closeRedisClient(stalled));
    expect(quit.error).toBeNull();
    expect(quit.ms).toBeGreaterThanOrEqual(REDIS_COMMAND_TIMEOUT_MS - 50);
    expect(quit.ms).toBeLessThan(REDIS_COMMAND_TIMEOUT_MS + 1_500);
    await until(() => stalled.status === 'end');

    const unreachable = createRedisClient('redis://127.0.0.1:1'); // nothing listens on port 1
    unreachable.on('error', () => undefined);
    const drop = await timed(() => closeRedisClient(unreachable));
    expect(drop.error).toBeNull();
    expect(drop.ms).toBeLessThan(500);
  });
});

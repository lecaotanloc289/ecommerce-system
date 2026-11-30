import { EventEmitter } from 'node:events';
import net from 'node:net';
import {
  Controller,
  Get,
  Injectable,
  Logger,
  Module,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import {
  handleProcessEvents,
  prepareGracefulShutdown,
  type Shutdown,
} from '../../src/common/graceful-shutdown';

/** What happened, in order: lifecycle hooks and the in-flight handler finishing. */
const events: string[] = [];
/** Resolvers of `GET /slow` requests still waiting. */
const waiting: (() => void)[] = [];
let shouldHangOnShutdown = false;
/** When set, `onModuleDestroy` waits for it (holds the window before Fastify stops listening). */
let destroyGate: Promise<void> | null = null;

@Controller()
class TestController {
  @Get('fast')
  fast(): { ok: boolean } {
    return { ok: true };
  }

  /** Answers only when the test calls `releaseSlow()`. */
  @Get('slow')
  async slow(): Promise<{ ok: boolean }> {
    await new Promise<void>((resolve) => waiting.push(resolve));
    events.push('request done');
    return { ok: true };
  }
}

@Injectable()
class LifecycleProbe implements OnModuleDestroy, OnApplicationShutdown {
  async onModuleDestroy(): Promise<void> {
    events.push('module destroy');
    await destroyGate;
  }

  async onApplicationShutdown(): Promise<void> {
    events.push('app shutdown');
    if (shouldHangOnShutdown) await new Promise<never>(() => undefined);
  }
}

@Module({ controllers: [TestController], providers: [LifecycleProbe] })
class TestModule {}

function releaseSlow(): void {
  for (const resolve of waiting.splice(0)) resolve();
}

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A raw keep-alive HTTP/1.1 client socket (HTTP/1.1 keeps the connection unless told not to). */
function rawClient(port: number) {
  const socket = net.connect(port, '127.0.0.1');
  let received = '';
  let isClosed = false;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => (received += chunk));
  socket.on('error', () => undefined);
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => {
      isClosed = true;
      resolve();
    }),
  );
  return {
    closed,
    isClosed: () => isClosed,
    received: () => received,
    get: (path: string) => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`),
    destroy: () => socket.destroy(),
  };
}

async function startApp(options: { drainMs?: number; hardExitMs?: number } = {}) {
  const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), {
    logger: false,
  });
  const exit = jest.fn<void, [number]>();
  const shutdown = prepareGracefulShutdown(app, {
    exit,
    drainMs: options.drainMs ?? 5_000,
    hardExitMs: options.hardExitMs ?? 10_000,
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return { exit, shutdown, port: address.port };
}

describe('prepareGracefulShutdown', () => {
  beforeAll(() => Logger.overrideLogger(false));

  beforeEach(() => {
    events.length = 0;
    shouldHangOnShutdown = false;
    destroyGate = null;
  });

  afterEach(() => releaseSlow());

  it('closes idle sockets at once, lets the in-flight request finish, then runs the shutdown hooks and exits 0', async () => {
    const { exit, shutdown, port } = await startApp();

    const idle = rawClient(port); // kept alive after one finished request
    idle.get('/fast');
    await until(() => idle.received().includes('{"ok":true}'));
    const bare = rawClient(port); // connected, never sends a request (Node 24: not "idle")
    const inFlight = rawClient(port);
    inFlight.get('/slow');
    await until(() => waiting.length === 1);

    const done = shutdown('SIGTERM');
    await Promise.all([idle.closed, bare.closed]);
    expect(inFlight.isClosed()).toBe(false);
    // Destroy hooks ran; the shutdown hooks (Redis / Prisma in the API) wait for the drain.
    expect(events).toEqual(['module destroy']);
    expect(exit).not.toHaveBeenCalled();

    releaseSlow();
    await inFlight.closed; // closed by the server right after the response
    expect(inFlight.received()).toMatch(/^HTTP\/1\.1 200/);
    expect(inFlight.received()).toMatch(/\r\nconnection: close\r\n/i);
    expect(inFlight.received()).toContain('{"ok":true}');

    await done;
    expect(events).toEqual(['module destroy', 'request done', 'app shutdown']);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('refuses a connection opened while the destroy hooks still run (listener not closed yet)', async () => {
    let openGate: () => void = () => undefined;
    destroyGate = new Promise<void>((resolve) => (openGate = resolve));
    const { exit, shutdown, port } = await startApp({ drainMs: 5_000 });

    const done = shutdown('SIGTERM');
    try {
      await until(() => events.includes('module destroy'));
      const startedAt = Date.now();
      const late = rawClient(port); // accepted by the still-listening server, never sends a request
      await late.closed;
      expect(Date.now() - startedAt).toBeLessThan(1_000); // not left for the 5 s drain deadline
    } finally {
      openGate();
      await done;
    }
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('destroys connections still open when the drain time is up', async () => {
    const { exit, shutdown, port } = await startApp({ drainMs: 200 });
    const stuck = rawClient(port);
    stuck.get('/slow'); // never released before the deadline
    await until(() => waiting.length === 1);

    const startedAt = Date.now();
    await shutdown('SIGTERM');
    const tookMs = Date.now() - startedAt;

    await stuck.closed; // destroyed by the server, without a response
    expect(stuck.received()).toBe('');
    expect(tookMs).toBeGreaterThanOrEqual(190);
    expect(tookMs).toBeLessThan(3_000);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 when a shutdown hook is still running at hardExitMs', async () => {
    shouldHangOnShutdown = true;
    const { exit, shutdown } = await startApp({ drainMs: 100, hardExitMs: 300 });

    void shutdown('SIGTERM');
    await until(() => exit.mock.calls.length > 0);

    expect(exit).toHaveBeenCalledWith(1);
    expect(events).toEqual(['module destroy', 'app shutdown']);
  });

  it('runs once; a later call shares it and can only raise the exit code', async () => {
    const { exit, shutdown } = await startApp();

    const first = shutdown('SIGTERM');
    const second = shutdown('unhandledRejection', 1);
    expect(second).toBe(first);
    await first;

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(events).toEqual(['module destroy', 'app shutdown']);
  });
});

describe('handleProcessEvents', () => {
  it('SIGTERM / SIGINT → shutdown with 0, unhandled rejection → shutdown with 1; disposable', () => {
    const target = new EventEmitter();
    const shutdown = jest.fn<ReturnType<Shutdown>, Parameters<Shutdown>>(() => Promise.resolve());
    const dispose = handleProcessEvents(shutdown, target);

    target.emit('SIGTERM', 'SIGTERM');
    target.emit('SIGINT', 'SIGINT');
    target.emit('unhandledRejection', new Error('boom'), Promise.resolve());

    expect(shutdown.mock.calls).toEqual([
      ['SIGTERM', 0],
      ['SIGINT', 0],
      ['unhandledRejection', 1],
    ]);
    dispose();
    for (const name of ['SIGTERM', 'SIGINT', 'unhandledRejection']) {
      expect(target.listenerCount(name)).toBe(0);
    }
  });
});

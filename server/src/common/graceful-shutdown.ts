import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

/**
 * How long in-flight requests get after SIGTERM / SIGINT before their sockets are destroyed.
 * Longer than the API's longest bounded request (15 s interactive-transaction timeouts: checkout,
 * refunds, payment confirmation); below `kill_timeout` in `server/fly.toml` (30 s).
 */
export const SHUTDOWN_DRAIN_MS = 20_000;

/** If `app.close()` has still not returned this long after the signal, exit anyway (code 1). */
export const SHUTDOWN_HARD_EXIT_MS = 25_000;

export interface GracefulShutdownOptions {
  drainMs?: number;
  hardExitMs?: number;
  /** Default `process.exit`; tests pass a spy. */
  exit?: (code: number) => void;
}

/** Starts the shutdown (idempotent: later calls share it, but may raise the exit code). */
export type Shutdown = (reason: string, exitCode?: number) => Promise<void>;

/**
 * Responses still owed per socket. A shutdown closes every socket with nothing in flight at once
 * — including sockets that never sent a request, which Node 24's `closeIdleConnections()` does not
 * count as idle, so `server.close()` (and `app.close()` with it) would wait for them for ever —
 * and every other socket as soon as its last response has been sent.
 */
class ConnectionTracker {
  private readonly owed = new Map<Socket, Set<ServerResponse>>();
  private isDraining = false;

  constructor(server: Server) {
    server.on('connection', (socket: Socket) => {
      // Fastify stops the listener only after the destroy hooks; refuse what arrives meanwhile.
      if (this.isDraining) {
        socket.destroy();
        return;
      }
      this.owed.set(socket, new Set());
      socket.once('close', () => this.owed.delete(socket));
    });
    server.on('request', (request: IncomingMessage, response: ServerResponse) => {
      const socket = request.socket;
      const responses = this.owed.get(socket);
      if (!responses) return;
      responses.add(response);
      if (this.isDraining) closeAfter(response);
      response.once('close', () => {
        responses.delete(response);
        // `end()`, not `destroy()`: what the socket still buffers (a streamed body, the end of an
        // SSE stream) is flushed before the FIN. A client that never closes its side is destroyed
        // at the drain deadline.
        if (this.isDraining && responses.size === 0) socket.end();
      });
    });
  }

  /** Sockets currently open. */
  get size(): number {
    return this.owed.size;
  }

  /**
   * Closes idle sockets now and the others once their last response is sent. Idle ones are
   * destroyed like `closeIdleConnections()` does: a request racing in on one is never read, so
   * it cannot run without its response being delivered.
   */
  drain(): void {
    this.isDraining = true;
    for (const [socket, responses] of this.owed) {
      if (responses.size === 0) socket.destroy();
      else for (const response of responses) closeAfter(response);
    }
  }

  /** The drain deadline passed: drop whatever is still open. */
  destroyAll(): void {
    for (const socket of this.owed.keys()) socket.destroy();
  }
}

/** `Connection: close` on a response whose headers are not out yet: no reuse after it. */
function closeAfter(response: ServerResponse): void {
  if (!response.headersSent) response.setHeader('connection', 'close');
}

/**
 * Graceful shutdown for the HTTP app (Fly sends SIGTERM on deploys and auto-stop). Call before
 * `listen()`, so every connection is tracked. The returned `shutdown()`:
 *
 * 1. drains: idle sockets are closed at once, in-flight requests finish and their sockets close
 *    right after the response (`Connection: close`), new connections are refused; after `drainMs`
 *    the rest are destroyed;
 * 2. runs `app.close()`: `onModuleDestroy` (ends the live SSE streams, flushes reaction bursts),
 *    then Fastify stops accepting and waits for the drain, then `onApplicationShutdown` closes
 *    Redis and Prisma — after the last request, which may still need them;
 * 3. exits with `exitCode` (1 if `app.close()` threw), or with 1 after `hardExitMs` if a hook hangs.
 */
export function prepareGracefulShutdown(
  app: NestFastifyApplication,
  options: GracefulShutdownOptions = {},
): Shutdown {
  const drainMs = options.drainMs ?? SHUTDOWN_DRAIN_MS;
  const hardExitMs = options.hardExitMs ?? SHUTDOWN_HARD_EXIT_MS;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const logger = new Logger('Shutdown');
  const tracker = new ConnectionTracker(app.getHttpServer());
  let exitCode = 0;
  let running: Promise<void> | null = null;

  return (reason, code = 0) => {
    exitCode = Math.max(exitCode, code);
    running ??= (async () => {
      const startedAt = Date.now();
      logger.log({ reason, openConnections: tracker.size, drainMs }, 'shutting down');
      tracker.drain();
      const forceClose = setTimeout(() => {
        logger.warn({ openConnections: tracker.size }, 'drain timed out: destroying connections');
        tracker.destroyAll();
      }, drainMs);
      // Both timers keep the event loop alive on purpose: a hook stuck on a promise with no handle
      // behind it must still end in exit(1), not in a silent exit 0 once the loop runs dry.
      const hardExit = setTimeout(() => {
        logger.error({ hardExitMs }, 'shutdown hooks did not finish in time: exiting');
        exit(1);
      }, hardExitMs);
      try {
        await app.close();
      } catch (error) {
        exitCode = 1;
        logger.error({ err: error }, 'shutdown failed');
      } finally {
        clearTimeout(forceClose);
        clearTimeout(hardExit);
      }
      logger.log({ durationMs: Date.now() - startedAt, exitCode }, 'shut down');
      exit(exitCode);
    })();
    return running;
  };
}

/**
 * SIGTERM / SIGINT → `shutdown()` (exit 0). An unhandled promise rejection is logged and shuts down
 * the same way with exit code 1 — instead of Node's default crash, which would cut every in-flight
 * request and SSE stream and print an unstructured stack. `target` is `process` (tests pass an
 * emitter). Returns a function that removes the listeners.
 */
export function handleProcessEvents(
  shutdown: Shutdown,
  target: NodeJS.EventEmitter = process,
): () => void {
  const logger = new Logger('Process');
  const onSignal = (signal: NodeJS.Signals): void => {
    void shutdown(signal, 0);
  };
  const onRejection = (reason: unknown): void => {
    logger.fatal({ err: reason }, 'unhandled promise rejection: shutting down');
    void shutdown('unhandledRejection', 1);
  };
  target.on('SIGTERM', onSignal);
  target.on('SIGINT', onSignal);
  target.on('unhandledRejection', onRejection);
  return () => {
    target.off('SIGTERM', onSignal);
    target.off('SIGINT', onSignal);
    target.off('unhandledRejection', onRejection);
  };
}

import {
  LiveOutboxEventSchema,
  LiveSessionStatus,
  type LiveOutboxEvent,
  type LiveOutboxEventType,
} from '@repo/core';
import { prisma } from '@repo/db';
import { isStreamProviderError, type StreamProvider } from '@repo/streaming';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { liveKeys, PROVISION_PENDING_TTL_SECONDS, publishLiveEvent } from '../live/events';
import { scheduleGraceJob, type GraceJobData } from '../live/grace';
import type { Logger } from '../logger';
import { PermanentError } from '../outbox/errors';
import { defineHandler, type HandlerContext, type OutboxHandler } from '../outbox/handler';

export interface LiveSessionDeps {
  /** PUBLISH / key commands (`live:*` keys shared with the API). */
  redis: Redis;
  streamProvider: StreamProvider;
  /** Delayed `live-disconnect-grace` jobs (consumed by `LiveGraceWorker`). */
  graceQueue: Queue<GraceJobData>;
}

/** The live part of `HandlerDeps`. */
export interface LiveDeps {
  /**
   * `main.ts` always passes it. Left out (tests of the other handlers), no `live_session.*` type
   * is registered, so none is claimed.
   */
  live?: LiveSessionDeps;
}

const ACTIVE_STATUSES: LiveSessionStatus[] = [LiveSessionStatus.SCHEDULED, LiveSessionStatus.LIVE];
const isActive = (status: LiveSessionStatus): boolean => ACTIVE_STATUSES.includes(status);

/**
 * `live_session.*` handlers (live-shopping plan §1.4 payloads, core `LiveOutboxEventSchema`).
 *
 * Unlike the other handlers, the session write of `provision_requested` does NOT go through
 * `ctx.tx`: it commits on its own (`prisma`), because the realtime event must be published after
 * the commit (subscribers re-read the session) and a pending input id may only be forgotten once
 * its id is durably stored. The handler is therefore at-least-once end to end and every step is
 * idempotent; a failure after the write is retried and replays from the stored state.
 */
export function liveSessionHandlers(
  deps: LiveSessionDeps,
): Record<LiveOutboxEventType, OutboxHandler> {
  return {
    'live_session.provision_requested': liveHandler('live_session.provision_requested', deps),
    'live_session.started': liveHandler('live_session.started', deps),
    'live_session.encoder_disconnected': liveHandler('live_session.encoder_disconnected', deps),
    'live_session.ended': liveHandler('live_session.ended', deps),
    'live_session.cancelled': liveHandler('live_session.cancelled', deps),
  };
}

/**
 * The stored payload is validated as the `eventType` branch of core's union (invalid → dead
 * letter). A provider error that a retry cannot fix (4xx, invalid id) dead-letters at once; every
 * other error — including a realtime event failing its own schema — is retried with backoff.
 */
function liveHandler(eventType: LiveOutboxEventType, deps: LiveSessionDeps): OutboxHandler {
  const schema = z
    .unknown()
    .transform((payload) => ({ eventType, payload }))
    .pipe(LiveOutboxEventSchema);
  return defineHandler(schema, async (event, ctx) => {
    try {
      await handleLiveSessionEvent(deps, event, ctx);
    } catch (error) {
      if (isStreamProviderError(error) && !error.retryable) {
        throw new PermanentError(`stream provider refused: ${error.message}`, { cause: error });
      }
      throw error;
    }
  });
}

async function handleLiveSessionEvent(
  deps: LiveSessionDeps,
  event: LiveOutboxEvent,
  ctx: HandlerContext,
): Promise<void> {
  const log = ctx.log.child({ liveSessionId: event.payload.liveSessionId });
  switch (event.eventType) {
    case 'live_session.provision_requested':
      return provision(deps, event.payload.liveSessionId, log);
    case 'live_session.started':
      // Placeholder for follower notifications (spec: future work).
      log.info({ vendorId: event.payload.vendorId }, 'live session started');
      return;
    case 'live_session.encoder_disconnected':
      return scheduleGraceJob(
        { graceQueue: deps.graceQueue, log },
        ctx.tx,
        event.payload.liveSessionId,
        new Date(event.payload.disconnectedAt),
      );
    case 'live_session.ended':
    case 'live_session.cancelled':
      return retire(deps, event.payload.liveInputId, log);
  }
}

/**
 * Creates the provider live input and stores its id, without leaking inputs:
 *
 * - The new id goes into the Redis SET `live:provision-pending:{id}` *before* the DB write, so if
 *   the DB write fails or the worker crashes, the retry adopts that input instead of creating a
 *   second one.
 * - Any pending id that did not end up stored (session cancelled/ended meanwhile, or a concurrent
 *   attempt stored another id) is retired, and only removed from the SET once retired. A failed
 *   retire rethrows, so the event retries the retire of that same id.
 *
 * Remaining window: a crash between `createLiveInput` returning and the SADD (see CLAUDE.md).
 */
async function provision(deps: LiveSessionDeps, liveSessionId: string, log: Logger): Promise<void> {
  const { redis, streamProvider } = deps;
  const pendingKey = liveKeys.provisionPending(liveSessionId);

  const session = await prisma.liveSession.findUnique({
    where: { id: liveSessionId },
    select: { status: true, liveInputId: true },
  });
  const pending = await redis.smembers(pendingKey);
  let storedId = session?.liveInputId ?? null;
  const shouldProvision = session !== null && isActive(session.status) && storedId === null;

  if (shouldProvision) {
    let candidate = pending[0];
    if (candidate === undefined) {
      ({ liveInputId: candidate } = await streamProvider.createLiveInput({ liveSessionId }));
      await redis
        .multi()
        .sadd(pendingKey, candidate)
        .expire(pendingKey, PROVISION_PENDING_TTL_SECONDS)
        .exec();
      pending.push(candidate);
    } else {
      log.info({ liveInputId: candidate }, 'adopting live input from an earlier attempt');
    }
    // Own commit (not ctx.tx) — see `liveSessionHandlers`.
    const { count } = await prisma.liveSession.updateMany({
      where: { id: liveSessionId, liveInputId: null, status: { in: ACTIVE_STATUSES } },
      data: { liveInputId: candidate },
    });
    if (count === 1) {
      storedId = candidate;
      log.info({ liveInputId: candidate }, 'live input provisioned');
    } else {
      const current = await prisma.liveSession.findUnique({
        where: { id: liveSessionId },
        select: { liveInputId: true },
      });
      storedId = current?.liveInputId ?? null;
    }
  } else if (!session) {
    log.warn('provision requested for unknown live session');
  } else if (!isActive(session.status)) {
    log.info({ status: session.status }, 'live session no longer active — skipping provision');
  }

  for (const liveInputId of pending) {
    if (liveInputId !== storedId) {
      await streamProvider.retireLiveInput(liveInputId); // throws → retried, id stays pending
      log.info({ liveInputId }, 'retired unused live input (lost provisioning race)');
    }
    await redis.srem(pendingKey, liveInputId);
  }

  if (storedId !== null && session !== null && isActive(session.status)) {
    // Also re-published on a replay (stored id, publish lost) — subscribers treat it idempotently.
    await publishLiveEvent(redis, { type: 'session.provisioned', sessionId: liveSessionId });
  }
}

async function retire(
  deps: LiveSessionDeps,
  liveInputId: string | null,
  log: Logger,
): Promise<void> {
  if (liveInputId === null) {
    log.info('no live input to retire');
    return;
  }
  await deps.streamProvider.retireLiveInput(liveInputId);
  log.info({ liveInputId }, 'live input retired');
}

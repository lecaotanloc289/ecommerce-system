import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { describeError, type Logger } from '../logger';
import { createGraceProcessor, type GraceJobData } from './grace';
import { GRACE_JOB_OPTIONS, LIVE_DISCONNECT_GRACE_QUEUE, WORKER_SETTINGS } from './grace-queue';

export interface LiveGraceConnections {
  /** BullMQ worker connection (`maxRetriesPerRequest: null`), shared with the job scheduler. */
  worker: Redis;
  /**
   * Connection the queue adds jobs on. `createLiveShopping` disables its offline queue: the
   * `live_session.encoder_disconnected` handler adds its job inside the event's DB transaction, so
   * during a Redis outage the add must fail at once (event retried with backoff). On the worker
   * connection the command would wait for Redis for ever — and with it the dispatcher.
   */
  producer: Redis;
  /** PUBLISH / key commands. */
  publish: Redis;
}

/**
 * The `live-disconnect-grace` BullMQ queue and its worker. The `live_session.encoder_disconnected`
 * handler adds one delayed job per disconnect (`queue`); the worker runs `endIfStillDisconnected`
 * when the grace period is over. Retries follow `GRACE_JOB_OPTIONS`; a job that exhausts them
 * stays in the failed set for 7 days (`retry-grace`).
 */
export class LiveGraceWorker {
  readonly queue: Queue<GraceJobData>;
  private worker: Worker<GraceJobData> | null = null;
  private closing: Promise<void> | null = null;

  constructor(
    private readonly connections: LiveGraceConnections,
    private readonly log: Logger,
    private readonly concurrency: number,
  ) {
    this.queue = new Queue<GraceJobData>(LIVE_DISCONNECT_GRACE_QUEUE, {
      connection: connections.producer,
      defaultJobOptions: GRACE_JOB_OPTIONS,
    });
    this.queue.on('error', (error) => {
      this.log.warn({ err: describeError(error) }, 'live grace queue error');
    });
  }

  start(): void {
    if (this.worker || this.closing) return;
    const worker = new Worker<GraceJobData>(
      LIVE_DISCONNECT_GRACE_QUEUE,
      createGraceProcessor({
        redis: this.connections.publish,
        graceQueue: this.queue,
        log: this.log,
      }),
      {
        connection: this.connections.worker,
        concurrency: this.concurrency,
        settings: WORKER_SETTINGS,
      },
    );
    worker.on('failed', (job, error) => {
      this.log.warn(
        { jobId: job?.id, attemptsMade: job?.attemptsMade, err: describeError(error) },
        'live grace job failed',
      );
    });
    worker.on('error', (error) => {
      this.log.error({ err: describeError(error) }, 'live grace worker error');
    });
    this.worker = worker;
    this.log.info({ concurrency: this.concurrency }, 'live grace worker started');
  }

  /**
   * Waits for the running grace jobs, then closes the queue (not the connections it was given).
   * Idempotent: concurrent calls share one close.
   */
  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.worker?.close();
      await this.queue.close();
    })();
    return this.closing;
  }
}

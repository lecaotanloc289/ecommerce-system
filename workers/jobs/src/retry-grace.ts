import { Queue } from 'bullmq';
import { z } from 'zod';
import { LIVE_DISCONNECT_GRACE_QUEUE } from './live/grace-queue';
import { createLogger, describeError } from './logger';
import { connectRedis } from './redis';

const EnvSchema = z.object({
  REDIS_URL: z.url(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
});

/**
 * Ops: give failed `live-disconnect-grace` jobs (kept 7 days) a fresh retry budget —
 * `node dist/retry-grace.js` for every failed job, `node dist/retry-grace.js <jobId>…` for
 * specific ones (`pnpm --filter @workers/jobs retry-grace`). Needs only `REDIS_URL`; the running
 * worker picks the jobs up. Outbox events have no BullMQ job: requeue those in SQL (CLAUDE.md
 * "Outbox dispatcher" rule 4).
 */
async function retryGrace(): Promise<void> {
  const env = EnvSchema.parse(process.env);
  const log = createLogger(env.LOG_LEVEL);
  const jobIds = process.argv.slice(2);
  const connection = await connectRedis(env.REDIS_URL);
  const queue = new Queue(LIVE_DISCONNECT_GRACE_QUEUE, { connection });
  try {
    const jobs =
      jobIds.length > 0
        ? await Promise.all(jobIds.map((id) => queue.getJob(id)))
        : await queue.getFailed(0, -1);
    let retried = 0;
    for (const job of jobs) {
      if (!job || (await job.getState()) !== 'failed') continue;
      await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
      retried += 1;
    }
    log.info({ queue: LIVE_DISCONNECT_GRACE_QUEUE, retried }, 'failed jobs moved back to wait');
  } finally {
    await queue.close();
    await connection.quit();
  }
}

retryGrace().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({ level: 'fatal', msg: 'retry-grace failed', err: describeError(error) })}\n`,
  );
  process.exit(1);
});

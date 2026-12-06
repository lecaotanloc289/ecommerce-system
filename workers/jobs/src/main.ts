import { prisma } from '@repo/db';
import { createSmtpMailer } from './email/mailer';
import { parseEnv } from './env';
import { createHandlers } from './handlers';
import { createJobs } from './jobs';
import { JobScheduler } from './jobs/scheduler';
import { createLiveShopping } from './live';
import { createLogger, describeError } from './logger';
import { OutboxDispatcher } from './outbox/dispatcher';
import { createProviders } from './payments/providers';
import { connectRedis } from './redis';

/** Upper bound for the stop after an unhandled rejection (= `kill_timeout` in `fly.toml`). */
const REJECTION_EXIT_MS = 90_000;

/**
 * Worker entry: validate env, wire dependencies, start the scheduled jobs and the live grace
 * worker, and run the outbox dispatcher until SIGTERM/SIGINT.
 */
async function main(): Promise<void> {
  const env = parseEnv(process.env);
  const log = createLogger(env.LOG_LEVEL);

  const redis = await connectRedis(env.REDIS_URL);
  const live = createLiveShopping(env, redis, log);
  log.info({ liveStreamProvider: env.LIVE_STREAM_PROVIDER }, 'live stream provider');
  const mailer = createSmtpMailer({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from: env.SMTP_FROM,
  });
  const providers = createProviders(env);
  log.info({ paymentProviders: Object.keys(providers) }, 'payment providers enabled');

  const dispatcher = new OutboxDispatcher(
    createHandlers({
      live: live.handlerDeps,
      mailer,
      providers,
      webOrigin: env.WEB_ORIGIN,
      adminOrigin: env.ADMIN_ORIGIN,
      apiPublicUrl: env.API_PUBLIC_URL,
    }),
    log,
    {
      batchSize: env.OUTBOX_BATCH_SIZE,
      concurrency: env.OUTBOX_CONCURRENCY,
      pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
    },
  );

  const jobs = createJobs(
    {
      batchSize: env.JOB_BATCH_SIZE,
      outboxRetentionDays: env.OUTBOX_RETENTION_DAYS,
      refunds: { providers, afterMinutes: env.REFUND_RECONCILE_AFTER_MINUTES },
      crm: {
        mailer,
        webOrigin: env.WEB_ORIGIN,
        apiPublicUrl: env.API_PUBLIC_URL,
        unsubscribeSecret: env.CRM_UNSUBSCRIBE_SECRET,
        emailEnabled: env.CRM_EMAIL_ENABLED,
      },
    },
    log,
  );
  const scheduler = new JobScheduler(
    redis,
    {
      'expire-unpaid-orders': {
        everyMs: env.JOB_EXPIRE_UNPAID_ORDERS_EVERY_MS,
        run: jobs['expire-unpaid-orders'],
      },
      'auto-complete-sub-orders': {
        everyMs: env.JOB_AUTO_COMPLETE_SUB_ORDERS_EVERY_MS,
        run: jobs['auto-complete-sub-orders'],
      },
      'release-payouts': {
        everyMs: env.JOB_RELEASE_PAYOUTS_EVERY_MS,
        run: jobs['release-payouts'],
      },
      'reconcile-pending-refunds': {
        everyMs: env.JOB_RECONCILE_PENDING_REFUNDS_EVERY_MS,
        run: jobs['reconcile-pending-refunds'],
      },
      'outbox-retention': {
        everyMs: env.JOB_OUTBOX_RETENTION_EVERY_MS,
        run: jobs['outbox-retention'],
      },
      'crm-start-campaigns': {
        everyMs: env.JOB_CRM_START_CAMPAIGNS_EVERY_MS,
        run: jobs['crm-start-campaigns'],
      },
      'crm-dispatch-messages': {
        everyMs: env.JOB_CRM_DISPATCH_MESSAGES_EVERY_MS,
        run: jobs['crm-dispatch-messages'],
      },
      'enforce-sub-order-sla': {
        everyMs: env.JOB_ENFORCE_SUB_ORDER_SLA_EVERY_MS,
        run: jobs['enforce-sub-order-sla'],
      },
    } satisfies Record<keyof typeof jobs, unknown>,
    log,
  );

  const shutdown = new AbortController();
  const stop = (): void => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    // In parallel with the dispatcher drain: the running job stops after its current row. A close
    // failure surfaces from the `await scheduler.close()` below — not as an unhandled rejection.
    scheduler.close().catch(() => undefined);
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      log.info({ signal }, 'shutting down after the in-flight batch / job row');
      stop();
    });
  }
  // A bug, but not one that should cost the in-flight batch: stop like on SIGTERM (claimed events
  // finish or are handed back) and exit 1, instead of Node's default crash, which leaves the
  // batch's claims leased for 5 min and prints an unstructured stack.
  // Unlike SIGTERM, nothing kills the process if that drain hangs (a stalled Redis blocks the
  // BullMQ close for ever): exit anyway after the same budget as `fly.toml` `kill_timeout`, so Fly
  // restarts the worker instead of leaving it up with the dispatcher stopped. Unref'd: a drain
  // that finishes exits at once.
  let forcedExit: NodeJS.Timeout | null = null;
  process.on('unhandledRejection', (reason) => {
    log.fatal({ err: describeError(reason) }, 'unhandled promise rejection: shutting down');
    process.exitCode = 1;
    stop();
    forcedExit ??= setTimeout(() => {
      log.error({ afterMs: REJECTION_EXIT_MS }, 'shutdown did not finish in time: exiting');
      process.exit(1);
    }, REJECTION_EXIT_MS).unref();
  });

  try {
    await scheduler.start();
    live.start();
    await dispatcher.run(shutdown.signal);
  } finally {
    await scheduler.close(); // idempotent; waits for the running job (stopped between rows)
    // After the dispatcher drain: an in-flight live handler may still add a grace job.
    await live.close();
    mailer.close();
    await redis.quit();
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  // The logger may not exist yet (invalid env): write one JSON line to stderr ourselves.
  process.stderr.write(
    `${JSON.stringify({ level: 'fatal', msg: 'worker crashed', err: describeError(error) })}\n`,
  );
  process.exit(1);
});

import { z } from 'zod';

/** Blank env values (`KEY=` in a .env file) count as unset. */
const optional = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === '' ? undefined : value));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DATABASE_URL: z.url(),
  /** BullMQ connection — verified at boot; T3.2 hangs its repeatable jobs on it. */
  REDIS_URL: z.url(),

  /** Storefront origin: Stripe success/cancel URL and order links in emails. */
  WEB_ORIGIN: z.url().default('http://localhost:3000'),
  /** Admin/vendor portal origin: link in vendor emails. */
  ADMIN_ORIGIN: z.url().default('http://localhost:5173'),
  /** Public API origin: VNPay return URL = `${API_PUBLIC_URL}/v1/payments/return/vnpay`. */
  API_PUBLIC_URL: z.url().default('http://localhost:3001'),

  SMTP_HOST: z.string().min(1).default('localhost'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(1025),
  SMTP_USER: optional,
  SMTP_PASS: optional,
  SMTP_FROM: z.string().min(1).default('Elma <no-reply@elma.local>'),

  // A provider whose credentials are missing is disabled (its payment.requested events
  // dead-letter with a clear error); the worker still boots.
  VNPAY_TMN_CODE: optional,
  VNPAY_HASH_SECRET: optional,
  VNPAY_PAY_URL: optional.pipe(z.url().optional()),
  VNPAY_API_URL: optional.pipe(z.url().optional()),
  STRIPE_SECRET_KEY: optional,
  STRIPE_WEBHOOK_SECRET: optional,

  /**
   * Live shopping (`live_session.*` handlers): `fake` = in-memory provider, refused in production;
   * `cloudflare` needs the three CLOUDFLARE_STREAM_* keys. Same values as the API's.
   */
  LIVE_STREAM_PROVIDER: optional.pipe(z.enum(['fake', 'cloudflare']).default('fake')),
  CLOUDFLARE_STREAM_ACCOUNT_ID: optional,
  CLOUDFLARE_STREAM_API_TOKEN: optional,
  CLOUDFLARE_STREAM_CUSTOMER_CODE: optional,

  /**
   * HMAC key of the per-(customer, shop) CRM unsubscribe tokens — must equal the API's value
   * (server `CRM_UNSUBSCRIBE_SECRET`): the worker derives the same token for the email links.
   */
  CRM_UNSUBSCRIBE_SECRET: z.string().min(32),
  /**
   * Send CRM messages by email too (else in-app only). Default `false`; may be turned on — the
   * storefront `/{locale}/unsubscribe` page linked from every CRM email (legal opt-out path) exists.
   */
  CRM_EMAIL_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(1000),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  /** Events handled in parallel; each holds one DB connection (keep below `connection_limit`). */
  OUTBOX_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),

  // Scheduled jobs (BullMQ repeatable, see CLAUDE.md "Scheduled jobs"): repeat intervals.
  JOB_EXPIRE_UNPAID_ORDERS_EVERY_MS: z.coerce.number().int().min(1000).default(60_000),
  JOB_AUTO_COMPLETE_SUB_ORDERS_EVERY_MS: z.coerce.number().int().min(1000).default(3_600_000),
  JOB_RELEASE_PAYOUTS_EVERY_MS: z.coerce.number().int().min(1000).default(3_600_000),
  JOB_RECONCILE_PENDING_REFUNDS_EVERY_MS: z.coerce.number().int().min(1000).default(600_000),
  /** A Refund is looked up at its provider once it has been PENDING this many minutes (0 = at once). */
  REFUND_RECONCILE_AFTER_MINUTES: z.coerce.number().int().min(0).default(15),
  JOB_OUTBOX_RETENTION_EVERY_MS: z.coerce.number().int().min(1000).default(86_400_000),
  JOB_CRM_START_CAMPAIGNS_EVERY_MS: z.coerce.number().int().min(1000).default(60_000),
  JOB_CRM_DISPATCH_MESSAGES_EVERY_MS: z.coerce.number().int().min(1000).default(60_000),
  /** `enforce-sub-order-sla` (T11.2, G5): refund / remind / auto-deliver on the SLA windows. */
  JOB_ENFORCE_SUB_ORDER_SLA_EVERY_MS: z.coerce.number().int().min(1000).default(600_000),
  /** Rows read per keyset page by a job (each row still gets its own transaction). */
  JOB_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  /** Processed outbox rows older than this many days are deleted (dead letters never are). */
  OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
});

export type Env = z.infer<typeof EnvSchema>;

/** Live-shopping rules that span several keys (mirrors the API's env checks). */
function liveEnvIssues(env: Env): string[] {
  if (env.LIVE_STREAM_PROVIDER === 'fake') {
    return env.NODE_ENV === 'production'
      ? ['  - LIVE_STREAM_PROVIDER: the fake stream provider is not allowed in production']
      : [];
  }
  return (
    [
      'CLOUDFLARE_STREAM_ACCOUNT_ID',
      'CLOUDFLARE_STREAM_API_TOKEN',
      'CLOUDFLARE_STREAM_CUSTOMER_CODE',
    ] as const
  )
    .filter((key) => env[key] === undefined)
    .map((key) => `  - ${key}: required when LIVE_STREAM_PROVIDER=cloudflare`);
}

/** Parses the environment; throws one error listing every missing/invalid key. */
export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid worker environment:\n${issues.join('\n')}`);
  }
  if (
    result.data.NODE_ENV === 'production' &&
    result.data.CRM_UNSUBSCRIBE_SECRET.startsWith('change-me')
  ) {
    throw new Error(
      'Invalid worker environment:\n  - CRM_UNSUBSCRIBE_SECRET: placeholder not allowed in production',
    );
  }
  const liveIssues = liveEnvIssues(result.data);
  if (liveIssues.length > 0) {
    throw new Error(`Invalid worker environment:\n${liveIssues.join('\n')}`);
  }
  if (result.data.SMTP_USER !== undefined && result.data.SMTP_PASS === undefined) {
    throw new Error('Invalid worker environment:\n  - SMTP_PASS: required when SMTP_USER is set');
  }
  return result.data;
}

# workers/jobs — background worker (`@workers/jobs`)

Runs every side effect outside the request thread (Golden Rule #9, roadmap D2/D10): the outbox
dispatcher and its handlers (provider payment sessions, zero-amount confirmation, provider refunds,
transactional email, vendor CRM scheduling) and the scheduled jobs (payment expiry, auto-complete,
payouts, reconciliation of PENDING refunds, outbox retention, CRM campaigns + message sending). No
HTTP server.
Read the root `CLAUDE.md` first. Depends only on `@repo/db`, `@repo/core`, `@repo/payments`,
`@repo/i18n` — never on `server/` or `apps/*`; it talks to the API only through the DB.

## Layout

| Path                                | What                                                                                                                                                                                                                                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`                       | Entry: env → logger → Redis ping → mailer + providers → job scheduler + dispatcher loop; SIGTERM/SIGINT stop                                                                                                                                                         |
| `src/run-job.ts`                    | One-off job run without Redis: `node dist/run-job.js <job-name>` (E2E, operators)                                                                                                                                                                                    |
| `src/env.ts`                        | Zod env (`parseEnv`); invalid → one error listing every key, exit 1                                                                                                                                                                                                  |
| `src/logger.ts`                     | pino JSON logger + `describeError` (one line, emails replaced by `[email]`, ≤ 1000 chars)                                                                                                                                                                            |
| `src/redis.ts`                      | ioredis connection for BullMQ (`maxRetriesPerRequest: null`), pinged at boot                                                                                                                                                                                         |
| `src/outbox/dispatcher.ts`          | `OutboxDispatcher` (claim / process / backoff / dead-letter), `DEAD_LETTER_AT`                                                                                                                                                                                       |
| `src/outbox/handler.ts`             | `defineHandler(schema, fn, { secretKeys? })`, `HandlerContext { tx, log, event }`                                                                                                                                                                                    |
| `src/outbox/errors.ts`              | `PermanentError` — dead-letter now, no retry                                                                                                                                                                                                                         |
| `src/handlers/index.ts`             | `createHandlers(deps)` — the handler table = the event types this worker claims                                                                                                                                                                                      |
| `src/handlers/payment-requested.ts` | `payment.requested` → `PaymentProvider.createSession`, or the zero-amount confirmation                                                                                                                                                                               |
| `src/handlers/refund-requested.ts`  | `refund.requested` → `PaymentProvider.refund`, Refund / Payment outcome                                                                                                                                                                                              |
| `src/handlers/notifications.ts`     | email handlers                                                                                                                                                                                                                                                       |
| `src/handlers/crm.ts`               | CRM handlers (`sub-order.completed`, `crm.campaign.scheduled`), the CRM part of `sub-order.delivered`, `fanOut`                                                                                                                                                      |
| `src/crm/`                          | Vendor CRM domain: `scheduleAutomationMessages`, `startCampaign` / `finishSentCampaigns`, `dispatchMessage`, consent mirror                                                                                                                                          |
| `src/domain/`                       | Mirrors of the API's order writers (no `server/` import): `lockOrder`, `commitStock`, ledger groups, `confirmZeroAmountPayment` (also queues Zalo ORDER_PAID). Every `SubOrder.status` write here calls `@repo/db` `queueZaloStatusMessages` in the same transaction |
| `src/jobs/`                         | Scheduled jobs (`index.ts` `JOB_NAMES` / `createJobs`), `run.ts` keyset walker, `scheduler.ts` BullMQ `JobScheduler`                                                                                                                                                 |
| `src/email/mailer.ts`               | `Mailer` interface + nodemailer SMTP implementation                                                                                                                                                                                                                  |
| `src/email/templates.ts`            | Pure renderers → `{ subject, text, html }`, all text from `@repo/i18n` `email.*`                                                                                                                                                                                     |
| `src/email/crm-templates.ts`        | `renderCrmEmail`: shop text + actions + unsubscribe footer (`@repo/i18n` `crm.email.*`)                                                                                                                                                                              |
| `src/payments/providers.ts`         | Builds VNPay / Stripe from env; missing credentials → provider absent (disabled)                                                                                                                                                                                     |
| `src/payments/provider-errors.ts`   | `PERMANENT_PROVIDER_ERRORS` — adapter error codes that dead-letter (session + refund handlers)                                                                                                                                                                       |

## Outbox dispatcher — semantics

**Design choice:** handlers run **in-process from the dispatcher**, one DB transaction per event —
not "poll → enqueue BullMQ job → mark processed". Reason: the outbox row already has `attempts`,
`last_error` and `next_attempt_at`, so retry state lives next to the event; a handler's DB writes
commit atomically with the "processed" mark (exactly-once for DB effects); and there is no second
queue whose state can diverge from the table. BullMQ is used only for the repeatable jobs
("Scheduled jobs" below).

1. **Claim** (single autocommit `UPDATE … FROM (SELECT … FOR UPDATE SKIP LOCKED) RETURNING`):
   `processed_at IS NULL AND next_attempt_at <= now AND event_type = ANY(<registered types>)`,
   oldest `created_at` first, `LIMIT OUTBOX_BATCH_SIZE`; sets `attempts = attempts + 1` and
   `next_attempt_at = now + lease (5 min)`. Other dispatchers skip locked rows and no longer see
   claimed ones as due.
2. **Process** each claimed event (`OUTBOX_CONCURRENCY` in parallel) in its own interactive
   transaction (timeout 60 s): `SELECT … WHERE id = ? AND processed_at IS NULL AND attempts =
<claimed> FOR UPDATE SKIP LOCKED` — no row means another dispatcher re-claimed it after the
   lease expired, so skip. The row lock is held while the handler runs, so **two dispatchers never
   handle the same event concurrently**. The handler runs inside `SAVEPOINT`; success →
   `processed_at = now` in the same transaction.
3. **Failure** → `ROLLBACK TO SAVEPOINT` (handler writes discarded), `last_error` (scrubbed),
   `next_attempt_at = now + backoff(attempt)` — 5 s, 10 s, 20 s, … capped at 1 h.
4. **Dead-letter** after attempt 10, or at once for a `PermanentError` (invalid payload, provider
   refused, provider not configured, referenced row missing): `processed_at` stays NULL,
   `next_attempt_at = 9999-12-31` (`DEAD_LETTER_AT`; not `infinity` so Prisma can read it),
   logged at `error`. Find them: `SELECT id, event_type, attempts, last_error FROM outbox_events
WHERE processed_at IS NULL AND next_attempt_at = '9999-12-31'`. Requeue: `UPDATE outbox_events
SET attempts = 0, next_attempt_at = now() AT TIME ZONE 'UTC' WHERE id = '…'`.
5. **Crash / transaction timeout** mid-handler: nothing but `last_error = 'transaction failed: …'`
   is recorded (best effort), the claim's lease delays the retry by 5 min and the attempt still
   counts — so a poison event that kills the process is dead-lettered too (a claimed `attempts`
   above the max is dead-lettered without running).
6. **Event types without a handler are never touched.** This is the platform's main outbox
   worker; other modules fold their handlers in here (vendor CRM did — see "CRM" below). Exception:
   live-shopping `live_session.*` is owned by `workers/outbox` (`@workers/outbox`), which likewise claims
   only its own types — never register a `live_session.*` handler here. Every event type has exactly
   one owning worker, or both dispatchers would claim the same rows. One handler per type: several consumers of a type are combined with
   `fanOut` (`src/handlers/crm.ts`), DB-only consumers first, email last. Until a
   type is registered, its rows keep `attempts = 0`, `processed_at` NULL and their
   `next_attempt_at`, and they cannot starve a batch (the claim filters by type). The handler
   table (`createHandlers`) is the single source of the claimed types. A payload that fails its
   schema for a **registered** type is dead-lettered.
7. **Shutdown** (SIGTERM): stop claiming, finish in-flight events, hand claimed-but-unstarted ones
   back (`attempts - 1`, due now). `fly.toml` `kill_timeout = 90s`.

Delivery is **at-least-once** for effects outside the DB (email, provider session) and
exactly-once for writes through `ctx.tx`. Handlers must be idempotent: re-read current state, act
only if still needed. Per-event ordering is not guaranteed (events of one order may run in
parallel) — handlers re-read state rather than relying on order.

**Sizing:** each in-flight event holds a DB connection for the handler's duration (incl. SMTP /
Stripe calls). Keep `OUTBOX_CONCURRENCY` (default 2) below Prisma's pool (`connection_limit` in
`DATABASE_URL`; default `2 × CPUs + 1`). A claimed batch must finish within the 5-min lease — with
slow handlers lower `OUTBOX_BATCH_SIZE`; overrun is safe (re-claimed events are skipped here) but
burns attempts. External calls must finish well inside the 60 s transaction: the Stripe client is
built with a 15 s timeout and 1 network retry (`src/payments/providers.ts`); VNPay
`createSession` is local signing and its merchant API calls (refund, `querydr`) are aborted after
15 s (→ `payment.error.provider-unavailable`); SMTP has 10/10/20 s connection/greeting/socket timeouts.

**Time:** the columns are `timestamp(3)` without time zone holding UTC (what Prisma writes), so
every SQL "now" in the dispatcher is `now() AT TIME ZONE 'UTC'` — correct whatever the session
`TimeZone` is. Due-ness uses the DB clock while the API's Prisma client fills
`next_attempt_at @default(now())` from its own clock; app/DB skew only delays events by that skew.

## Handlers (`OUTBOX_EVENT_SCHEMAS` in `@repo/core/schemas/outbox`)

| Event                                                                                                 | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment.requested {orderId, paymentId, provider, attemptNo}`                                         | Load Payment (row's provider is authoritative). Not PENDING or already has `redirectUrl` → no-op. **Amount 0** (free order; providers reject 0) → zero-amount confirmation, see below. Provider not configured → dead-letter. Else `createSession({ amount, returnUrl, ipAddr: clientIp ?? '127.0.0.1', locale: customer primaryLocale, description: i18n })` then `UPDATE payments SET redirect_url, expires_at, provider_ref WHERE id AND status = 'PENDING'` (0 rows = attempt failed meanwhile → session discarded). `payment.error.provider-unavailable` / unknown errors → retry; `common.error.validation-failed`, `money.error.currency-mismatch`, `money.error.invalid-operand`, `payment.error.amount-mismatch` → dead-letter. VNPay return URL `${API_PUBLIC_URL}/v1/payments/return/vnpay`; Stripe `${WEB_ORIGIN}/{locale}/order/success?orderId=`. |
| `order.created`                                                                                       | Customer email "order received" + total + payment deadline; skipped if the order is no longer AWAITING_PAYMENT                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `order.paid`, `order.cancelled` (reason)                                                              | Customer email                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `refund.requested {refundId, orderId, subOrderId}`                                                    | Provider refund — see "Refund handler" below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `sub-order.shipped {orderId, subOrderId, customerId}`                                                 | Customer email: vendor name, carrier + tracking number                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `sub-order.delivered {orderId, subOrderId, customerId}`                                               | `fanOut`: CRM first — `scheduleAutomationMessages(…, 'delivered')` (THANK_YOU / REVIEW_REQUEST rows, see "CRM") — then the customer email: vendor marked it delivered — confirm receipt on the order page, or contact us before it auto-completes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sub-order.completed {orderId, subOrderId, vendorId}`                                                 | CRM: ids must match the sub-order (else dead-letter); `scheduleAutomationMessages(…, 'completed')` — REORDER_REMINDER, plus THANK_YOU / REVIEW_REQUEST when receipt was confirmed straight from SHIPPED (no `sub-order.delivered`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `crm.campaign.scheduled {campaignId, vendorId}`                                                       | CRM: campaign must belong to the vendor (else dead-letter); `startCampaign` when due — the API sets the row's `next_attempt_at` to the send time; not due / no longer SCHEDULED → no-op (`crm-start-campaigns` is the backstop)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `payout.released {subOrderId, vendorId}`                                                              | Vendor owner email with the amount credited = the payout's `VENDOR_WALLET` / `PAYOUT_OUT` ledger entry of that sub-order (no entry, i.e. net 0 → email skipped)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `vendor.application.approved {applicationId, vendorId, userId}` / `.rejected {applicationId, userId}` | Applicant email (+ `rejectReason`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `vendor.invitation.created {invitationId, vendorId, email, token}`                                    | Email to the invitation's address with `ADMIN_ORIGIN/invite?token=`. Token must hash to the stored `token_hash` (else dead-letter); revoked / accepted / expired → skipped. Declared `secretKeys: ['token']`: the dispatcher strips `token` from the stored payload when the event is processed **or** dead-lettered (kept only while retries need it). Never log payloads. Invitee locale = matching user's, else `vi`.                                                                                                                                                                                                                                                                                                                                                                                                                                        |

- **Zero-amount confirmation** (`src/domain/zero-amount.ts`, mirror of the API's
  `confirmZeroAmount` → `markOrderPaid`, server CLAUDE.md "Payments → Zero amount"), inside the
  event's `ctx.tx`: lock the order row, then the payment row; only a PENDING payment of 0 on an
  AWAITING_PAYMENT order (else nothing written); payment CONFIRMED, `providerTxnId` = paymentId,
  `rawPayload {zeroAmount: true}`; if every sub-order is AWAITING_PAYMENT: other PENDING attempts
  → FAILED, sub-orders → PAID (count must match), stock `on_hand -= qty, reserved -= qty` in
  variant-id order (guard failure → clamp at 0 + error log), escrow IN only for `paid_i > 0`
  (none for a consistent free order), `orders.status = deriveOrderStatus` (PAID), outbox
  `order.paid`. A sub-order not AWAITING_PAYMENT → payment CONFIRMED + error log (manual review),
  as the API.
- **Refund handler** (`src/handlers/refund-requested.ts`, contract in server CLAUDE.md "Refunds"):
  Refund not PENDING, or PENDING with a `providerRefundId` (provider said PENDING earlier) →
  no-op. Payment without `providerTxnId` or provider not configured → dead-letter. Calls
  `provider.refund({ refundId (idempotency id), paymentId, providerTxnId, providerRef, amount =
Refund.amount, paymentAmount = Payment.amount, reason, initiatedBy = requestedById })` before
  taking any lock. **SUCCEEDED** → lock the order row, Refund SUCCEEDED + `providerRefundId`
  `WHERE status = 'PENDING'`; Payment CONFIRMED → REFUNDED only when every sub-order of the order
  is REFUNDED or CANCELLED (late-payment refunds) and Σ SUCCEEDED refunds of the payment ≥ its
  amount (the order lock lets parallel sibling refunds see each other). **FAILED** → Refund FAILED
  (+ `providerRefundId`), `error` log = ops alert; ledger and sub-order untouched (the API already
  moved the money to `CUSTOMER`). Recovery: a PLATFORM_ADMIN calls `POST /v1/platform/refunds/:id/retry`
  (admin console "Retry refund"), which inserts a new PENDING Refund (new id = new provider
  idempotency id) + `refund.requested` — this handler then runs again for it, ledger untouched. **PENDING** (async at the
  provider) → stays PENDING with `providerRefundId`, `warn` log; PENDING **without** a provider
  reference (VNPay code 94 = duplicate request id, e.g. a redelivery after the first call's commit
  was lost — the money may already be back) → stays PENDING, `error` log "possible duplicate
  request". **A refund left PENDING is settled automatically** (decision H5): by the
  `reconcile-pending-refunds` job below (`PaymentProvider.lookupRefund`) or, for Stripe, by the
  API's refund webhook (server CLAUDE.md "Refunds") — whichever sees the outcome first; both
  write `WHERE status = 'PENDING'` under the order lock.
  `payment.error.provider-unavailable` / unknown → retry; `common.error.validation-failed`,
  `money.error.*`, `payment.error.amount-mismatch` → dead-letter. **A dead-lettered refund keeps
  the Refund PENDING**, which blocks a new Refund for that sub-order (partial unique index) and its
  payout: fix the cause (e.g. configure the provider) and requeue the outbox row (dispatcher rule
  4), or, if the provider can never do it (no `providerTxnId`), refund outside the platform and set
  the Refund FAILED/SUCCEEDED by hand. (The reconcile job also looks a dead-lettered refund up: if
  the provider did receive it, it is settled; if not, it logs "provider has no record".)
- **Email:** recipient = `User.email` re-read from the DB, locale = `User.primaryLocale`. A user
  without email (Facebook-only sign-in) → skipped, event processed, logged at info with the user id.
  Templates: subject + text + simple HTML (all interpolated text HTML-escaped), money via
  `formatMoney`, dates via `formatDateTime` (Asia/Ho_Chi_Minh). Order links:
  `${WEB_ORIGIN}/{locale}/order/track?orderId=`; vendor links: `ADMIN_ORIGIN`.
- **PII:** log ids only. `describeError` replaces email addresses in `last_error` / logs (SMTP
  rejections echo the recipient). pino `redact` covers `email` / `to` / `redirectUrl` as a net.

## Adding a handler (e.g. a new `vendor.*` event)

1. Payload schema (ids only, unless a secret is unavoidable) in `@repo/core/schemas/outbox` and its
   entry in `OUTBOX_EVENT_SCHEMAS`. The emitter (API) writes the row in its business transaction.
   Until step 3 ships, those rows simply wait — this worker never claims a type it cannot handle.
   Check first that no other worker owns the type (`workers/outbox` owns `live_session.*`).
2. A module under `src/handlers/` (one file per domain, e.g. `crm.ts`, `notifications.ts`) exporting
   `xxxHandlers(deps)` that returns `{ 'event.type': defineHandler(OUTBOX_EVENT_SCHEMAS['event.type'],
async (payload, ctx) => { … }) }`. Rules: re-read state through `ctx.tx` and write through it
   (atomic with the "processed" mark); be idempotent (redelivery happens); throw `PermanentError`
   for input a retry cannot fix, anything else is retried with backoff; external calls need their
   own timeout well under 60 s; log ids only. Secrets in the payload → `defineHandler(schema, fn,
{ secretKeys: ['token'] })` so they are stripped when the event is done.
3. Spread it into `createHandlers` (`src/handlers/index.ts`) — that table is the list of claimed
   event types — and extend `HandlerDeps` / `main.ts` wiring and `src/env.ts` for new config.
4. Tests in `test/` with `insertEvent(type, payload)` + `dispatcher.pollOnce()` (see the existing
   files), then update the Handlers table above.

## Scheduled jobs (`src/jobs/`, T3.2)

`JobScheduler` (`scheduler.ts`): one BullMQ queue `scheduled-jobs` on the `connectRedis()`
connection, one `upsertJobScheduler(<job name>, { every })` per job — the fixed scheduler id means
every worker machine upserts the same schedule (no duplicates) and each produced job goes to one
worker (BullMQ job lock). Worker `concurrency: 1`; started in `main.ts` before the dispatcher loop,
`close()` (called on SIGTERM in parallel with the dispatcher drain) aborts the running job's
`AbortSignal` — it stops after its current row — and waits for it. A failed run is logged
(`scheduled job failed`) and
simply runs again at the next interval; completed/failed job records are capped (100 / 500).
Across machines a slow run may overlap the next one — every job is safe under concurrency (order
row lock first + re-check under the lock + conditional `UPDATE … WHERE <from state>`), proven by
tests that run jobs twice in parallel.

Every job walks due rows by keyset pages of `JOB_BATCH_SIZE` (`run.ts` `forEachCandidate`), **one
transaction per row** (15 s timeout); a row that throws is logged and retried next run; a run
visits each row once, so it always ends. All "now" comparisons use the DB clock
(`now() AT TIME ZONE 'UTC'`, like the dispatcher); timestamps written by jobs use the DB clock
read under the order lock. Tunables come from `PlatformSettings` (oldest row, like the API),
re-read each run; no settings row → the run fails.

| Job (scheduler id)          | Default every | Selects                                                                                                                                                                                         | Per row (after locking the ORDER row first)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expire-unpaid-orders`      | 1 min         | orders AWAITING_PAYMENT with `payment_deadline_at < now`                                                                                                                                        | The API's `cancelOrder` contract with reason `PAYMENT_EXPIRED` (server `order-cancellation.ts`): re-check AWAITING_PAYMENT + overdue + every sub-order AWAITING_PAYMENT (else skip, nothing written); sub-orders CANCELLED + `cancelledAt` `WHERE status = 'AWAITING_PAYMENT'` (count mismatch → rollback); release `stock_reserved` in variant-id order (clamped at 0); delete CouponRedemptions; PENDING payments → FAILED; `deriveOrderStatus`; outbox `order.cancelled`; Zalo ORDER_CANCELLED messages (`queueZaloStatusMessages` from `@repo/db`, roadmap D16). A payment confirmed later goes to the API's late-payment refund path.                                                                                                                                                                                       |
| `auto-complete-sub-orders`  | 1 h           | sub-orders DELIVERED with `delivered_at + refundWindowDays <= now`                                                                                                                              | Mirror of `transitionSubOrder(…, COMPLETED, SYSTEM)`: re-check status + window, `assertTransition('DELIVERED','COMPLETED','SYSTEM')`, `UPDATE … WHERE status = 'DELIVERED'` + `completedAt`, `deriveOrderStatus`, outbox `sub-order.completed {orderId, subOrderId, vendorId}` (not handled here — waits for CRM), Zalo ORDER_COMPLETED (+ AFTER_DELIVERY) messages (`queueZaloStatusMessages`).                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `release-payouts`           | 1 h           | sub-orders COMPLETED, `payout_released_at IS NULL`, `completed_at + holdPeriodDays <= now`, no Refund PENDING/SUCCEEDED                                                                         | Re-check all of it under the lock (a concurrent run → skip); wallet must exist in the sub-order currency (else skip + `error` log, every run, until fixed by hand — the API now prevents this: products / shipping methods must be priced in the wallet currency and checkout re-checks it, so only legacy rows can hit it); `payoutReleasedAt = now` `WHERE … IS NULL AND status = 'COMPLETED'`; one ledger group `PAYOUT_OUT` from `computePayoutPostings` (`subOrderPaid` / `subOrderNet` from `@repo/core`): `PLATFORM_ESCROW −paid`, `VENDOR_WALLET +net` (with `vendorId`), `PLATFORM_REVENUE +(commission − platformDiscount)` (may be negative), zero postings dropped, `assertZeroSum`; `UPDATE wallets SET balance_amount = balance_amount + net` (currency-guarded); outbox `payout.released {subOrderId, vendorId}`. |
| `reconcile-pending-refunds` | 10 min        | refunds PENDING with `created_at <= now − REFUND_RECONCILE_AFTER_MINUTES` whose `refund.requested` event is not pending / retrying (processed or dead-lettered — a live event is the handler's) | See "Reconciling PENDING refunds" below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `outbox-retention`          | 1 day         | —                                                                                                                                                                                               | `DELETE` processed outbox rows with `processed_at < now − OUTBOX_RETENTION_DAYS` in batches of `JOB_BATCH_SIZE`. Unprocessed rows (pending, retrying, dead-lettered — `processed_at` NULL) are never deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `crm-start-campaigns`       | 1 min         | campaigns SCHEDULED with `scheduled_at <= now`                                                                                                                                                  | `startCampaign` in its own 60 s transaction (usually already started by the `crm.campaign.scheduled` handler → skipped), then `finishSentCampaigns`. See "CRM"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `crm-dispatch-messages`     | 1 min         | ≤ 200 `crm_messages` SCHEDULED with `scheduled_for <= now` (partial index `crm_messages_due_idx`)                                                                                               | `dispatchMessage` in its own 15 s transaction (SENT / SKIPPED), email sent after the commit; a failure → `attempts + 1`, `lastError`, retried after 5 min · 2^(n−1) (≤ 6 h, DB clock), FAILED at the 5th failure; then `finishSentCampaigns`. See "CRM"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

**Reconciling PENDING refunds** (`reconcile-pending-refunds.ts`, decision H5; the job is the
exception to "lock first": the provider is asked before any lock is taken). Per refund:

1. Read it without a lock; no longer PENDING → skipped. Provider not configured (`warn`) or payment
   without `providerTxnId` (`error`) → skipped, nothing to ask.
2. `provider.lookupRefund({ refundId, providerRefundId, paymentId, providerTxnId, providerRef,
amount })` outside any transaction (VNPay `querydr`, Stripe `refunds.retrieve` / list by
   `metadata.refundId`; both capped at 15 s in `src/payments/providers.ts`).
   `payment.error.provider-unavailable` / unknown errors → the row counts as `failed` and is asked
   again next run; an error a retry cannot fix (`PERMANENT_PROVIDER_ERRORS`) → `error` log, skipped.
3. **PENDING** at the provider → stays PENDING. A newly learned `providerRefundId` is stored only
   from an `exact` answer (Stripe): a VNPay answer matched by payment + amount may be a sibling
   refund's, and a stored id makes the `refund.requested` handler skip the provider call when the
   event is requeued.
   **NOT_FOUND** → stays PENDING + `error` log "provider has no record": the request never arrived —
   requeue its dead-lettered `refund.requested` row or settle it by hand. The job never guesses FAILED.
4. **SUCCEEDED / FAILED** → one transaction: lock the ORDER row, then — when the answer is not
   `exact` (VNPay matches by payment + amount) — refuse it if another refund of the same payment has
   the same amount (sibling sub-orders with equal `paid_i`, or a retry of a FAILED refund): `error`
   log "cannot be attributed", skipped, settle it by hand. Otherwise `UPDATE refunds SET status,
provider_refund_id WHERE status = 'PENDING'` (0 rows = the handler / the webhook settled it
   meanwhile → skipped). SUCCEEDED also runs the handler's `markPaymentRefundedIfComplete` (Payment
   → REFUNDED under the same rule); FAILED logs at `error` (ops alert) and is retried by an admin
   (`POST /v1/platform/refunds/:id/retry`).

The ledger is never touched (D12: the API moved the money when it created the refund), nor the
sub-order / order status. `REFUND_RECONCILE_AFTER_MINUTES=0` makes every PENDING refund due at once
(E2E / ops: `run-job reconcile-pending-refunds`).

**Driving time (E2E / ops):** there is no fake clock — move the data instead: back-date
`orders.payment_deadline_at`, `sub_orders.delivered_at` / `completed_at` (UTC, e.g. `now() AT TIME
ZONE 'UTC' - interval '8 days'`), or lower `platform_settings.hold_period_days` /
`refund_window_days` (0 = due at once). Then run the job on demand: `pnpm --filter @workers/jobs
run-job <job-name>` (`node dist/run-job.js <job-name>`: runs once against `DATABASE_URL`, no Redis
or BullMQ, exit 1 if a row failed; safe next to the scheduled worker), or set
`JOB_*_EVERY_MS=1000` on the worker. Each run logs a summary `{candidates, done, skipped, failed}`.

## CRM (vendor CRM, `src/crm/`)

Plan + decisions C1–C13: `docs/superpowers/plans/2026-11-23-vendor-crm.md` (K5). The API (`server/src/crm`,
`server/src/crm-consent`) writes automations, campaigns, consent; this worker turns them into messages.
Every message is a durable `crm_messages` row (C9) — no BullMQ delays.

- **Scheduling (`automations.ts`):** `sub-order.delivered` → THANK_YOU + REVIEW_REQUEST; `sub-order.completed` →
  REORDER_REMINDER, plus the two service ones ONLY for a sub-order that never went through DELIVERED
  (confirm-received from SHIPPED: `deliveredAt` null or equal to `completedAt`) — an automation enabled after
  delivery must not fire when the order auto-completes days later. Only automations `isEnabled` now get a row:
  `scheduledFor` = `deliveredAt` (fallback `completedAt`) or `completedAt` (reminder) + `delayDays`, channels
  `[IN_APP, EMAIL]`. Sub-order not DELIVERED / COMPLETED → nothing. Unique `(automation_kind, sub_order_id)` +
  `skipDuplicates` → replays are no-ops. The backlog of `sub-order.completed` rows from before this handler is
  processed on deploy; anything already more than `CRM_STALE_AFTER_DAYS` (3) past due is skipped STALE.
- **Campaigns (`campaigns.ts`):** `startCampaign` locks the campaign row (`FOR UPDATE`, same lock as the API's
  update / schedule / cancel), requires SCHEDULED + `scheduledAt ≤ now` (DB clock), vendor ACTIVE and the coupon
  still valid (else CANCELLED, `cancelReason` `vendor-inactive` / `coupon-invalid` / `audience-invalid`), resolves
  the audience NOW with `@repo/db` `crmAudienceIds` (the same SQL the API previews with), sets SENDING +
  `startedAt` + `recipientCount` and inserts one MARKETING message per recipient (batches of 500, unique
  `(campaign_id, user_id)`). `finishSentCampaigns` moves SENDING campaigns without SCHEDULED messages to SENT
  (`completedAt`) — so SENDING = "messages still going out"; an empty audience ends SENT with 0 recipients.
  Platform staff can cancel a SENDING campaign (API): its SCHEDULED messages become SKIPPED.
- **Sending (`dispatch.ts`, job `crm-dispatch-messages`, ≤ `CRM_DISPATCH_MAX_PER_RUN` = 200 messages per run so a
  big campaign never holds the single job slot for long):** per message, one short transaction (15 s, no network
  I/O): lock it `FOR UPDATE SKIP LOCKED` (two workers never take one message) → re-check, in order: not more than 3
  days past `scheduledFor` (STALE), vendor ACTIVE, campaign SENDING / automation enabled + sub-order DELIVERED or
  COMPLETED → preference row created if missing (with the current token hash; a hash from an older secret is
  refreshed) and LOCKED like every consent writer → SERVICE: no service opt-out; MARKETING: consent (C5) →
  REVIEW_REQUEST: some product of the sub-order not yet reviewed; REORDER_REMINDER: no other valid sub-order at
  this shop created after this one → MARKETING: fewer than `crmMaxMarketingPerCustomerPerWeek` SENT in 7 days (the
  preference lock makes the cap race-free) → coupon valid now (a template with `{couponCode}` and no valid coupon
  → skip; otherwise an invalid coupon is just left out) → a channel left. Failing a check = SKIPPED + `skipReason`
  (core `CrmSkipReason`: STALE, VENDOR_INACTIVE, CAMPAIGN_CANCELLED, AUTOMATION_DISABLED, ORDER_REFUNDED,
  OPTED_OUT, NO_CONSENT, ALREADY_REVIEWED, ALREADY_REORDERED, FREQUENCY_CAP, COUPON_INVALID, NO_CHANNEL).
- **Order of effects:** the transaction writes the notification + SENT (`attempts + 1`) and commits — releasing
  the message and preference locks, so a slow SMTP server never blocks the customer's unsubscribe — THEN the
  email is sent. A failed send reverts (one transaction): SENT mark undone, notification deleted, `attempts` /
  `lastError` (first line, emails scrubbed) recorded, retried at `now + 5 min · 2^(n−1)` (DB clock, ≤ 6 h); FAILED
  at the 5th failure (nothing delivered). A throwing decision transaction is recorded the same way. A shop name
  that looks like a link makes the render throw → FAILED at once (`PermanentError`, retrying cannot help). A
  crash between commit and send loses that email (the in-app notification stays) — never a duplicate.
- **Content:** customer's `primaryLocale`; en falls back to the vi template; an empty automation template uses
  `crm.defaultTemplates.*`; `renderCrmTemplate` (plain text). A customer name that looks like a link (names come
  from OAuth providers) is replaced by `crm.customerFallbackName`. Title = `crm.notificationTitle.*`. In-app:
  `notifications` row, `linkPath` `/vendors/{slug}` (REVIEW_REQUEST: `/account/orders/{orderId}`). Email (only
  with `CRM_EMAIL_ENABLED=true` and a `User.email`): `renderCrmEmail` — text paragraphs, coupon line when the
  template does not already show the code, "write a review" / "visit shop" links (`WEB_ORIGIN/{locale}/…`),
  footer with `WEB_ORIGIN/{locale}/unsubscribe?token=…&scope=MARKETING|ALL` (marketing link on marketing mail
  only), headers `List-Unsubscribe: <API_PUBLIC_URL/v1/crm/unsubscribe/one-click?token=…&scope=…>` +
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058; scope MARKETING on marketing mail, ALL on service
  mail). Token = `deriveUnsubscribeToken(CRM_UNSUBSCRIBE_SECRET, userId, vendorId)`. No tracking pixel.
- **Known gaps / limits:** `CRM_EMAIL_ENABLED` stays `false` (in-app only) until the storefront
  `/{locale}/unsubscribe` page exists — every CRM email links to it; the notification UI does not exist yet
  either. Campaign start resolves and inserts the whole audience in one 60 s transaction — fine for thousands of
  recipients, not for 100k+ (then chunk it; watch for campaigns SCHEDULED long past `scheduled_at`). The CRM part
  of `sub-order.delivered` shares the event with the delivery email: an SMTP outage retries both, and if the
  event dead-letters (10 attempts) no THANK_YOU / REVIEW_REQUEST is scheduled — requeue it. No Zalo channel (C6).

## Env

`DATABASE_URL`, `REDIS_URL` (required); `WEB_ORIGIN`, `ADMIN_ORIGIN`, `API_PUBLIC_URL`; `SMTP_HOST`
(localhost), `SMTP_PORT` (1025; 465 = implicit TLS), `SMTP_USER` + `SMTP_PASS` (optional, together),
`SMTP_FROM`; `VNPAY_TMN_CODE` + `VNPAY_HASH_SECRET` + `VNPAY_PAY_URL` + `VNPAY_API_URL` (all four →
VNPay enabled); `STRIPE_SECRET_KEY` (→ Stripe enabled; `STRIPE_WEBHOOK_SECRET` optional, unused here);
`OUTBOX_POLL_INTERVAL_MS` (1000), `OUTBOX_BATCH_SIZE` (50), `OUTBOX_CONCURRENCY` (2), `LOG_LEVEL`,
`NODE_ENV`; scheduled jobs: `JOB_EXPIRE_UNPAID_ORDERS_EVERY_MS` (60000),
`JOB_AUTO_COMPLETE_SUB_ORDERS_EVERY_MS` (3600000), `JOB_RELEASE_PAYOUTS_EVERY_MS` (3600000),
`JOB_RECONCILE_PENDING_REFUNDS_EVERY_MS` (600000),
`JOB_OUTBOX_RETENTION_EVERY_MS` (86400000), `JOB_CRM_START_CAMPAIGNS_EVERY_MS` (60000),
`JOB_CRM_DISPATCH_MESSAGES_EVERY_MS` (60000), all ≥ 1000; `JOB_BATCH_SIZE` (100),
`OUTBOX_RETENTION_DAYS` (30); `REFUND_RECONCILE_AFTER_MINUTES` (15, ≥ 0: how long a Refund must have
been PENDING before `reconcile-pending-refunds` asks the provider); `CRM_UNSUBSCRIBE_SECRET` (required, ≥ 32 chars, `change-me…` refused in
production — the SAME value as the API's, or every emailed unsubscribe link 404s); `CRM_EMAIL_ENABLED`
(`false`: CRM messages in-app only — see "CRM"). A disabled provider does not stop the worker: its
`payment.requested` / `refund.requested` events dead-letter with `payment provider X is not
configured`. The worker does not read `.env`: use Doppler or export.

## Deploy

Separate Fly app `elma-worker-{dev,prod}` (`fly.toml`: no `[http_service]`, `kill_timeout 90s`),
image from `Dockerfile` (Node 24, build context = repo root, `Dockerfile.dockerignore` beside it;
keeps the pnpm layout so workspace symlinks + the generated Prisma client resolve).
`.github/workflows/deploy-worker.yml` deploys on push to `dev` / `prod`. One machine is enough;
more are safe (claims skip locked rows). Migrations are not run by the worker.

## Commands

```bash
pnpm --filter @workers/jobs dev        # tsup --watch + restart (needs DATABASE_URL, REDIS_URL; Mailhog for SMTP)
pnpm --filter @workers/jobs build      # tsup → dist/main.js + dist/run-job.js (ESM)
pnpm --filter @workers/jobs start      # node dist/main.js
pnpm --filter @workers/jobs run-job release-payouts   # one job once, no Redis (needs DATABASE_URL, REDIS_URL set)
pnpm --filter @workers/jobs test       # Vitest + Testcontainers Postgres (Docker required)
pnpm --filter @workers/jobs lint       # ESLint (shared type-checked config), 0 warnings
pnpm --filter @workers/jobs typecheck  # tsc for src + test
```

Tests (`test/`): `global-setup.ts` starts one throwaway Postgres 16 container per run and applies
the real migrations with `prisma migrate deploy` (never the shared local DB); `setup-env.ts` points
the `@repo/db` singleton at it; files run sequentially and `resetDb()` truncates. `FakeMailer` and
fake `PaymentProvider`s replace SMTP / gateways. `insertEvent` back-dates `next_attempt_at` by 1 s
(host vs Docker-VM clock skew). Covers: parallel dispatchers never double-handle, backoff + retry
success, rollback of failed handler writes, dead-letter (max attempts, permanent, crashed last
attempt), lease takeover, shutdown release, payment session write / skips / retry / dead-letter,
zero-amount confirmation (+ cancelled order untouched), refund handler (success, sibling refunds
in parallel → Payment REFUNDED, partial keeps CONFIRMED, FAILED, provider PENDING, idempotent
redelivery, retry, dead-letter), email rendering vi + en (payout amount from the ledger),
null-email skip, invitation token scrub; jobs (`test/jobs.test.ts`): expiry = cancel contract
(stock, redemptions, payments, outbox) + concurrent runs cancel once, auto-complete + boundary
(−1 s not due, +1 ms due; timestamp(3) rounding), aborted run stops, payout ledger/wallet/outbox, hold boundary ±1 s, concurrent + repeated runs pay once,
refund blocks payout, wallet currency mismatch skipped, books balance (groups sum to 0, wallet =
Σ VENDOR_WALLET), retention keeps dead letters; `test/reconcile-pending-refunds.test.ts` (fake
`lookupRefund`): SUCCEEDED → Refund + Payment REFUNDED with the ledger untouched, age threshold,
refund left to the handler while its event is pending / retrying and picked up once processed or
dead-lettered, FAILED, still PENDING (+ provider id stored from an exact answer only), NOT_FOUND
never guessed, partial keeps
the payment CONFIRMED, two runs in parallel, inexact (VNPay) answers refused on an equal-amount
sibling / retry and applied on a unique amount, a settlement during the lookup is not overwritten,
provider outage = `failed`, unaskable rows skipped; `test/scheduler.test.ts` starts a Redis 7
container: one fixed schedule per job even with two schedulers, every job runs. Boundaries use
one transaction (where `now()` is fixed) instead of sleeps: `support/market.ts` `setSubOrderTime`
sets timestamps relative to the DB clock.

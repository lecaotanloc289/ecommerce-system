# workers/jobs — background worker (`@workers/jobs`)

Runs every side effect outside the request thread (Golden Rule #9, roadmap D2/D10): the outbox
dispatcher and its handlers (provider payment sessions, zero-amount confirmation, provider refunds,
transactional email, vendor CRM scheduling, live-shopping `live_session.*`), the scheduled jobs
(payment expiry, auto-complete, payouts, reconciliation of PENDING refunds, outbox retention, CRM
campaigns + message sending) and the live disconnect-grace queue. It is the platform's **only**
outbox worker (decision H2, `docs/superpowers/plans/2026-11-26-completion-and-hardening.md`). No
HTTP server.
Read the root `CLAUDE.md` first. Depends only on `@repo/db`, `@repo/core`, `@repo/payments`,
`@repo/i18n`, `@repo/streaming` — never on `server/` or `apps/*`; it talks to the API only through
the DB (and, for live shopping, the `live:*` Redis keys).

## Layout

| Path                                       | What                                                                                                                                                                                                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`                              | Entry: env → logger → Redis ping → live shopping + mailer + providers → job scheduler + live grace worker + dispatcher loop; SIGTERM/SIGINT stop (unhandled rejection: same stop, exit 1)                                                                            |
| `src/run-job.ts`                           | One-off job run without Redis: `node dist/run-job.js <job-name>` (E2E, operators)                                                                                                                                                                                    |
| `src/env.ts`                               | Zod env (`parseEnv`); invalid → one error listing every key, exit 1                                                                                                                                                                                                  |
| `src/logger.ts`                            | pino JSON logger + `describeError` (one line, emails replaced by `[email]`, ≤ 1000 chars)                                                                                                                                                                            |
| `src/redis.ts`                             | ioredis connection for BullMQ (`maxRetriesPerRequest: null`), pinged at boot; `COMMAND_TIMEOUT_MS` (5 s) for the worker's other connections                                                                                                                          |
| `src/outbox/dispatcher.ts`                 | `OutboxDispatcher` (claim / process / backoff / dead-letter), `DEAD_LETTER_AT`                                                                                                                                                                                       |
| `src/outbox/handler.ts`                    | `defineHandler(schema, fn, { secretKeys? })`, `HandlerContext { tx, log, event }`                                                                                                                                                                                    |
| `src/outbox/errors.ts`                     | `PermanentError` — dead-letter now, no retry                                                                                                                                                                                                                         |
| `src/handlers/index.ts`                    | `createHandlers(deps)` — the handler table = the event types this worker claims                                                                                                                                                                                      |
| `src/handlers/payment-requested.ts`        | `payment.requested` → `PaymentProvider.createSession`, or the zero-amount confirmation                                                                                                                                                                               |
| `src/handlers/refund-requested.ts`         | `refund.requested` → `PaymentProvider.refund`, Refund / Payment outcome                                                                                                                                                                                              |
| `src/handlers/notifications.ts`            | email handlers                                                                                                                                                                                                                                                       |
| `src/handlers/order-lifecycle.ts`          | Order lifecycle (T11.2, G6): in-app ORDER notifications for `order.paid` / `sub-order.accepted` / `.shipped` / `.delivered` / `.completed` / `.refunded`, emails for `order.paid` (shop: new order), `sub-order.refunded` + `refund.succeeded` (buyer)               |
| `src/handlers/withdrawal-notifications.ts` | Withdrawals (T11.1 + G6): PAYOUT in-app notification to the shop owner for `vendor.withdrawal.paid` / `.rejected`                                                                                                                                                    |
| `src/notifications/`                       | `order-notifications.ts`: `notifyUsers` (ORDER rows — or PAYOUT via `type` — rendered per recipient locale), `vendorMembers` (owner + staff), `userRecipient`, link paths (`/account/orders/:orderId` storefront, `/vendor/orders/:subOrderId` portal)               |
| `src/handlers/crm.ts`                      | CRM handlers (`sub-order.completed`, `crm.campaign.scheduled`), the CRM part of `sub-order.delivered`, `fanOut`                                                                                                                                                      |
| `src/handlers/live-session.ts`             | `live_session.*` handlers (provision / retire the live input, schedule the grace job) — see "Live shopping"                                                                                                                                                          |
| `src/live/`                                | Live shopping: `index.ts` `createLiveShopping` (wiring), `events.ts` (Redis keys, `publishLiveEvent`), `grace.ts` (grace job), `grace-queue.ts` (queue name + retry policy), `grace-worker.ts` (`LiveGraceWorker`), `stream-provider.ts` (env → provider config)     |
| `src/retry-grace.ts`                       | Ops: `node dist/retry-grace.js [jobId…]` re-runs failed `live-disconnect-grace` jobs                                                                                                                                                                                 |
| `src/crm/`                                 | Vendor CRM domain: `scheduleAutomationMessages`, `startCampaign` / `finishSentCampaigns`, `dispatchMessage`, consent mirror                                                                                                                                          |
| `src/domain/`                              | Mirrors of the API's order writers (no `server/` import): `lockOrder`, `commitStock`, ledger groups, `confirmZeroAmountPayment` (also queues Zalo ORDER_PAID). Every `SubOrder.status` write here calls `@repo/db` `queueZaloStatusMessages` in the same transaction |
| `src/jobs/`                                | Scheduled jobs (`index.ts` `JOB_NAMES` / `createJobs`), `run.ts` keyset walker, `scheduler.ts` BullMQ `JobScheduler`                                                                                                                                                 |
| `src/email/mailer.ts`                      | `Mailer` interface + nodemailer SMTP implementation                                                                                                                                                                                                                  |
| `src/email/templates.ts`                   | Pure renderers → `{ subject, text, html }`, all text from `@repo/i18n` `email.*`                                                                                                                                                                                     |
| `src/email/crm-templates.ts`               | `renderCrmEmail`: shop text + actions + unsubscribe footer (`@repo/i18n` `crm.email.*`)                                                                                                                                                                              |
| `src/payments/providers.ts`                | Builds VNPay / Stripe from env; missing credentials → provider absent (disabled)                                                                                                                                                                                     |
| `src/payments/provider-errors.ts`          | `PERMANENT_PROVIDER_ERRORS` — adapter error codes that dead-letter (session + refund handlers)                                                                                                                                                                       |

## Outbox dispatcher — semantics

**Design choice:** handlers run **in-process from the dispatcher**, one DB transaction per event —
not "poll → enqueue BullMQ job → mark processed". Reason: the outbox row already has `attempts`,
`last_error` and `next_attempt_at`, so retry state lives next to the event; a handler's DB writes
commit atomically with the "processed" mark (exactly-once for DB effects); and there is no second
queue whose state can diverge from the table. BullMQ is used only for the repeatable jobs
("Scheduled jobs" below) and the delayed live disconnect-grace jobs ("Live shopping" below).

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
6. **Event types without a handler are never touched.** This is the platform's only outbox
   worker; every module folds its handlers in here (vendor CRM and live shopping did — see "CRM"
   and "Live shopping" below). Never run a second dispatcher on `outbox_events` for a type
   registered here: both would claim the same rows. One handler per type: several consumers of a type are combined with
   `fanOut` (`src/handlers/crm.ts`), DB-only consumers first, email last. Until a
   type is registered, its rows keep `attempts = 0`, `processed_at` NULL and their
   `next_attempt_at`, and they cannot starve a batch (the claim filters by type). The handler
   table (`createHandlers`) is the single source of the claimed types. A payload that fails its
   schema for a **registered** type is dead-lettered.
7. **Shutdown** (SIGTERM): stop claiming, finish in-flight events, hand claimed-but-unstarted ones
   back (`attempts - 1`, due now). `fly.toml` `kill_timeout = 90s`. An **unhandled promise
   rejection** is logged (`fatal`) and stops the worker the same way with exit code 1 — Node's
   default crash left the batch's claims leased for 5 min. With a stalled Redis the exit still
   waits on the BullMQ connection (no command timeout by design: closing the BullMQ workers, its
   `QUIT`) until `kill_timeout`; the outbox drain before it is bounded (the live handlers' Redis
   commands time out, see "Live shopping"). After an unhandled rejection nobody sends that kill,
   so the worker exits 1 by itself 90 s after it (`REJECTION_EXIT_MS` in `src/main.ts`, =
   `kill_timeout`) if the stop has not finished — otherwise it would stay up with the dispatcher
   stopped instead of being restarted by Fly.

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
15 s (→ `payment.error.provider-unavailable`); SMTP has 10/10/20 s connection/greeting/socket
timeouts; Cloudflare Stream calls time out after 10 s each; Redis commands of the live handlers
after 5 s (`COMMAND_TIMEOUT_MS`, `src/redis.ts`). Live shopping needs more connections: a
`live_session.provision_requested` handler commits its session write on a second connection while
its event transaction is open, and each running grace job (up to `OUTBOX_CONCURRENCY`) takes one —
worst case `3 × OUTBOX_CONCURRENCY + 1` with the scheduled job, so set `connection_limit`
accordingly (7 for the default) where live shopping is used. A starved pool is not a deadlock: the
query fails after Prisma's pool timeout (10 s) and the event / job is retried — but it burns attempts.

**Time:** the columns are `timestamp(3)` without time zone holding UTC (what Prisma writes), so
every SQL "now" in the dispatcher is `now() AT TIME ZONE 'UTC'` — correct whatever the session
`TimeZone` is. Due-ness uses the DB clock while the API's Prisma client fills
`next_attempt_at @default(now())` from its own clock; app/DB skew only delays events by that skew.

## Handlers (`OUTBOX_EVENT_SCHEMAS` in `@repo/core/schemas/outbox`; `live_session.*` → "Live shopping")

| Event                                                                                                 | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment.requested {orderId, paymentId, provider, attemptNo}`                                         | Load Payment (row's provider is authoritative). Not PENDING or already has `redirectUrl` → no-op. **Amount 0** (free order; providers reject 0) → zero-amount confirmation, see below. Provider not configured → dead-letter. Else `createSession({ amount, returnUrl, ipAddr: clientIp ?? '127.0.0.1', locale: customer primaryLocale, description: i18n })` then `UPDATE payments SET redirect_url, expires_at, provider_ref WHERE id AND status = 'PENDING'` (0 rows = attempt failed meanwhile → session discarded). `payment.error.provider-unavailable` / unknown errors → retry; `common.error.validation-failed`, `money.error.currency-mismatch`, `money.error.invalid-operand`, `payment.error.amount-mismatch` → dead-letter. VNPay return URL `${API_PUBLIC_URL}/v1/payments/return/vnpay`; Stripe `${WEB_ORIGIN}/{locale}/order/success?orderId=`. |
| `order.created`                                                                                       | Customer email "order received" + total + payment deadline; skipped if the order is no longer AWAITING_PAYMENT                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `order.paid`                                                                                          | `fanOut` (T11.2): in-app — buyer `ORDER_PAID`, every member (owner + staff) of each shop `NEW_ORDER` — then the buyer email, then a "new order" email to each shop member (amount, accept-by, portal link `ADMIN_ORIGIN/vendor/orders/:subOrderId`). Every sub-order with `paid_at` is covered, even one that left PAID (accepted / rejected / SLA-refunded) before a delayed event ran; the accept deadline is shown only while it is still PAID                                                                                                                                                                                                                                                                                                                                                                                                               |
| `order.cancelled` (reason)                                                                            | Customer email                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `sub-order.accepted {orderId, subOrderId, customerId}`                                                | T11.2: buyer in-app notification (status PROCESSING)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `sub-order.refunded {orderId, subOrderId, customerId, vendorId}`                                      | T11.2 `fanOut`: buyer notification (status REFUNDED + reason) and shop members `SUB_ORDER_REFUNDED`, then the buyer email (rejected by the shop / cancelled by you / expired / refunded by Elma, reason + note, amount — or "nothing charged" for a free sub-order). Ids must match the sub-order (else dead-letter)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `refund.succeeded {refundId, orderId, subOrderId}`                                                    | T11.2: buyer email "refund complete" with `Refund.amount`; skipped (warn) unless the Refund is still SUCCEEDED; ids must match (else dead-letter)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `refund.requested {refundId, orderId, subOrderId}`                                                    | Provider refund — see "Refund handler" below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `sub-order.shipped {orderId, subOrderId, customerId}`                                                 | `fanOut`: buyer in-app notification (T11.2), then the customer email: vendor name, carrier + tracking number                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `sub-order.delivered {orderId, subOrderId, customerId, source}`                                       | `fanOut`: CRM first — `scheduleAutomationMessages(…, 'delivered')` (THANK_YOU / REVIEW_REQUEST rows, see "CRM") — then the buyer in-app notification (T11.2), then the customer email: vendor marked it delivered — confirm receipt on the order page, or contact us before it auto-completes. `source: SYSTEM` (SLA auto-deliver) switches both buyer texts to "marked delivered automatically — not received yet? contact us" (`autoDeliveredBody`, `email.subOrderDelivered.autoIntro` / `autoConfirm`); CRM scheduling is the same for both sources                                                                                                                                                                                                                                                                                                         |
| `sub-order.completed {orderId, subOrderId, vendorId}`                                                 | `fanOut`: CRM — ids must match the sub-order (else dead-letter); `scheduleAutomationMessages(…, 'completed')` — REORDER_REMINDER, plus THANK_YOU / REVIEW_REQUEST when receipt was confirmed straight from SHIPPED (no `sub-order.delivered`) — then the buyer in-app notification (T11.2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `crm.campaign.scheduled {campaignId, vendorId}`                                                       | CRM: campaign must belong to the vendor (else dead-letter); `startCampaign` when due — the API sets the row's `next_attempt_at` to the send time; not due / no longer SCHEDULED → no-op (`crm-start-campaigns` is the backstop)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `payout.released {subOrderId, vendorId}`                                                              | Vendor owner email with the amount credited = the payout's `VENDOR_WALLET` / `PAYOUT_OUT` ledger entry of that sub-order minus its `VENDOR_WALLET` / `TAX_WITHHOLDING` debit (G2; a tax line shows the tax and the gross payout when > 0) (no payout entry, i.e. net 0 → email skipped)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `vendor.withdrawal.paid` / `.rejected {withdrawalId, vendorId}` (T11.1, G3)                           | `fanOut`: first a PAYOUT in-app notification to the shop owner only (`src/handlers/withdrawal-notifications.ts`: `type` PAYOUT, `audience` VENDOR, `data.event` `WITHDRAWAL_PAID` / `WITHDRAWAL_REJECTED` + `withdrawalId`, link `/vendor/wallet`, text `payoutNotification.*`; same status / vendor checks as the email), then the shop owner email: paid → amount, bank + **masked** account number (`maskAccountNumber`), transfer reference; rejected → amount back in the wallet + reason. Link `ADMIN_ORIGIN/vendor/wallet`. Withdrawal missing / other vendor → dead-letter; withdrawal no longer in the event's status → skipped                                                                                                                                                                                                                        |
| `vendor.application.approved {applicationId, vendorId, userId}` / `.rejected {applicationId, userId}` | Applicant email (+ `rejectReason`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `vendor.invitation.created {invitationId, vendorId, email, token}`                                    | Email to the invitation's address with `ADMIN_ORIGIN/invite?token=`. Token must hash to the stored `token_hash` (else dead-letter); revoked / accepted / expired → skipped. Declared `secretKeys: ['token']`: the dispatcher strips `token` from the stored payload when the event is processed **or** dead-lettered (kept only while retries need it). Never log payloads. Invitee locale = matching user's, else `vi`.                                                                                                                                                                                                                                                                                                                                                                                                                                        |

- **Order notifications (T11.2, decision G6):** `type` ORDER rows (transactional: no CRM consent), written through `ctx.tx` so they commit exactly once with the event; title / body rendered at write time in the recipient's `primaryLocale` (`orderLifecycle.notification.*`), `data` = core `NotificationData` (`event`, ids, `status`, `reason`), order code `#` + last 8 of the order id. Buyer rows: `audience` CUSTOMER, `linkPath` `/account/orders/:orderId`; shop rows: `audience` VENDOR, `vendorId`, `linkPath` `/vendor/orders/:subOrderId`, one per member (`vendorMembers`: the owner + every VENDOR_OWNER / VENDOR_STAFF role of the shop). In every `fanOut` the notification consumer runs before any email, so a failed email rolls the notifications back with the event and the retry writes them once. The accept deadline in NEW_ORDER texts comes from `PlatformSettings` (no row, or the sub-order already left PAID → the text without a deadline, `vendorNewOrderBodyNoDeadline`; the event is not failed). The buyer refund notice of a free sub-order (paid_i = 0) says nothing was charged (`refundedBodyFree`), like the email.
- **Zero-amount confirmation** (`src/domain/zero-amount.ts`, mirror of the API's
  `confirmZeroAmount` → `markOrderPaid`, server CLAUDE.md "Payments → Zero amount"), inside the
  event's `ctx.tx`: lock the order row, then the payment row; only a PENDING payment of 0 on an
  AWAITING_PAYMENT order (else nothing written); payment CONFIRMED, `providerTxnId` = paymentId,
  `rawPayload {zeroAmount: true}`; if every sub-order is AWAITING_PAYMENT: other PENDING attempts
  → FAILED, sub-orders → PAID + `paidAt` (DB clock; starts the accept window) (count must match), stock `on_hand -= qty, reserved -= qty` in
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
  `WHERE status = 'PENDING'` + outbox `refund.succeeded` (buyer email, T11.2); Payment CONFIRMED → REFUNDED only when every sub-order of the order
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
- **Order-level refunds** (plan 2026-11-26 T8.4; server CLAUDE.md "Refunds → Order-level refund of
  a duplicate payment"): `refund.requested` with `subOrderId: null` is the refund of a whole
  duplicate payment — a `Refund` row with `orderId` and no sub-order. The same handler serves it:
  the event must match the refund's own `orderId` and null `subOrderId` (else dead-letter), the
  provider call and the SUCCEEDED / FAILED / PENDING outcomes are identical. A payment that has a
  SUCCEEDED order-level refund pays for no sub-order, so it becomes REFUNDED on the amount rule
  alone (Σ SUCCEEDED refunds ≥ its amount) even while the order's sub-orders are still open; the
  sale payment keeps the sub-order rule. `release-payouts` only looks at refunds of the sub-order
  (`refunds.sub_order_id`), so an order-level refund never blocks a payout.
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
   (Live shopping keeps its payloads in core's `LiveOutboxEventSchema`, `schemas/live.ts`.)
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

## Live shopping (`src/handlers/live-session.ts`, `src/live/`)

Contracts: `docs/superpowers/plans/2026-11-23-live-shopping.md` §1 (outbox payloads §1.4, Redis keys
§1.5, state machine §1.8) — that plan still describes a separate live outbox worker; its handlers
and grace job were folded in here (H2). The API (`server/src/live`) writes the `live_session.*` rows;
`createLiveShopping` (`src/live/index.ts`) builds the stream provider (`@repo/streaming`), the
`LiveGraceWorker` and two Redis connections of its own — never the BullMQ connection, whose
commands wait for Redis for ever during an outage: one for PUBLISH / key commands (default retry
limits) and one that adds the grace jobs (`enableOfflineQueue: false`), both with a 5 s
`commandTimeout` (`COMMAND_TIMEOUT_MS`). Handlers run inside the event's DB transaction and hold a
dispatcher lane, so a Redis outage must fail them (retried with backoff) — on the BullMQ
connection a single `live_session.encoder_disconnected` event would stall every other outbox
event until Redis is back. The timeout covers a Redis that keeps the connection but stops
answering (stalled server, half-open TCP): before it, such an event held its lane until the OS
dropped the socket (measured: no failure recorded in 40 s; now `Command timed out` after ~5 s).

| Event                               | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `live_session.provision_requested`  | Skip if session missing / `CANCELLED` / `ENDED`. If no input yet: adopt an id from `live:provision-pending:{id}` (left by a failed attempt) or `createLiveInput` and `SADD` it there **before** the DB write → `updateMany where { id, liveInputId: null, status in (SCHEDULED, LIVE) }`. Every pending id that did not end up stored is retired, then `SREM`ed (a failed retire rethrows → the retry retires that same id). Publish `session.provisioned` (also on replay). |
| `live_session.started`              | Log only (placeholder for follower notifications).                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `live_session.encoder_disconnected` | Add a delayed `live-disconnect-grace` job (jobId `grace-{sessionId}-{ms}`, duplicates dedupe); delay = `disconnectedAt + PlatformSettings.liveDisconnectGraceSeconds − now` (≥ 0).                                                                                                                                                                                                                                                                                           |
| `live_session.ended` / `cancelled`  | `retireLiveInput(liveInputId)` when non-null.                                                                                                                                                                                                                                                                                                                                                                                                                                |

- **Own commits, publish after commit.** Unlike the other handlers, the provisioning write does
  **not** go through `ctx.tx`: it commits at once on the `prisma` singleton, because the realtime
  event must be published after the commit (subscribers re-read the session) and a pending input id
  may only be forgotten once its id is durably stored. So these handlers are at-least-once end to
  end and replay from stored state (a failure after the write — e.g. the publish — retries the
  event, which creates nothing new and publishes again).
- **Errors:** a `StreamProviderError` with `retryable === false` (4xx, invalid id) or a payload
  failing `LiveOutboxEventSchema` → `PermanentError` → dead-letter at once (`last_error`
  `PermanentError: stream provider refused: …`). Everything else — retryable provider errors,
  Redis / DB failures, `LiveEventValidationError` (a realtime event failing core's
  `LiveEventSchema`) — is retried by the dispatcher (10 attempts, 5 s … backoff, ~43 min).
- **Grace queue** (`live-disconnect-grace`; BullMQ worker on the `connectRedis()` connection,
  concurrency = `OUTBOX_CONCURRENCY`; jobs are added on the fail-fast connection above): job data
  `{ liveSessionId, disconnectedAt }`; BullMQ forbids `:` in custom job ids, so the plan's
  `grace:{id}:{ms}` is written with `-`. Retry policy
  (`GRACE_JOB_OPTIONS` + `WORKER_SETTINGS`): 15 attempts, `capped-exponential` backoff 2 s, 4 s, …
  512 s, then 10 min each (~67 min); completed jobs kept 24 h, failed 7 days (by age only).
  Malformed job data → `UnrecoverableError` (no retry). Failures are logged with a `stage`
  (`job-data` | `transition` | `publish` | `reschedule`).
- **Grace job** (§1.8, same guard as the server): one transaction — guarded `updateMany(status =
LIVE, encoderConnectedAt IS NULL, encoderDisconnectedAt <= now − grace)` → `ENDED`, `endReason =
DISCONNECT_TIMEOUT`, `peakViewers = max(db, Redis live:{id}:peak)` + outbox `live_session.ended`
  (handled by this worker's dispatcher → retire); after commit publish `session.ended` and `EXPIRE
86400` on `chat` / `viewers` / `peak` / `muted`. Reconnected or no longer LIVE → no-op. Still
  disconnected but the latest disconnect is younger than grace (disconnect → reconnect → disconnect,
  clock skew, raised grace) → re-schedule for that disconnect (same jobId its own event uses, so they
  dedupe; a unique suffix if that is the running job itself). Already ended by DISCONNECT_TIMEOUT →
  re-publish only.
- **Shutdown:** `live.close()` runs after the dispatcher drain (an in-flight handler may still add a
  grace job): waits for running grace jobs, closes the queue and its two connections (`QUIT` when
  connected, else the socket is dropped — it never waits for an unreachable Redis; an unanswered
  `QUIT` times out after 5 s and the socket is dropped too).

**Known limits**

- **Orphaned live input — crash window.** If the process dies after `createLiveInput` returns but
  before the id is `SADD`ed to `live:provision-pending:{id}` (one Redis round-trip), the retry
  creates a second input and the first is never retired. A lost create _response_ (timeout, retried
  as retryable) has the same effect. We send `Idempotency-Key: <liveSessionId>` on create; whether
  Cloudflare honours it is unconfirmed (`packages/streaming/CLAUDE.md` uncertainty 3). If it does
  not, the planned mitigation is a reaper that lists live inputs and retires those whose
  `meta.name` (= session id) does not match a stored `liveInputId` — needs a list method on
  `StreamProvider`.
- **Pending ids after a permanent failure.** A non-retryable retire error dead-letters the event
  and leaves the id in `live:provision-pending:{id}` (TTL 7 days); delete that input by hand
  (Cloudflare dashboard or `DELETE …/stream/live_inputs/{uid}`), then `DEL` the key.
- **Redis must be durable:** `maxmemory-policy noeviction` (BullMQ requirement — evicted job keys
  lose jobs silently) and AOF persistence (`appendonly yes`) in every non-local environment;
  delayed grace jobs and pending ids live only in Redis.

**Ops**

- A failed / dead-lettered `live_session.*` event: dispatcher rule 4 (find + requeue in SQL).
- A grace job that exhausted its retries stays in the failed set for 7 days and its session stays
  LIVE. Re-run with a fresh retry budget (needs only `REDIS_URL` and a build):
  ```bash
  pnpm --filter @workers/jobs retry-grace                 # every failed grace job
  pnpm --filter @workers/jobs retry-grace <jobId> …       # specific jobs (grace-{sessionId}-{ms})
  ```
  Older than that: platform staff end the session with `POST /v1/platform/live-sessions/:id/terminate`.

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

**Vendor suspension vs auto-complete / payouts.** Both jobs leave a non-ACTIVE vendor's rows alone
(table below). The candidate scan cannot see a suspension that has not committed yet, so under the
order lock they also lock the VENDOR row (`lockVendorStatus`: `SELECT status FROM vendors WHERE id =
$1 FOR SHARE`) and re-check ACTIVE on it (the table's "vendor ACTIVE" re-check under the lock): a
suspension in flight makes the row's transaction wait and then read SUSPENDED (→ `skipped` +
`warn`), and a suspension that starts later waits until the row's transaction has committed — the
two serialise, so no completion / payout commits after a suspension that committed first. Deadlock-free: the lock order is order → vendor, as in the API's vendor
transitions (`assertVendorActive`), and the platform suspend / reactivate transaction
(`server/src/platform/platform-vendors.service.ts`) locks only that vendor row (`FOR UPDATE`, then
the UPDATE) and never an order. `FOR SHARE` (not `FOR KEY SHARE`) because a status UPDATE must wait
too. **Ops:** every run counts the due rows its scan leaves out for a non-ACTIVE vendor (`held` in
the run summary) and, when there are any, logs one `warn` line `{ held, vendors: [{ vendorId,
vendorStatus, subOrders }] }` — ids and counts only, never the suspension reason (a row found
held under the lock logs its own `warn` with `subOrderId`, `vendorId`, `vendorStatus`).

Every job walks due rows by keyset pages of `JOB_BATCH_SIZE` (`run.ts` `forEachCandidate`), **one
transaction per row** (15 s timeout); a row that throws is logged and retried next run; a run
visits each row once, so it always ends. All "now" comparisons use the DB clock
(`now() AT TIME ZONE 'UTC'`, like the dispatcher); timestamps written by jobs use the DB clock
read under the order lock. Tunables come from `PlatformSettings` (oldest row, like the API),
re-read each run; no settings row → the run fails.

| Job (scheduler id)          | Default every | Selects                                                                                                                                                                                                                                                                                                                                                                                                         | Per row (after locking the ORDER row first)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expire-unpaid-orders`      | 1 min         | orders AWAITING_PAYMENT with `payment_deadline_at < now`                                                                                                                                                                                                                                                                                                                                                        | The API's `cancelOrder` contract with reason `PAYMENT_EXPIRED` (server `order-cancellation.ts`): re-check AWAITING_PAYMENT + overdue + every sub-order AWAITING_PAYMENT (else skip, nothing written); sub-orders CANCELLED + `cancelledAt` `WHERE status = 'AWAITING_PAYMENT'` (count mismatch → rollback); release `stock_reserved` in variant-id order (clamped at 0); delete CouponRedemptions; PENDING payments → FAILED; `deriveOrderStatus`; outbox `order.cancelled`; Zalo ORDER_CANCELLED messages (`queueZaloStatusMessages` from `@repo/db`, roadmap D16). A payment confirmed later goes to the API's late-payment refund path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `auto-complete-sub-orders`  | 1 h           | sub-orders DELIVERED with `delivered_at + refundWindowDays <= now` whose vendor is ACTIVE (a suspended vendor's sub-orders stay DELIVERED — still refundable by an admin — until reactivation or the customer confirms receipt)                                                                                                                                                                                 | Mirror of `transitionSubOrder(…, COMPLETED, SYSTEM)`: re-check status + window + vendor ACTIVE, `assertTransition('DELIVERED','COMPLETED','SYSTEM')`, `UPDATE … WHERE status = 'DELIVERED'` + `completedAt`, `deriveOrderStatus`, outbox `sub-order.completed {orderId, subOrderId, vendorId}` (not handled here — waits for CRM), Zalo ORDER_COMPLETED (+ AFTER_DELIVERY) messages (`queueZaloStatusMessages`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `release-payouts`           | 1 h           | sub-orders COMPLETED, `payout_released_at IS NULL`, `completed_at + holdPeriodDays <= now`, no Refund PENDING/SUCCEEDED, vendor ACTIVE (partial index `sub_orders_payout_pending_idx`; a suspended vendor's payouts stay in escrow and are released after reactivation) with a confirmed `taxpayer_type` (NULL = shop that predates T11.1: held until an admin sets it)                                         | Re-check all of it under the lock, the vendor row read `FOR SHARE` (an admin's status / taxpayer-type change and the payout serialise) (a concurrent run → skip; vendor no longer ACTIVE or taxpayer type NULL → skip + `warn` log); wallet must exist in the sub-order currency (else skip + `error` log, every run, until fixed by hand — the API now prevents this: products / shipping methods must be priced in the wallet currency and checkout re-checks it, so only legacy rows can hit it); `payoutReleasedAt = now` `WHERE … IS NULL AND status = 'COMPLETED'`; one ledger group `PAYOUT_OUT` from `computePayoutPostings` (`subOrderPaid` / `subOrderNet` from `@repo/core`): `PLATFORM_ESCROW −paid`, `VENDOR_WALLET +net` (with `vendorId`), `PLATFORM_REVENUE +(commission − platformDiscount)` (may be negative), zero postings dropped, `assertZeroSum`; **tax withholding** (T11.1, G2 — see below); `UPDATE wallets SET balance_amount = balance_amount + (net − tax)` (currency-guarded); outbox `payout.released {subOrderId, vendorId}`.                                                                                                                                                               |
| `reconcile-pending-refunds` | 10 min        | refunds PENDING with `created_at <= now − REFUND_RECONCILE_AFTER_MINUTES` whose `refund.requested` event is not pending / retrying (processed or dead-lettered — a live event is the handler's)                                                                                                                                                                                                                 | See "Reconciling PENDING refunds" below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `outbox-retention`          | 1 day         | —                                                                                                                                                                                                                                                                                                                                                                                                               | `DELETE` processed outbox rows with `processed_at < now − OUTBOX_RETENTION_DAYS` in batches of `JOB_BATCH_SIZE`. Unprocessed rows (pending, retrying, dead-lettered — `processed_at` NULL) are never deleted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `crm-start-campaigns`       | 1 min         | campaigns SCHEDULED with `scheduled_at <= now`                                                                                                                                                                                                                                                                                                                                                                  | `startCampaign` in its own 60 s transaction (usually already started by the `crm.campaign.scheduled` handler → skipped), then `finishSentCampaigns`. See "CRM"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `enforce-sub-order-sla`     | 10 min        | T11.2 / G5: sub-orders PAID with `paid_at + vendorAcceptHours <= now` (or inside the reminder lead and `accept_reminder_sent_at IS NULL`), PROCESSING with `accepted_at + vendorShipHours <= now`, SHIPPED with `GREATEST(shipped_at, accepted_at) + autoDeliverDays <= now` (`accepted_at` is later only on rows already SHIPPED at the SLA migration, backfilled to deploy time; null timestamps never match) | Re-check under the lock with the DB clock (`enforce-sub-order-sla.ts`): PAID overdue → SYSTEM refund of the whole sub-order through the shared `@repo/db` `refundSubOrderInTx` (reason `SLA_ACCEPT_EXPIRED`, `requestedById` = the buyer; Refund, stock, ledger, `refund.requested` + `sub-order.refunded` exactly as the API); PROCESSING overdue → same with `SLA_SHIP_EXPIRED`; SHIPPED overdue → mirror of `transitionSubOrder(DELIVERED, SYSTEM)`: `assertTransition('SHIPPED','DELIVERED','SYSTEM')`, `UPDATE … WHERE status = 'SHIPPED'` + `deliveredAt`, `deriveOrderStatus`, Zalo ORDER_DELIVERED, outbox `sub-order.delivered` with `source: SYSTEM` (then `auto-complete-sub-orders` after the refund window); PAID within `acceptReminderLeadHours` (12 h, or half a shorter window) → `accept_reminder_sent_at = now WHERE … IS NULL` + one VENDOR `ACCEPT_DEADLINE_SOON` notification per shop member (in the row's transaction, never twice). Suspended shops are not exempt (their buyers are refunded, parcels auto-delivered and still refundable while DELIVERED). Not limited to shops without an integrated carrier yet: none exists (wave 12 must exclude carrier-tracked parcels from auto-deliver). |
| `crm-dispatch-messages`     | 1 min         | ≤ 200 `crm_messages` SCHEDULED with `scheduled_for <= now` (partial index `crm_messages_due_idx`)                                                                                                                                                                                                                                                                                                               | `dispatchMessage` in its own 15 s transaction (SENT / SKIPPED), email sent after the commit; a failure → `attempts + 1`, `lastError`, retried after 5 min · 2^(n−1) (≤ 6 h, DB clock), FAILED at the 5th failure; then `finishSentCampaigns`. See "CRM"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

**Tax withholding at payout** (`release-payouts.ts`, plan 2026-11-30 T11.1, decision G2 — rates and base
must be confirmed by the owner's accountant): for a vendor whose `taxpayer_type` (read under the lock) is
HOUSEHOLD or INDIVIDUAL, the rates `PlatformSettings.vatWithholdBps` / `pitWithholdBps` are read **inside the
payout transaction** and `computeTaxWithholding` (`@repo/core`) gives base = subtotal − vendor discount
(shipping and platform coupons excluded), VAT and PIT each rounded half-even to the minor unit. When the tax is
above zero, a second ledger group `TAX_WITHHOLDING` follows the payout group: `VENDOR_WALLET −tax`,
`TAX_PAYABLE +tax` (both rows carry `vendorId`), so the wallet nets `net − tax` and still equals Σ
VENDOR_WALLET. Every payout of such a vendor also writes a `vendor_tax_withholdings` row (taxpayer type, base,
both rates, VAT, PIT, the tax group id — null when the tax rounded to 0 —, `created_at` = the payout's DB time),
which the platform tax report (`GET /v1/platform/tax-withholdings`) sums. COMPANY → nothing withheld, no row. A
tax that cannot be withheld (above the net — only possible with an extreme commission —, or invalid rates) is
`skipped` with an `error` log, like the wallet-currency case: nothing is written and the sub-order stays in
escrow, every run, until the data / rates are fixed by hand. The `payout.released` email shows the amount
credited (`PAYOUT_OUT` wallet entry + the `TAX_WITHHOLDING` debit) and a "tax withheld" line.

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
`orders.payment_deadline_at`, `sub_orders.paid_at` / `accepted_at` / `shipped_at` / `delivered_at` / `completed_at` (UTC, e.g. `now() AT TIME
ZONE 'UTC' - interval '8 days'`), or lower `platform_settings.hold_period_days` /
`refund_window_days` (0 = due at once; the SLA windows are ≥ 1). Then run the job on demand: `pnpm --filter @workers/jobs
run-job <job-name>` (`node dist/run-job.js <job-name>`: runs once against `DATABASE_URL`, no Redis
or BullMQ, exit 1 if a row failed; safe next to the scheduled worker), or set
`JOB_*_EVERY_MS=1000` on the worker. Each run logs a summary `{candidates, done, skipped, failed}`
(+ `held` for `auto-complete-sub-orders` / `release-payouts`, see above).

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
- **Email switch:** `CRM_EMAIL_ENABLED` defaults to `false` (in-app only). The storefront
  `/{locale}/unsubscribe` page every CRM email links to exists (T9.3; the in-app notifications and per-shop
  preferences too — `apps/client/CLAUDE.md` "Customer CRM"), so it can now be set to `true` per environment once
  `WEB_ORIGIN`, `API_PUBLIC_URL`, SMTP and the shared `CRM_UNSUBSCRIBE_SECRET` are configured there.
- **Known gaps / limits:** Campaign start resolves and inserts the whole audience in one 60 s transaction — fine for thousands of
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
`JOB_CRM_DISPATCH_MESSAGES_EVERY_MS` (60000), `JOB_ENFORCE_SUB_ORDER_SLA_EVERY_MS` (600000), all ≥ 1000; `JOB_BATCH_SIZE` (100),
`OUTBOX_RETENTION_DAYS` (30); `REFUND_RECONCILE_AFTER_MINUTES` (15, ≥ 0: how long a Refund must have
been PENDING before `reconcile-pending-refunds` asks the provider); `CRM_UNSUBSCRIBE_SECRET` (required, ≥ 32 chars, `change-me…` refused in
production — the SAME value as the API's, or every emailed unsubscribe link 404s); `CRM_EMAIL_ENABLED`
(default `false`: CRM messages in-app only; may be turned on now that the storefront unsubscribe page exists — see "CRM"); live shopping: `LIVE_STREAM_PROVIDER` (`fake`
default — in-memory, **refused when `NODE_ENV=production`** — or `cloudflare`, which requires
`CLOUDFLARE_STREAM_ACCOUNT_ID`, `CLOUDFLARE_STREAM_API_TOKEN` (Stream: Edit) and
`CLOUDFLARE_STREAM_CUSTOMER_CODE`; same values as the API's — the image sets
`NODE_ENV=production`, so a deployed worker **does not boot** without them). Blank values count as
unset. A disabled payment provider does not stop the worker: its
`payment.requested` / `refund.requested` events dead-letter with `payment provider X is not
configured`. The worker does not read `.env`: use Doppler or export.

## Deploy

dev: separate Fly app `elma-worker-dev` (`fly.toml`: no `[http_service]`, `kill_timeout 90s`); prod: the
`worker` service of the VPS compose stack (`deploy/vps/compose.yml`, `stop_grace_period 90s`, deployed by
`.github/workflows/deploy-vps.yml` — see `docs/ci-cd-plan.md` "VPS — prod API + worker"). Both use the
image from `Dockerfile` (Node 24, build context = repo root, `Dockerfile.dockerignore` beside it;
keeps the pnpm layout so workspace symlinks + the generated Prisma client resolve).
`.github/workflows/deploy-worker.yml` deploys on push to `dev`. One machine is enough;
more are safe (claims skip locked rows). Migrations are not run by the worker. Redis must be
durable (see "Live shopping → Known limits"). If a process of the former standalone live outbox
worker is still running anywhere, stop it once its BullMQ `outbox` queue is empty and before this
version starts — two dispatchers must never claim `live_session.*` together.

## Commands

```bash
pnpm --filter @workers/jobs dev        # tsup --watch + restart (needs DATABASE_URL, REDIS_URL; Mailhog for SMTP)
pnpm --filter @workers/jobs build      # tsup → dist/main.js + dist/run-job.js + dist/retry-grace.js (ESM)
pnpm --filter @workers/jobs start      # node dist/main.js
pnpm --filter @workers/jobs run-job release-payouts   # one job once, no Redis (needs DATABASE_URL, REDIS_URL set)
pnpm --filter @workers/jobs retry-grace               # re-run failed live grace jobs (needs REDIS_URL)
pnpm --filter @workers/jobs test       # Vitest + Testcontainers Postgres / Redis (Docker required)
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
refund blocks payout, wallet currency mismatch skipped, suspended vendor: no auto-complete and no payout (candidate scan and re-check under the lock) until reactivation, `held` count + `warn` lines (vendor ids and counts, no suspension reason), the race with a suspension in flight (the row's transaction waits on the vendor row, then holds the row — detected with `pg_blocking_pids`), a status UPDATE waits for a payout that locked the vendor row first, books balance (groups sum to 0, wallet =
Σ VENDOR_WALLET), retention keeps dead letters; `test/order-lifecycle.test.ts` (T11.2): SLA job — accept refund at the boundary (−1 s not due), D12 bookkeeping (Refund by the buyer, stock, zero-sum REFUND group, outbox), reminder once to owner + staff (lead boundary), ship refund, auto-deliver (`source: SYSTEM`), a row already SHIPPED at the migration gets a full window after the backfill, two parallel runs + a rerun act once, null timestamps ignored, settings window honoured; handlers — `order.paid` buyer + shop notifications and emails (also for sub-orders that left PAID before the event ran, without a deadline), free sub-order refund notice, auto-delivery copy (notification + email), `sub-order.refunded` notifications + email with reason, a failed email rolls the notifications back (no duplicates on retry), status notifications in the buyer's locale, `refund.succeeded` email; templates (new order, refunded per source incl. nothing charged + HTML escaping, refund succeeded); `refund.succeeded` written by the refund handler and the reconcile job; `test/reconcile-pending-refunds.test.ts` (fake
`lookupRefund`): SUCCEEDED → Refund + Payment REFUNDED with the ledger untouched, age threshold,
refund left to the handler while its event is pending / retrying and picked up once processed or
dead-lettered, FAILED, still PENDING (+ provider id stored from an exact answer only), NOT_FOUND
never guessed, partial keeps
the payment CONFIRMED, two runs in parallel, inexact (VNPay) answers refused on an equal-amount
sibling / retry and applied on a unique amount, a settlement during the lookup is not overwritten,
provider outage = `failed`, unaskable rows skipped; `test/refund-requested-order-level.test.ts`
(order-level refund of a duplicate payment: provider call + only that payment REFUNDED, FAILED,
idempotent redelivery, the sale payment still waits for every sub-order, mismatching event
dead-letters, payout not blocked + order escrow 0); `test/payout-tax.test.ts` (G2 / G3: HOUSEHOLD
withholding in its own zero-sum group + record + wallet `net − tax`, half-even rounding and rates read at
payout time, COMPANY untaxed, unconfirmed (NULL) type held — not a candidate, refused under the lock, released untaxed once set to COMPANY —, tax rounding to 0 still recorded, tax > net skipped without writes, concurrent
runs withhold once; payout email with the tax line, withdrawal paid / rejected emails + PAYOUT in-app notifications, wrong vendor
dead-letters, stale status skipped — the market fixture's vendors default to COMPANY so other payout
tests keep the plain D7 net); `test/scheduler.test.ts` starts a Redis 7
container: one fixed schedule per job even with two schedulers, every job runs. Live shopping
(each file starts its own Redis 7 container, `support/live.ts`; `FakeStreamProvider` +
`inspectLiveInput`): `test/live-session.test.ts` drives the handlers through the dispatcher —
provision happy / replay / skip / three races, failed race-loss retire retried, pending-input
adoption, input id committed although the event failed afterwards, retire, grace scheduling +
dedupe, bad payload and non-retryable provider error dead-lettered at once, retryable error
retried until the attempts run out; `test/live-grace.test.ts` — grace job (end, outbox row, publish
and TTLs, idempotent replay, reconnect, disconnect → reconnect → disconnect, skew re-schedule,
vendor-ended no-op), retry policy, malformed job data on real BullMQ, end to end through
`createLiveShopping` (disconnect event → delayed job → ENDED → input retired → clean close), and a
Redis outage (its container is stopped: the grace enqueue fails at once, the event is retried, the
poll returns, `close()` does not hang) and a stalled Redis (`CLIENT PAUSE … ALL`: the enqueue times
out after `COMMAND_TIMEOUT_MS`, the event is retried, `close()` returns); `test/env.test.ts` — the
live env rules. Boundaries use
one transaction (where `now()` is fixed) instead of sleeps: `support/market.ts` `setSubOrderTime`
sets timestamps relative to the DB clock.

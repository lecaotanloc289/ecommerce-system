# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 1. Mission

Build a **multi-vendor marketplace** with international reach (vi + en, VND + USD), with three clearly separated actors:

- **Customer** — browses, orders, and pays through the platform.
- **Vendor** — a regular user who applies to sell; only ACTIVE after admin approval. Manages their own products, sub-orders, and payouts.
- **Platform** — approves vendors, runs the marketplace, holds escrow, charges commission, releases payouts to vendors after the hold period.

A single order may contain products from multiple vendors → the backend automatically splits it into **sub-orders per vendor** inside one DB transaction. Funds flow through the **platform's escrow**; only after a sub-order is COMPLETED and the hold period has elapsed are funds released to the vendor's wallet (minus commission, and minus the VAT + PIT the platform withholds for household / individual shops — decision G2). The vendor owner then withdraws from the wallet to a platform-verified bank account; a platform admin approves, transfers outside the system and marks it paid (decision G3, manual — no automatic bank transfer).

This file is the **constitution**. Every PR must respect the Golden Rules and NEVER DO list. Any deviation must be justified in the PR description and the file updated accordingly.

### Implementation status (as of 2026-11-30)

- `packages/db` — done: Prisma schema (49 models, 34 enums) incl. ops fields (payment redirect/expiry, sub-order fulfilment and platform discount, `OutboxEvent.nextAttemptAt`), `Refund`, `VendorInvitation` the Zalo, vendor CRM and live-shopping tables, and the wave 11 tables (vendor bank accounts / withdrawals / tax withholdings, audit log, MFA factors + recovery codes); migrations, idempotent seed, ledger/money tests (see `packages/db/CLAUDE.md`).
- `apps/client` (`@apps/web`) — storefront on the API: catalog, search and vendor pages in RSC, SSR on Cloudflare Workers via OpenNext (D1), OAuth sign-in with in-memory session, guest + server cart (merged on sign-in), checkout (per-vendor shipping, VNPay/Stripe, coupons, payment-session polling), order pages, account, seller application and product reviews; live list/watch pages (`/live`: SSE realtime, chat, reactions, line-up products with add-to-cart); appearance panel (mode / accent / radius / text size), seasonal theming and the `/events` calendar; `/design-system` showcase (see `apps/client/CLAUDE.md`).
- `apps/admin` (`@apps/admin`) — Vite 6 + React Router 7: in-memory auth session + role guards, `@repo/sdk` with `useApiMutation` (stable Idempotency-Key), `admin.*` i18n; vendor portal (`/vendor/*`: dashboard, products, orders with fulfilment actions, shipping, live studio, CRM, Zalo, wallet, staff + invitations) and platform console (`/platform/*`: applications, vendors, products, orders, refunds, live oversight, CRM campaigns, seasonal events, settings, users, audit log); 2FA gate after sign-in + `/security` (own 2FA, login sessions), shop audit log for owners; ESLint + Vitest (see `apps/admin/CLAUDE.md`).
- `server` (`@server/api`) — NestJS 11 + Fastify API: OAuth + JWT + rotating refresh, `@Idempotent()`, Redis rate limit, cursor pagination, Zod env, OpenAPI export; modules for me/addresses, cart, public catalog, vendor catalog + shipping methods, vendor applications (KYC), checkout + customer orders, vendor fulfilment + wallet, presigned uploads, payment webhooks + confirmation, refunds, reviews, vendor staff, platform admin, Zalo, vendor CRM and live sessions (Cloudflare Stream webhooks, SSE realtime chat / reactions / viewers), append-only audit log of every platform / vendor mutation, admin TOTP 2FA and login-session management (T11.5); ESLint, Jest with a Testcontainers harness (see `server/CLAUDE.md`).
- `workers/jobs` (`@workers/jobs`) — outbox dispatcher (claims only event types it has a handler for, `FOR UPDATE SKIP LOCKED`, exponential backoff, dead-letter after 10 attempts) with handlers for `payment.requested` (provider session via `@repo/payments`, or the zero-amount confirmation), `refund.requested` (provider refund → Refund SUCCEEDED / FAILED / PENDING, Payment REFUNDED when fully refunded) and transactional emails (nodemailer, vi/en via `@repo/i18n`); BullMQ repeatable jobs `expire-unpaid-orders`, `auto-complete-sub-orders`, `release-payouts` (D7 payout ledger + wallet credit), `reconcile-pending-refunds` (provider lookup of PENDING refunds), `outbox-retention`, plus `run-job` for one-off runs; Vitest + Testcontainers; own Dockerfile / Fly app `elma-worker-dev`, prod on the VPS compose stack (`deploy/vps/`, `deploy-vps.yml`) (see `workers/jobs/CLAUDE.md`).
- `packages/core` — Money utility, branded ULID ids, Prisma-mirrored enums, error catalog, Zod schemas for every MVP shape, pricing engine (D5–D8), escrow/refund ledger postings (D3/D7/D12), sub-order state machine (D11), seasonal event calendar with Vietnamese lunar dates, Vitest (see `packages/core/CLAUDE.md`).
- `packages/i18n` — vi/en catalogs (storefront, admin, transactional emails), typed translator, error-code translations for every core code, money/date formatters; consumed by the storefront, admin and `workers/jobs` (see `packages/i18n/CLAUDE.md`).
- `packages/ui` — shadcn/ui base components on design tokens (Tailwind v4).
- `packages/sdk` — done: OpenAPI pipeline + `createApiClient` (openapi-fetch; Bearer, auto Idempotency-Key, single-flight 401 refresh); `pnpm sdk:generate`, CI drift check (see `packages/sdk/CLAUDE.md`).
- `workers/zalo` — Zalo session keeper + automated order messages per shop (zca-js QR login, encrypted sessions, Redis leases, keep-alive, paced sending with retries); the API side is `server/src/zalo/` (see `workers/zalo/CLAUDE.md`).
- `e2e` (`@repo/e2e`) — Playwright smoke flows (`00`–`05`) over the whole stack on a throwaway database: guest cart → two-vendor checkout (fake gateway, signed VNPay IPN) → fulfilment → auto-complete + payout → vendor application approval; run by `pnpm e2e` and CI `e2e.yml` (see `e2e/CLAUDE.md`).
- `packages/payments` — `PaymentProvider` interface + VNPay (v2.1.0 HMAC-SHA512 pay URL, IPN/return verify, merchant-webapi refund) and Stripe (Checkout Session, `constructEvent` webhook verify, refunds) adapters; config via factory params, injectable `fetch` / Stripe client; ESLint + Vitest (see `packages/payments/CLAUDE.md`).
- `packages/streaming` (`@repo/streaming`) — Cloudflare Stream live-input adapter + in-memory fake, timing-safe webhook verification (see `packages/streaming/CLAUDE.md`).
- Live-shopping side effects run in `@workers/jobs` too (one outbox worker for the whole platform): `live_session.*` handlers (provision / retire Cloudflare live inputs) and the BullMQ `live-disconnect-grace` queue (disconnect-grace auto-end) (see `workers/jobs/CLAUDE.md` "Live shopping").
- Vendor CRM (wave 7) — backend done: customer 360 / segments / tags / notes, post-purchase automations config, segment campaigns with coupons, customer notifications + per-shop consent + unsubscribe (see `docs/superpowers/plans/2026-11-23-vendor-crm.md`). Delivery (K5) runs in `@workers/jobs`: automation scheduling on `sub-order.delivered` / `.completed`, campaign start, per-message send with send-time re-checks (in-app; email behind `CRM_EMAIL_ENABLED`, default off, may be turned on; RFC 8058 one-click unsubscribe). Storefront (T9.3): navbar notification bell, `/account/notifications`, `/account/preferences` (per-shop opt-in / opt-out) and the public `/{locale}/unsubscribe` page (see `apps/client/CLAUDE.md` "Customer CRM"). Admin CRM screens: `/vendor/crm/*` (customers, segments, automations, campaigns) and `/platform/crm` (see `apps/admin/CLAUDE.md` "Vendor CRM").
- Seasonal events (T8.8, decision H8) — admin-managed: table `seasonal_event_settings` (`SeasonalEventSetting`, 43rd model; on/off + featured category ids per calendar event, no row = on with nothing featured), `GET /v1/seasonal-events` (public) + `GET/PUT /v1/platform/seasonal-events[/:eventId]` (PLATFORM_ADMIN) in `server/src/seasonal-events/`, admin page `/platform/seasonal-events`; the storefront only themes enabled events and takes its picks from the featured categories (top-rated products when none).
- Hardening (wave 10, `docs/superpowers/plans/2026-11-26-completion-and-hardening.md` T10.1–T10.4, decisions H10–H13): real ESLint (`--max-warnings 0`) in every workspace; every `/v1/platform/*` route re-checks the caller's platform role in the DB (`PlatformRoleGuard`), moderation of one's own shop is refused, Zalo routes re-check vendor membership, sessions are scoped to the app that started them (admin users sign in again once after deploy); commission takes the **highest** category override (H13); stock hoarding is capped (5 unpaid orders / 24 h per account + vendor-set `Product.maxPerCustomer`, H12); auto-complete and payouts hold for suspended vendors (vendor row locked); request log keeps allow-listed headers only and never the query; security headers on both frontends; daily presign quotas; `SSR_CLIENT_KEY` and `API_PROXY_SECRET` required in production; non-root, digest-pinned Docker images and SHA-pinned GitHub Actions; graceful SIGTERM drain + bounded Redis / outbound calls; indexes and rating counters for search, rating sort and payouts; storefront fonts self-hosted and admin portals code-split. Known gaps: no OAuth PKCE yet, multi-account hoarding on products without a limit, no orphan cleanup for unused uploads (see each workspace's `CLAUDE.md`).
- Payouts + tax withholding (T11.1, decisions G2 / G3 of `docs/superpowers/plans/2026-11-30-marketplace-gaps.md`; D15 partly replaced) — `release-payouts` withholds VAT + PIT (settings bps, half-even, base = subtotal − vendor discount) for HOUSEHOLD / INDIVIDUAL shops in its own zero-sum `TAX_WITHHOLDING` group and records it in `vendor_tax_withholdings`; manual withdrawals (`server/src/payouts/`: owner bank account + request / cancel; admin approve / reject / mark paid / transfer-failed (APPROVED → back to the wallet, with an explicit "nothing was transferred"), transfer CSV, versioned bank verification, taxpayer type, tax report + CSV); admin screens `/vendor/wallet`, `/platform/payouts`, `/platform/tax`, payout settings on `/platform/vendors`. Shops that predate T11.1 have no confirmed taxpayer type (NULL): their payouts are held until an admin sets it (new shops default to HOUSEHOLD). Rates and base await the owner's accountant; no e-invoice, no automatic bank transfer.
- Order lifecycle (plan 2026-11-30 T11.2, decisions G5 / G6 — orders never get stuck, typed notifications): the shop rejects a PAID / PROCESSING sub-order (`POST /v1/vendor/sub-orders/:id/reject`) and the buyer cancels a PAID one (`POST /v1/orders/:orderId/sub-orders/:id/cancel`), both with a fixed reason code (`SubOrderRefundReason`) + note, both refunding the whole sub-order through the ONE shared D12 refund (`@repo/db` `refundSubOrderInTx`, also used by the admin refund and the worker). SLA windows in `PlatformSettings` (`vendorAcceptHours` 48, `vendorShipHours` 72, `autoDeliverDays` 14) are enforced by the worker job `enforce-sub-order-sla` (SYSTEM refund past accept / ship, one "accept soon" reminder, SHIPPED → DELIVERED). `Notification.type` (CRM / ORDER / PAYOUT / SYSTEM) + `audience` (CUSTOMER / VENDOR) + `data`; order notifications (buyer: status changes; shop owner + staff: new order, deadline soon, refunded) and emails (new order → shop, rejected / cancelled / refund succeeded → buyer) are written by `@workers/jobs` from outbox events. Vendor portal: reject dialog, deadline countdown, notification bell; storefront: cancel dialog, refund reason, buyer-only notifications.
- Content admin (T11.3, plan `docs/superpowers/plans/2026-11-30-marketplace-gaps.md`): platform category tree management (`/v1/platform/categories`: create, vi/en texts + commission override, move with cycle check, archive / restore — archived categories leave the storefront —, delete when empty), per-vendor commission override (`PUT /v1/platform/vendors/:id/commission`), coupon management for the platform (`/v1/platform/coupons`) and shops (`/v1/vendor/coupons`, owner writes; value fields frozen once redeemed), exact checkout price preview (`POST /v1/cart/price-preview`, same `priceOrder` path as checkout, no stock / coupon writes) and the shop profile (`GET/PUT /v1/vendor/profile`: banner via upload purpose `vendor-banner`, return / shipping policies vi + en, support hours) shown on the storefront shop page; admin pages `/platform/categories`, `/platform/coupons`, `/vendor/coupons`, `/vendor/settings` and a CRM voucher picker; migration `20261130120000_add_catalog_admin_fields` (`categories.archived_at` + vendor profile columns).
- Accounts & legal (T11.4, decisions G7 / G8) — `User.status` `ACTIVE` / `BANNED` / `DELETED` (enum `UserStatus`) + `termsVersion` / `termsAcceptedAt`, `VendorApplication.sellerAgreementVersion`; `TERMS_VERSION` / `SELLER_AGREEMENT_VERSION` in `@repo/core`. Ban / unban + user detail (`/v1/platform/users/:id[/ban|/unban]`, PLATFORM_ADMIN, admin page `/platform/users/:id`): a banned user is refused at OAuth login and refresh, and live access tokens are cut off by a Redis flag checked in `JwtAuthGuard`. `POST /v1/me/delete` anonymises the account in place (orders + snapshots kept for accounting; refused while orders / refunds are open, a shop is owned, an application is pending or a platform role is held), `GET /v1/me/export` (JSON), `POST /v1/me/accept-terms` (checkout requires the current version). Storefront: draft legal / help pages (`/terms`, `/privacy`, `/cookies`, `/returns-policy`, `/shipping-policy`, `/seller-agreement`, `/about`, `/contact`, `/faq` — **drafts, a lawyer must review them before launch**), cookie banner, terms prompt, account data section (see `server/CLAUDE.md` "Accounts & legal", `apps/client/CLAUDE.md` "Legal pages, cookies, terms, account data").
- Analytics (T11.6, decision G11) — reports computed on read from Postgres (no warehouse; 60 s Redis cache; Vietnam calendar days; one currency per response): `GET /v1/platform/analytics/summary|timeseries|top-vendors|top-categories|queues`, `GET /v1/vendor/analytics/summary|timeseries|top-products` (wallet / payout figures owner only) and `GET /v1/vendor/sub-orders/counts` in `server/src/analytics/`; the `/platform` and `/vendor` dashboards show KPIs, a daily SVG chart, rankings and CSV export, and exact queue counts (see `server/CLAUDE.md` "Analytics", `apps/admin/CLAUDE.md` "Analytics dashboards").

Same-origin API (decision H3): the deployed frontends and the API are different sites, so each frontend serves the API under its own origin — browsers call relative `/v1/*`, which the storefront route handler (`apps/client/src/app/v1/[...path]/route.ts`) and the admin Pages Function (`apps/admin/functions/v1/[[path]].ts`) forward to the API via `@repo/sdk/proxy`; the refresh and OAuth state cookies are first-party and the OAuth callback returns to the origin of the app that started the login. Sign-in on the deployed apps still depends on configuration outside the repo: `OAUTH_CALLBACK_ORIGIN_WEB|ADMIN` + `API_PROXY_SECRET` on the API / Worker / Pages project and the redirect URIs in the Google / Facebook consoles (see `docs/ci-cd-plan.md` "Same-origin `/v1` proxies").

Per-workspace state lives in each workspace's own `CLAUDE.md`. Business tunables (commission %, hold period, refund window) live in `PlatformSettings`, so their final values don't block code.

---

## 2. Tech stack (detailed)

**Monorepo**

- pnpm workspaces + Turborepo (cache + pipeline `build → typecheck → lint → test`)

**App / server stacks** — details live in each workspace's own `CLAUDE.md`:

- **Storefront** — `apps/client/CLAUDE.md` (package `@apps/web`): Next.js 15 App Router, next-intl, Tailwind v4 via `@tailwindcss/postcss`.
- **Admin** — `apps/admin/CLAUDE.md` (`@apps/admin`): Vite 6 + React Router 7, Zustand, Tailwind v4 via `@tailwindcss/vite`.
- **API** — `server/CLAUDE.md` (`@server/api`): NestJS 11 + Fastify `/v1`, Passport OAuth + JWT, nestjs-zod, BullMQ, OpenAPI → `@repo/sdk`.

**Database**

- PostgreSQL 16, Prisma 6
- `pg_trgm` + `tsvector` for product search; JSONB for variant attributes
- Prisma Client is a **singleton** inside `packages/db` and never exposed outside it
- Migrations: `prisma migrate dev` (local), `prisma migrate deploy` (prod). **Forward-only**

**Cache, Queue, Storage**

- Redis 7: session denylist, rate limiting, BullMQ
- S3-compatible storage: R2 (prod) or RustFS (local docker; MinIO images are no longer pullable) for product images and KYC documents

**Payment**

- VNPay (VN domestic), Stripe (international). Separated via a `PaymentProvider` interface in `packages/payments`. Webhook handlers in `server/` verify signatures and write to outbox.

**Quality gates**

- ESLint flat config (`@repo/config/eslint`), Prettier, `lint-staged`, `husky`, `commitlint` (Conventional Commits)
- CI: GitHub Actions running `lint → typecheck → test → build`

---

## 3. Monorepo map

```
ecommerce-system/
├── apps/                          User-facing UI surfaces (each has its own CLAUDE.md)
│   ├── client/                    Next.js 15 storefront, package `@apps/web` (customer-facing, i18n vi/en, public)
│   └── admin/                     Vite + React dashboard, package `@apps/admin` (platform admin + vendor portal)
├── server/                        Backend API (NestJS + Fastify), single workspace, package `@server/api`.
│                                   Versioned /v1, OpenAPI exposed. Code in `server/src/`.
│                                   Async work lives OUTSIDE this workspace, in `workers/`.
├── workers/                       Background processes (no HTTP); never import from server/ or apps/.
│   └── jobs/                      `@workers/jobs`: the only outbox dispatcher → payment sessions, refunds,
│                                  emails, CRM, live-shopping `live_session.*` (live inputs, grace
│                                  auto-end); scheduled jobs (payment expiry, auto-complete, payouts).
│   └── zalo/                      `@workers/zalo`: holds shops' Zalo sessions (zca-js) + sends automated
│                                  order messages from `zalo_messages` (roadmap D16).
├── e2e/                           `@repo/e2e`: Playwright smoke flows over the whole stack (boots API,
│                                  worker, storefront, admin on a throwaway DB; see e2e/CLAUDE.md).
├── packages/                      Shared libraries
│   ├── core/                      Domain layer: Zod schemas, types (z.infer), enums, error codes,
│   │                              Money utility, ID brands, shared constants.
│   │                              MUST NOT import from apps/* or server/*.
│   ├── ui/                        shadcn/ui components + Tailwind preset. Used by web + admin.
│   │                              Pure components: no API calls, no awareness of auth.
│   ├── db/                        Prisma schema (DB source of truth), client singleton, seed,
│   │                              migrations. Repository layer lives here or in server/src/*.repository.ts
│   ├── sdk/                       Typed API client (generated from OpenAPI via openapi-typescript + openapi-fetch).
│   │                              Re-exports Zod response schemas so web/admin can parse responses.
│   ├── payments/                  PaymentProvider interface + VNPay / Stripe adapters.
│   │                              Pure logic, no DB access; injected into `server/` services.
│   ├── streaming/                 Live video provider abstraction: Cloudflare Stream adapter + fake,
│   │                              webhook verification. Pure logic, no DB; used by `server/` and `workers/`.
│   ├── i18n/                      Messages vi/en (typed TS catalogs), translator, formatters (currency, date).
│   │                              Follows next-intl conventions, shared between web and admin.
│   └── config/                    Shared ESLint / TS / Tailwind / Prettier / commitlint configs.
├── docker-compose.yml + docker/   Local Postgres + Redis + RustFS (S3) + Mailhog
├── turbo.json
├── pnpm-workspace.yaml
├── .env.example                   (NEVER commit real .env)
└── CLAUDE.md                      (this file)
```

**Dependency rules:**

```
apps/*      → packages/*           (OK)
server      → packages/*           (OK)
workers/*   → packages/*           (OK)
packages/*  → packages/*           (OK, in dependency direction: core → ui/i18n/db/sdk/payments/streaming; no cycles)
apps/*      ↔ apps/*               (FORBIDDEN — share via packages/*)
apps/*      ↔ server               (FORBIDDEN — frontends call HTTP via @repo/sdk)
workers/*   ↔ server | apps/*      (FORBIDDEN — workers talk to the API only through the DB / outbox)
packages/*  → apps/* | server | workers/* (FORBIDDEN — packages don't depend on consumers)
```

---

## 4. Data flow (Web → Server → DB)

Worked example: **a customer checks out a cart containing items from 2 vendors** (representative of any mutation).

```
[Browser]
   │  1. User clicks Checkout. UI validates the form with CheckoutSchema (packages/core).
   ▼
[apps/web RSC / Server Action]
   │  2. Server Action calls sdk.orders.checkout(payload) — typed, already schema-conformant.
   │     Headers: Authorization: Bearer <accessJwt>, Idempotency-Key: <ulid>
   ▼
[server  POST /v1/orders/checkout]
   │  3. Middleware: helmet, cors(credentials), rate-limit, request-id (pino).
   │  4. JwtAuthGuard → verifies access token → req.user = { id, roles, vendorId? }
   │  5. RolesGuard @Roles('CUSTOMER') → allow
   │  6. ZodValidationPipe → parses body against CheckoutSchema; reject 422 on failure.
   │  7. OrdersController.checkout → CheckoutService.checkout(userId, dto, idemKey)
   ▼
[CheckoutService — orchestration]
   │  8. Idempotency check via Redis (idemKey → stored response if already processed);
   │     Order.idempotencyKey (unique) is the DB backstop.
   │  9. Open a Prisma $transaction:
   │       a. Group items by vendorId; lock coupons (FOR UPDATE) and price the order (core priceOrder)
   │       b. Reserve inventory (UPDATE ... WHERE stock_on_hand - stock_reserved >= qty)
   │       c. INSERT Order (parent) + N SubOrder (one per vendor) + OrderItems + CouponRedemptions
   │       d. INSERT Payment (PENDING, attempt 1) — NO ledger yet: escrow IN is written when the
   │          payment is confirmed (step 14, roadmap D3)
   │       e. INSERT OutboxEvent rows (order.created, payment.requested)
   │  10. Commit. Return Order DTO (parsed through a Zod response schema).
   ▼
[Worker (BullMQ)]
   │  11. Consume outbox: create a payment session via the VNPay/Stripe adapter (packages/payments).
   │  12. Worker stores Payment.redirectUrl; web polls GET /v1/orders/:id/payment (202 → 200)
   │      and redirects the browser.
   ▼
[Payment gateway]
   │  13. User pays → gateway POSTs to /v1/payments/webhook/:provider.
   │  14. API verifies signature, writes LedgerEntry (payment CONFIRMED), updates SubOrder status.
   │  15. Outbox: order.paid → notify customer + vendors (email/Zalo).
   ▼
[Hold period elapses (cron / scheduler)]
   │  16. Job scans SubOrders that are COMPLETED past the hold window
   │      → computes net = subtotal + shipping − vendor discount − commission (roadmap D7).
   │  17. Writes LedgerEntry (escrow OUT → vendor wallet, PAYOUT_OUT) + for household / individual
   │      shops a TAX_WITHHOLDING group (wallet → TAX_PAYABLE, G2) + wallet credit (net − tax);
   │      outbox payout.released.
   ▼
[Withdrawal (vendor owner → platform admin, G3)]
   │  18. POST /v1/vendor/withdrawals: wallet locked, ≤ balance, verified bank account, one open
   │      request → LedgerEntry WITHDRAWAL (wallet → PAYOUT_CLEARING) + wallet debit.
   │  19. Admin approves, transfers outside the platform, marks paid with the transfer reference
   │      → WITHDRAWAL_PAID (PAYOUT_CLEARING → VENDOR_BANK); reject / cancel / transfer failed
   │      → WITHDRAWAL_REVERSAL (back to the wallet). Outbox vendor.withdrawal.paid / .rejected → owner email.
```

**Principles enforced by this flow:**

- **One schema, three usages:** form (web) — pipe (api) — type (sdk). All three reference `packages/core`.
- **Multi-write is always inside `$transaction`** (order + sub-orders + inventory + ledger + outbox).
- **Side effects go through the Outbox**, never directly in the request thread.

---

## 5. Golden Rules (10)

1. **One Zod schema, one source of truth.** All shapes (request, response, DB DTO, form) are defined in `packages/core/schemas/*`. Types are derived via `z.infer`. Do NOT write duplicate interfaces.

2. **Money is an integer in the smallest unit.** VND is stored as integer (đồng), USD as cents. All operations go through the `Money` utility in `packages/core/money`. NEVER use floating-point numbers for money.

3. **Every mutation is idempotent.** Clients send an `Idempotency-Key` (ULID) for POST/PUT/PATCH; the server checks Redis before processing. Mandatory for `/orders/checkout` and `/payments/*`.

4. **Order is the aggregate root, split per vendor inside one transaction.** A multi-vendor cart yields N sub-orders inside a single `prisma.$transaction`. Inventory reservation is atomic (`UPDATE ... WHERE stock >= qty`).

5. **OAuth only.** No email/password endpoint. Access JWT lasts 15m (kept in memory), refresh token 30d (HttpOnly + Secure + SameSite=Lax cookie), rotated on every refresh, revoked on logout. MVP providers: Google + Facebook.

6. **Authorization by role + ownership.** Every protected endpoint declares `@Roles(...)`. Vendor queries always filter by `vendorId = req.user.vendorId` in the service layer — NEVER trust a client-supplied vendorId.

7. **i18n is required from day one.** All user-facing text goes through `packages/i18n` (vi/en). API responses carry `errorCode` + `params`; the frontend translates. Do NOT hardcode strings in components or API responses.

8. **Migrations are forward-only and reviewed.** Created with `pnpm db:migrate dev`. Never edit an applied migration. Destructive changes (drop column, rename) require a 2-phase migration: ship code that reads both → migrate → cleanup migration.

9. **Side effects go through the Outbox.** Email, webhooks, payouts, notifications — write to `outbox_events` inside the same transaction as the business change; a BullMQ worker dispatches them. Do NOT `await externalApi()` in the request thread. _Exception:_ automated Zalo messages use their own outbox table `zalo_messages` (same transaction, written by `queueZaloMessages` / `queueZaloStatusMessages` in `server/src/zalo/`, delivered by `workers/zalo`) because they need a per-row send time (post-delivery care), per-shop session affinity and a vendor-visible send log.

10. **CI gate must pass.** `pnpm lint && pnpm typecheck && pnpm test && pnpm build` must be green before merge. The pre-commit hook runs `lint-staged` (Prettier on staged files) + `lint` and `typecheck` on every workspace changed since `HEAD` and its dependents (`turbo run lint typecheck --filter=...[HEAD]`).

---

## 6. NEVER DO (anti-patterns)

- **Do not use `any`, `as unknown as`, `@ts-ignore`, or `eslint-disable`.** If the type is hard, parse via Zod or write a type guard.
- **Do not import across workspaces** (`apps/web` ↔ `apps/admin`, `apps/*` ↔ `server`). Share via `packages/*`.
- **Do not let Prisma Client leak outside `packages/db`.** Controllers, services, and components must not import `PrismaClient` directly — only `PrismaService` injected into the `server` workspace.
- **Do not roll your own auth flow.** OAuth uses Passport strategies; JWT uses `@nestjs/jwt`. Do not verify signatures manually.
- **Do not store refresh tokens or sensitive data in `localStorage`/`sessionStorage`.** Refresh tokens go in HttpOnly cookies. Access tokens stay in memory (TanStack Query / a non-persisted Zustand slice).
- **Do not put business logic in controllers.** Controllers orchestrate: request → guard → pipe → service. Logic lives in services/domain.
- **Do not hardcode price, currency, FX rate, or commission %.** Read from DB (`PlatformSettings`) or env, format via `Money` + `@repo/i18n`.
- **Do not skip transactions for multi-write operations.** Order creation, payouts, inventory moves — always `$transaction`.
- **Do not trust client-supplied `vendorId`, `userId`, `role`, or `price`.** Take these from `req.user` or re-query the DB.
- **Do not `console.log` in production code.** API uses `pino`; web/admin use a dev-only logger wrapper.
- **Do not commit `.env*`, `*.pem`, keys, tokens, or KYC files.** Only commit `.env.example`.
- **Do not use floats for money** (see Golden Rule #2).
- **Do not `await externalApi()` in the request thread** — use the Outbox + worker (Golden Rule #9).
- **Do not build generic CRUD endpoints.** Endpoints reflect business use cases (`POST /vendor-applications/:id/approve`, not `PATCH /vendors/:id` with `{status: 'ACTIVE'}`).
- **Do not put secrets in the client bundle.** Anything `NEXT_PUBLIC_*` / `VITE_*` is **public** — treat it as leaked.

---

## 7. Naming conventions

| Scope               | Convention                                                                                   | Example                                                   |
| ------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| File                | kebab-case                                                                                   | `product-card.tsx`, `vendor-payout.service.ts`            |
| React component     | PascalCase export                                                                            | `export function ProductCard()`                           |
| React hook          | `useXxx`                                                                                     | `useCartQuery`, `useCurrentVendor`                        |
| Zod schema          | `XxxSchema`                                                                                  | `CheckoutSchema`, `VendorApplicationSchema`               |
| Type from schema    | `Xxx = z.infer<typeof XxxSchema>`                                                            | `type Checkout = z.infer<typeof CheckoutSchema>`          |
| NestJS class        | `XxxController` / `XxxService` / `XxxModule` / `XxxRepository`                               | `OrdersService`                                           |
| Prisma model        | PascalCase, **singular**                                                                     | `Product`, `Order`, `OrderItem`, `SubOrder`               |
| DB table (physical) | snake_case, **plural** via `@@map`                                                           | `@@map("order_items")`                                    |
| Enum (Prisma + TS)  | SCREAMING_SNAKE_CASE values                                                                  | `OrderStatus.AWAITING_PAYMENT`                            |
| API route           | kebab-case, plural noun, versioned                                                           | `POST /v1/vendor-applications`                            |
| Env var             | SCREAMING_SNAKE_CASE                                                                         | `DATABASE_URL`, `GOOGLE_OAUTH_CLIENT_ID`                  |
| i18n key            | dot-namespaced; namespaces + error codes kebab, UI leaf keys camelCase                       | `checkout.error.out-of-stock`, `common.addToCart`         |
| Branch              | `feat/`, `fix/`, `chore/`, `refactor/`                                                       | `feat/vendor-payout-cron`                                 |
| Commit              | Conventional Commits                                                                         | `feat(orders): split multi-vendor cart into sub-orders`   |
| Workspace package   | `@apps/<n>` (UI), `@server/<n>` (backend), `@workers/<n>` (background), `@repo/<n>` (shared) | `@apps/web`, `@server/api`, `@workers/jobs`, `@repo/core` |
| ID                  | ULID (text), brand type per entity                                                           | `type OrderId = Brand<string, 'OrderId'>`                 |
| Boolean             | `is/has/can/should` prefix                                                                   | `isActive`, `hasShipped`, `canRefund`                     |
| Money field         | suffix `_amount` + `_currency`                                                               | `subtotal_amount`, `subtotal_currency`                    |

---

## 8. AI CODING BEHAVIOR

### Read Before Code

- Read target file + files that import/export from it.
- Read local `CLAUDE.md` + `MEMORY.md` in the target package.
- If editing a function, grep all callers before changing signature.

### Think → Simplify → Surgery

- **Think:** State assumptions. If multiple interpretations, present them — don't pick silently. If unclear, ask.
- **Simplify:** No features beyond what was asked. No speculative abstractions. If 200 lines could be 50, rewrite.
- **Surgery:** Touch only what's needed. Match existing style. Remove only orphans YOUR changes created. Every changed line must trace to the request.

### Verify

For multi-step tasks, state a plan with checks:

```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
```

Example:

```
1. Add coupon_redemption table         → verify: pnpm db:migrate dev; schema diff matches
2. Wire applyCoupon() in checkout svc  → verify: unit tests (valid + expired + max-use) pass
3. Render coupon input on cart page    → verify: e2e checkout-with-coupon flow green
```

Verification must produce **evidence** (command output, test result, screenshot). Never claim "done" / "fixed" / "passing" from inference alone.

---

## 9. Database migration

**Workflow**

- Develop: `pnpm db:migrate dev --name <kebab-case-description>` (generates SQL + applies to local DB).
- Review: the PR diff must include the new SQL file under `packages/db/prisma/migrations/`.
- Deploy: `pnpm db:migrate deploy` (CI/CD, no regeneration, idempotent).
- Reset local: `pnpm db:reset` (drop + reapply + seed) — local only.

**Naming**

- Folder: `YYYYMMDDHHMMSS_kebab-case-description` (Prisma default).
- Description starts with a verb: `add_coupon_table`, `backfill_vendor_status`, `drop_legacy_price_column`.

**Destructive changes are two-phase**
Never rename or drop in a single migration:

1. **Migration A** — add the new column/table; ship app code that writes to both new + old and reads from either.
2. **Migration B** — once old data is fully migrated and read traffic uses the new path, drop the old. Ship in a later release.

**Seed data**

- `packages/db/src/seed.ts` — idempotent: roles, `PlatformSettings`, demo users, sample vendors/products/categories, sample coupons.
- Runs via `pnpm db:seed`. Used by local dev and CI integration tests. NEVER run against production.

**Shadow database**

- Prisma uses an automatic shadow DB during `migrate dev` to detect drift. Do not disable it.

**Tunables live in DB, not in enums**

- `commission_bps`, `hold_period_days`, `refund_window_days`, `max_coupon_stack` belong in the `PlatformSettings` table so they can be tuned without redeploying. Never bake them into TypeScript enums or migration constants.

**Forbidden**

- Editing a migration that has been merged (open a new one instead).
- Hand-written SQL outside migration files for schema changes.
- Skipping the shadow DB or running `prisma db push` against any environment other than a throwaway local one.

---

## 10. Testing

**Pyramid**

- **Unit (Vitest, per `packages/*`):** pure functions, schema validation, Money math, payment adapter logic with mocked HTTP. Fast (<1s per file).
- **Integration (Jest, in `server/`):** services that hit DB via Testcontainers (Postgres + Redis; RustFS for the storage spec) — one harness, `server/test/support/`. Covers transaction rollback, idempotency replay, outbox publishing, role + ownership guards.
- **E2E (Playwright, in the `e2e/` workspace `@repo/e2e`):** smoke flows only, against the real API + worker + storefront + admin on a throwaway DB (see `e2e/CLAUDE.md`): guest cart → sign-in merge (minted refresh cookie, no OAuth), 2-vendor checkout → signed VNPay IPN → paid, vendor accept/ship/deliver + customer confirm, payout job → exact wallet net, admin approves a vendor application. CI: `.github/workflows/e2e.yml` (PRs into `prod` + manual dispatch).

**What to test**

- Every Zod schema: at least 1 valid + 1 invalid case.
- Every NestJS guard / pipe / interceptor.
- `Money`: zero, negative, currency mismatch, rounding boundaries.
- Order checkout: single-vendor, multi-vendor split, out-of-stock, idempotency replay, coupon stacking.
- Payout: hold-period boundary, refund reverses the ledger, commission math correctness.
- OAuth callback: new user (auto-create), returning user, account linking by verified email.

**What NOT to test**

- Prisma itself, NestJS framework code, third-party libraries.
- Trivial getters/setters.
- UI snapshots (brittle — prefer accessibility-based queries).

**Running**

- All: `pnpm test`
- One workspace: `pnpm --filter @repo/core test`
- Single file: `pnpm --filter @server/api test -- order.service.spec.ts`
- Watch mode: append `-- --watch`
- E2E: `pnpm e2e` (headless; builds + boots the whole stack, needs Postgres + Redis) · headed: `pnpm e2e:headed` · one flow: `pnpm e2e -- -g payout`

**Coverage**

- No strict %, but reviewers reject PRs that add a service with zero tests.
- Branch coverage focus: order, payment, payout, coupon, refund — wherever money flows.

---

## 11. Business domain

### Actors and roles

| Role             | Owns                                                      | Can do                                                                                                                |
| ---------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `GUEST`          | nothing                                                   | Browse, search, view product, view category, view vendor page, manage a guest cart in `localStorage`                  |
| `CUSTOMER`       | `User`, `Address[]`, `Cart`, `Order[]`                    | All of GUEST + checkout, manage addresses, apply coupons, view order history, write reviews, apply to become a vendor |
| `VENDOR_OWNER`   | `Vendor` + products + sub-orders + payouts of that vendor | Manage own catalog, fulfill sub-orders, view payouts, invite `VENDOR_STAFF`                                           |
| `VENDOR_STAFF`   | scoped to vendor                                          | Subset of `VENDOR_OWNER`, no payout access                                                                            |
| `PLATFORM_STAFF` | global, mostly read                                       | Review vendor applications, moderate products, inspect orders/disputes                                                |
| `PLATFORM_ADMIN` | everything                                                | `PLATFORM_STAFF` + change platform settings, manage roles, issue refunds                                              |

### Where each role lives (workspace mapping)

| Role                               | Primary surface                     |
| ---------------------------------- | ----------------------------------- |
| `GUEST`, `CUSTOMER`                | `apps/web` (storefront)             |
| `VENDOR_OWNER`, `VENDOR_STAFF`     | `apps/admin` → `/vendor/*` routes   |
| `PLATFORM_STAFF`, `PLATFORM_ADMIN` | `apps/admin` → `/platform/*` routes |

`server/` (HTTP, package `@server/api`) serves all roles via REST; webhooks (payment, OAuth callback, Cloudflare Stream) terminate here. Async work (outbox dispatch, emails, payment sessions, provider refunds; scheduled payment expiry, auto-complete and payouts) and live-session side effects run in `workers/jobs` (`@workers/jobs`) — not nested inside `server/`.

### Customer journey (features in scope for MVP)

The 10-step storefront feature spec (OAuth sign-in, browse, search, product detail, categories, cart, addresses, shipping methods, coupons, payment methods) lives in **`apps/client/CLAUDE.md`** — that surface owns it. Server-side rules referenced there are enforced by the Golden Rules and the entity model below.

### Key entities (high-level — schema details live in `packages/db/prisma/schema.prisma`)

```
User ─── OAuthIdentity[]            (provider, providerUserId, emailVerified)
     ─── status ACTIVE / BANNED / DELETED (G7; DELETED = anonymised in place), termsVersion
     ─── Address[]
     ─── Cart ─── CartItem[]
     ─── Order[]
     ─── Vendor?                    (only if application APPROVED)
     ─── Review[]

Vendor ─── Product[]
       ─── ShippingMethod[]
       ─── Wallet                   (balance from released escrow, net of withheld tax; = Σ VENDOR_WALLET ledger)
       ─── VendorBankAccount?       (payout account: copied from the application, verified by an admin)
       ─── VendorWithdrawal[]       (REQUESTED → APPROVED → PAID, or REJECTED / CANCELLED; bank snapshot)
       ─── VendorTaxWithholding[]   (one per payout of a HOUSEHOLD / INDIVIDUAL shop: base, VAT, PIT)
       ─── taxpayerType             (HOUSEHOLD default / INDIVIDUAL / COMPANY; NULL = not confirmed, payouts held — G2)
       ─── SubOrder[]
       ─── VendorApplication        (PENDING → APPROVED / REJECTED)
       ─── VendorInvitation[]       (staff invite: email lowercased, tokenHash, expiresAt; accepted / revoked)
       ─── ZaloAccount?             (one per shop, ACTIVE / EXPIRED / DISCONNECTED; credentials encrypted)
       ─── ZaloMessageTemplate[]    (one per (vendor, event); no row = disabled)

Product ─── ProductVariant[] ─── Inventory   (per warehouse if needed)
        ─── ProductImage[]
        ─── Category[]               (m2m via product_categories)

Category ─── parent? + Category[]    (self-referential tree)
         ─── CategoryTranslation[]   (locale → name, slug)

Order (parent, customer-facing)
  ├── SubOrder[]                     (one per vendor)
  │     ├── OrderItem[]              (price + title snapshot at checkout)
  │     ├── ShippingMethod (chosen)
  │     ├── ShippingAddress          (snapshot of Address at checkout)
  │     ├── CouponRedemption[]       (vendor-scoped coupons)
  │     ├── Refund[]                 (admin refund of the whole sub-order: amount, status
  │     │                             PENDING / SUCCEEDED / FAILED; at most one non-FAILED)
  │     ├── ZaloMessage[]            (one per sub-order + event: PENDING / SENDING / SENT /
  │     │                             SKIPPED / FAILED; opt-in orders only)
  │     └── status: AWAITING_PAYMENT → PAID → PROCESSING → SHIPPED
  │                  → DELIVERED → COMPLETED / REFUNDED / CANCELLED
  │                  (paidAt / acceptedAt start the SLA windows; refundReason + refundNote when the
  │                   shop rejected, the buyer cancelled or the SLA expired — state machine in
  │                   packages/core/src/orders/sub-order-state.ts)
  ├── CouponRedemption[]             (platform-scoped coupons)
  ├── Payment[]                      (one row per attempt; latest = current; refunds reference it)
  ├── Refund[]                       (order-level: admin refund of a whole duplicate payment, tied to
  │                                   no sub-order; at most one non-FAILED per payment)
  └── LedgerEntry[]                  (escrow IN, payout OUT, refund, fees, tax withheld; withdrawal
                                      groups carry withdrawalId instead of an order. Accounts:
                                      CUSTOMER, PLATFORM_ESCROW, VENDOR_WALLET, PLATFORM_REVENUE,
                                      TAX_PAYABLE, PAYOUT_CLEARING, VENDOR_BANK; every txn group
                                      sums to zero)

PlatformSettings (singleton row)
  commission_bps, hold_period_days, refund_window_days, supported_currencies,
  vat_withhold_bps / pit_withhold_bps (G2, accountant to confirm), min_withdrawal_amount + _currency, ...,
  vendor_accept_hours, vendor_ship_hours, auto_deliver_days (order SLA, G5)

SeasonalEventSetting (optional row per calendar event id from @repo/core SEASONAL_EVENT_IDS)
  event_id, is_enabled, category_ids[]   (no row = enabled, nothing featured)

OutboxEvent
  aggregate_id, event_type, payload (JSONB), created_at, processed_at?,
  attempts, next_attempt_at (earliest retry; the dispatcher claims rows due now)

Vendor ─── VendorCustomer (tags) / VendorCustomerNote / CrmAutomation / CrmCampaign
User ─── CustomerVendorPreference (consent) / CrmConsentEvent (append-only) / Notification
         (type CRM / ORDER / PAYOUT / SYSTEM, audience CUSTOMER / VENDOR, data JSON)
User ─── MfaFactor? (admin TOTP 2FA, encrypted secret) / MfaRecoveryCode[] (HMAC only, one use)
AuditLog (append-only, no FKs: actor, roles, vendor, action, target, request id, IP, redacted metadata)
CrmMessage (one row per scheduled send: SCHEDULED → SENT / SKIPPED / FAILED)
```

**Snapshot rule:** product price/title and shipping address are **copied into `OrderItem` / `SubOrder`** at checkout. Later edits to the underlying `Product` or `Address` must never alter historical orders.

**CRM contact rule:** shops never see customer email/phone; all CRM contact goes through the platform (in-app + email); marketing requires explicit per-shop opt-in.

---

## 12. Memory protocol

Claude Code keeps persistent memory in `~/.claude/projects/.../memory/`. Use it for context **not derivable from code**.

**Save (4 types):**

- `user` — the user's role, preferences, domain expertise.
- `feedback` — rules learned from a correction or a validated decision; include **Why** and **How to apply**.
- `project` — business decisions not yet in code (commission %, hold-period days, vendor KYC requirements, sprint goals, owners, deadlines). Convert relative dates to absolute.
- `reference` — pointers to external systems (Linear board, Notion doc, Figma file, Grafana dashboard).

**Do NOT save:**

- Code patterns / conventions (already in CLAUDE.md or the code).
- Git history, blame, recent diffs.
- Bug-fix recipes (the fix lives in the commit message).
- Transient task state (use Todos, not memory).

**Before recommending from memory:**

- If memory claims "file X has function Y" → `grep` / `Read` to verify it still exists.
- If memory is a snapshot of repo state → prefer `git log` / current code; update or delete the stale memory.

**Workflow:**

1. At session start, read `MEMORY.md` (the index).
2. When the user shares new context → write it to its own memory file and add a one-liner to `MEMORY.md`.
3. When memory contradicts current code → trust the code, then fix the memory.
4. Link related memories with `[[slug]]` references.

---

## 13. Common commands

### Dev (start dev servers)

```bash
pnpm dev                            # all workspaces in parallel via Turbo
pnpm --filter @apps/web dev         # storefront only       → http://localhost:3000
pnpm --filter @apps/admin dev       # admin only            → http://localhost:5173
pnpm --filter @server/api dev       # API only              → http://localhost:3001
pnpm --filter @workers/jobs dev     # outbox worker + scheduled jobs (no HTTP; needs DATABASE_URL + REDIS_URL, SMTP → Mailhog)
pnpm --filter @workers/jobs run-job release-payouts   # one scheduled job, once, no Redis (job names: workers/jobs/CLAUDE.md)
pnpm --filter @workers/zalo dev     # Zalo session keeper + message sender (no HTTP; needs ZALO_CREDENTIALS_KEY, DATABASE_URL, REDIS_URL)
```

### Build / lint / typecheck / test

```bash
pnpm build                          # all
pnpm lint                           # all
pnpm typecheck                      # all
pnpm test                           # all (unit + integration)

pnpm --filter @repo/core test                                # one workspace
pnpm --filter @server/api test -- reviews.spec.ts            # one test file
pnpm --filter @server/api test -- --watch                    # watch mode
pnpm format                                                  # Prettier --write over the repo
pnpm format:check                                            # Prettier --check (no writes)
pnpm e2e                                                     # Playwright smoke flows on the full stack (e2e/CLAUDE.md)
pnpm e2e:headed                                              # same, visible browser
```

### Database (Prisma, via `@repo/db`)

```bash
pnpm db:generate                    # regenerate Prisma Client
pnpm db:migrate                     # migrate dev — creates a new migration
pnpm --filter @repo/db migrate:deploy   # apply committed migrations only (CI / prod); never generates
pnpm db:reset                       # drop + reapply + seed   — LOCAL ONLY
pnpm db:seed                        # idempotent seed (PlatformSettings, demo data)
```

### SDK (OpenAPI → `@repo/sdk`)

```bash
pnpm sdk:generate                   # export spec (no DB/Redis needed) → openapi-typescript → build; commit the diff (CI drift check)
```

### Local services (docker compose)

```bash
pnpm services:up                    # postgres + redis + s3 (+ s3-init) + mailhog
pnpm services:down
pnpm services:logs
```

### Ports

| Service       | Port        | Notes                                                                                                      |
| ------------- | ----------- | ---------------------------------------------------------------------------------------------------------- |
| `@apps/web`   | 3000        | Next.js storefront                                                                                         |
| `@server/api` | 3001        | NestJS + Fastify, prefix `/v1`                                                                             |
| `@apps/admin` | 5173        | Vite dev server                                                                                            |
| `workers/*`   | —           | No HTTP port: `@workers/jobs` and `@workers/zalo` talk to Postgres + Redis only                            |
| `e2e`         | 4100–4104   | Test-only ports (web / API / admin / fake gateway / SMTP sink); see `e2e/CLAUDE.md`                        |
| Postgres      | 5432        | DBs: `ecommerce`, `ecommerce_shadow` (created by `docker/postgres-init.sql`)                               |
| Redis         | 6379        | Cache + BullMQ                                                                                             |
| RustFS (S3)   | 9000 / 9001 | S3 API / web console (local `rustfsadmin` / `rustfsadmin`); buckets `kyc` (private), `media` (public read) |
| Mailhog       | 1025 / 8025 | SMTP / web UI                                                                                              |

### First-time setup

```bash
pnpm install
cp .env.example .env                # Vite (admin) reads it; API and workers read the shell or Doppler (doppler.yaml)
pnpm services:up                    # postgres + redis + rustfs + mailhog
pnpm db:migrate                     # create/apply migrations on the local DB
pnpm db:seed                        # idempotent demo data
pnpm dev                            # or filter to one workspace as above
```

# apps/admin — Platform admin + Vendor dashboard (`@apps/admin`)

Vite SPA serving two portals: platform console and vendor portal. Package name `@apps/admin`.
Read the root `CLAUDE.md` first — it is the constitution (Golden Rules, NEVER DO, naming, data flow, domain model). This file holds only admin-specific context.

**Roles served:**

- `VENDOR_OWNER`, `VENDOR_STAFF` → `/vendor/*` routes
- `PLATFORM_STAFF`, `PLATFORM_ADMIN` → `/platform/*` routes

## Tech stack

- Vite 6 + React 19 + React Router 7 (data router, `createBrowserRouter`)
- TanStack Query 5 (server state) + typed `api` from `@repo/sdk`; Zustand 5 (auth session, locale, UI state)
- Tailwind v4 via **`@tailwindcss/vite`** (no postcss config); tokens + components from `@repo/ui` (same as `apps/client`). The old local shadcn `Button` in `src/components/ui/` is unused — prefer `@repo/ui`.
- i18n: `@repo/i18n` catalogs under `admin.*` (vi + en)
- Tooling: ESLint (`@repo/config/eslint` + `eslint-plugin-react-hooks`), Vitest 4 + Testing Library (jsdom)

## State (as of 2026-11-23)

Scaffold done (T4.2): routing, layout, auth session, role guards, data layer, i18n, tests. Vendor portal
done (T5.3, see "Vendor portal" below) and platform console done (T5.4, see "Platform console" below).

## Structure

```
src/
  main.tsx                 boot: restoreSession() (silent refresh) + render <App/>
  app.tsx                  QueryClientProvider + RouterProvider + Toaster; syncs <html lang>, clears cache on sign-out
  env.ts                   VITE_API_URL → API base (`normalizeApiUrl`); unset in a production build → `''` (same-origin `/v1`)
  auth/
    auth-store.ts          createSession(): Zustand auth store + @repo/sdk client wired together
    session.ts             app singletons `authStore`, `api`; hooks useAuth(selector), useCurrentUser()
    guards.tsx             <RequireAuth>, <RequireRole roles fallback>
    roles.ts               role groups, portalsFor(), hasAnyRole(), role label keys
    return-path.ts         deep link kept across the OAuth round-trip (sessionStorage, path only)
  router/
    routes.tsx             appRoutes (route table, also used by tests with createMemoryRouter)
    portals.tsx            VENDOR_PORTAL / PLATFORM_PORTAL: pages = sidebar links + routes + role limits
  components/              layout/ (portal-layout, sidebar-nav, user-menu), splash, centered-card,
                           page-header, locale-switcher, sign-out-button, error-alert, data-table, money-input,
                           status-badge, form-field, confirm-dialog, image-list-editor
  pages/vendor/            vendor portal pages (see "Vendor portal")
  pages/                   login, auth-callback, invite, home (redirect / chooser / no access),
                           dashboard, coming-soon, not-found, route-error; vendor/ (T5.3 portal pages); platform/ (T5.4 console pages)
  lib/                     api-error (ApiError, unwrap, errorMessage), idempotency, use-api-mutation, query-client,
                           money-input, use-cursor-list, upload, row-id, compact, bps, slug, settings-form
  i18n/use-locale.ts       useLocale() / useT() + locale store
test/                      Vitest: guards.test.tsx, auth-store.test.ts, idempotency.test.tsx, lib.test.ts, v1-proxy.test.ts, portal-layout.test.tsx, security-headers.test.ts
functions/v1/[[path]].ts   Cloudflare Pages Function: same-origin `/v1/*` → API (see "Same-origin `/v1` proxy")
public/_headers            Cloudflare Pages security headers for the SPA (see "Security headers")
wrangler.jsonc             Pages project config: `dist` output + `API_ORIGIN` per environment
```

## Routes

| Path                       | Access                             | Notes                                                                                                        |
| -------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `/login`                   | public (authenticated → `/`)       | Google / Facebook buttons → `${API}/v1/auth/<provider>?app=admin`                                            |
| `/auth/callback`           | public                             | OAuth landing; shows `?error=<errorCode>` translated                                                         |
| `/invite?token=`           | public                             | Staff invitation: signed out → `/login` (deep link kept); signed in → Accept → `/vendor`                     |
| `/`                        | signed in                          | 0 portals → "no access" + sign out; 1 → redirect; 2 → workspace chooser                                      |
| `/vendor`, `/vendor/*`     | `VENDOR_OWNER`, `VENDOR_STAFF`     | dashboard, products (+`new`, `:id`), orders (+`:id`), shipping, live (+`:id`); wallet + staff **owner only** |
| `/platform`, `/platform/*` | `PLATFORM_STAFF`, `PLATFORM_ADMIN` | applications, vendors, products, orders, refunds, live; settings, users + seasonal events **admin only**     |
| `*`                        | —                                  | 404 (inside the portal layout under `/vendor/*`, `/platform/*`)                                              |

**Code splitting (T10.3):** every portal page is a `React.lazy` chunk declared in `router/portals.tsx`; `PortalLayout` wraps the outlet in `Suspense` (`admin.splash.loadingPage` under the header, sidebar kept), keyed by the leaf route id: the router navigates inside a React transition, where an already-shown boundary keeps the old page on screen with no sign of progress, so each route gets a fresh boundary that shows its fallback (same route with other params keeps the page; `test/portal-layout.test.tsx`). The entry chunk holds the shell, auth, sign-in / callback / invite / home pages and the shared libraries: 1,008 → 839 kB (294 → 257 kB gzip), then 813 kB (250 kB gzip) once `@repo/core` declared `"sideEffects": false` (its unused schemas moved into the lazy pages; `vite build`), and a vendor never downloads the platform console or the other way round. A chunk that fails to load (tab left open across a deploy) hits the route error page, whose button reloads. **Caching:** `public/_headers` (copied into `dist/`) marks `/assets/*` (content-hashed) `public, max-age=31536000, immutable`; Pages would otherwise send `max-age=0, must-revalidate`. Never list `/` or `index.html` there. Pages matches header rules on the request path, and for a path with no file it serves the SPA's `index.html` (200) — so a missing chunk (old tab across a deploy, once Pages' week-long asset preservation misses) would get the HTML cached as immutable at the chunk's URL. `public/assets/404.html` prevents that: Pages serves the nearest `404.html`, so `/assets/*` misses answer 404 with `no-store`, while every other path keeps the SPA fallback (no top-level `404.html` — never add one).

A user without the portal role is redirected to `/` (which re-routes them); a user lacking a page's
narrower role is redirected to the portal dashboard, and the sidebar hides that link. Guards are UX
only — the API enforces `@Roles` + ownership on every endpoint.

`/vendor/zalo` is open to owner and staff (its connect / disconnect controls are owner only) — see "Vendor Zalo
automation".

## Auth (Golden Rule #5)

- **Session store** (`auth-store.ts`, vanilla Zustand, **not persisted**): `status` (`restoring` →
  `authenticated` | `anonymous` | `error`), `accessToken` (memory only), `user` (`MeResponse`, parsed
  with the core Zod schema). The refresh token is the API's HttpOnly cookie — the app never sees it.
- **Boot:** `main.tsx` calls `restoreSession()`: `POST /v1/auth/refresh` (`credentials: 'include'`) →
  `GET /v1/auth/me`. Single-flight (StrictMode, `/auth/callback` and the retry button share one call).
  401/403 → `anonymous`; network error / 5xx → `error` (retry screen on guarded pages and on
  `/auth/callback`, the cookie may still be valid). Guards show the splash while `restoring`. A
  session end (sign-out, rejected SDK refresh) bumps an epoch, so a restore still in flight cannot
  resurrect it.
- **Afterwards** `@repo/sdk` refreshes on any 401 (its own single-flight) and writes the new token back
  via `onAccessToken`; a rejected refresh calls `onUnauthorized` → `anonymous` → `RequireAuth` sends the
  user to `/login`, and `App` clears the query cache.
- **Login flow:** `/login` saves the requested deep link (`location.state.from`) with `saveReturnPath`,
  leaves for the API OAuth start; the API redirects to `/auth/callback` (`AUTH_REDIRECT_URL_ADMIN`),
  where the boot refresh completes and the user is sent to the saved path (same-origin paths only;
  backslashes and control characters rejected), which is then cleared.
- **Sign out:** `authStore.getState().signOut()` → `POST /v1/auth/logout` → `anonymous` and resolves
  `true` (2xx, or 401 = no live session). Offline / 5xx resolves `false` and **keeps** the session — the
  cookie was not revoked and would sign the user back in on reload; `SignOutButton` shows a toast.
- Roles come from `/v1/auth/me` at boot; vendor roles count only while the vendor is ACTIVE (server).
  The API scopes each session to the app that started the login (`server/CLAUDE.md` "Sessions are
  scoped"): `?app=admin` sessions carry every role, a storefront session only `CUSTOMER`. Locally both
  apps share the `localhost` refresh cookie, so after signing in on the storefront this console shows the
  portals (from `/auth/me`) but the API answers 403 — sign out here and sign in again.

## Data layer

- `api` (from `@/auth/session`) is the typed `@repo/sdk` client. In components use TanStack Query:
  `useQuery({ queryKey: ['vendor', 'products', params], queryFn: () => unwrap(api.GET('/v1/vendor/products', { params })) })`.
  `unwrap` returns `data` or throws `ApiError { status, errorCode, params }`.
- Queries retry only transient failures (network, 5xx, 429) — `retryTransient` in `lib/query-client.ts`.
- **Mutations: always `useApiMutation`** (`lib/use-api-mutation.ts`). It hands your function
  `headers` (`{ 'Idempotency-Key': … }`) — forward them to the request:

  ```ts
  const approve = useApiMutation((id: string, headers) =>
    unwrap(
      api.POST('/v1/platform/vendor-applications/{id}/approve', {
        params: { path: { id }, header: headers },
        body,
      }),
    ),
  );
  ```

  For routes whose OpenAPI declares the `Idempotency-Key` header, the typed slot is `params.header`
  (the SDK's `headers` option does not accept the `IdempotencyHeaders` interface); the SDK keeps a
  caller-supplied key either way. Optional query filters must be absent, not `undefined`
  (`exactOptionalPropertyTypes`): wrap them with `compact({ status, q, cursor })` from `lib/compact.ts`.

  Key reuse: one key per **user action** = one set of variables until it succeeds. TanStack's automatic
  retries (transient errors, ≤ 2) and the user pressing "Try again" with the same input reuse the key, so
  the server replays instead of executing twice (it never caches errors, so reuse after a failure is safe).
  Different variables get their own key (interleaved `mutate(a)` / `mutate(b)` stay separate); success
  drops that action's key; `resetAction()` drops all. If you don't forward `headers`, the SDK generates a
  fresh key per request and retries are no longer idempotent.
  **Typed ops that declare the header** (every vendor mutation in the generated schema) want it under
  `params.header`, not `headers`: `api.POST('/v1/…/{id}/accept', { params: { path: { id }, header: headers } })`
  (`headers` fails typecheck there; `params.header` is sent as the same request header).

- Errors: `<ErrorAlert error={query.error} />` or `errorMessage(locale, error)` — translates
  `errorCode` + `params` via `@repo/i18n`; a `fetch` rejection shows `admin.error.network`.

## i18n

- `useT()` / `useLocale()` from `@/i18n/use-locale`; all text under `admin.*` in
  `packages/i18n/src/messages/admin-{en,vi}.ts` (en first — it is the shape source). Vietnamese uses Inter
  (`src/index.css`, `html[lang='vi']`).
- **Locale storage:** a Zustand store remembered in `localStorage` (`admin.locale`, default `vi`). An SPA
  has no locale URL segment or server cookie, and a locale preference is not sensitive. `App` keeps
  `<html lang>` in sync. Tokens never go to storage.

## Vendor portal (T5.3, `src/pages/vendor/`)

| Page (file)                                                           | API                                                                                                                       | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/vendor` (`vendor-dashboard-page`)                                   | `GET /v1/vendor/sub-orders?status=PAID\|PROCESSING&limit=100`; owner: `GET /v1/vendor/wallet`                             | counts cap at "100+"; tiles link to the filtered list; wallet tile owner only                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `products` (`products-page`)                                          | `GET /v1/vendor/products` (cursor, status filter)                                                                         | BLOCKED rows show `blockedReason`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `products/new`, `products/:id` (`product-edit-page` + `product-form`) | `POST/PUT /v1/vendor/products[/:id]`, `/publish`, `/archive`, `PATCH /v1/vendor/variants/:id/stock`, `GET /v1/categories` | vi + en both required; stock cannot go below `stockReserved`; optional "Max per customer" (`maxPerCustomer`, decision H12: empty = no limit, else a whole number 1..999 — `parseMaxPerCustomer`; the hint says unpaid orders count, cancelled or refunded ones do not; a text input with `inputMode="numeric"`, whose `aria-describedby` points at the hint, or at the error once shown — `fieldDescribedBy` from `FormField`); BLOCKED = read-only; create → DRAFT; after a save the form remounts so new variants/images carry their ids |
| `orders`, `orders/:id`                                                | `GET /v1/vendor/sub-orders[/:id]`, `POST …/accept\|ship\|deliver`                                                         | one action per status (`actionFor`): PAID accept, PROCESSING ship (carrier + tracking dialog), SHIPPED deliver; 409 `order.error.invalid-status-transition` refetches `['vendor','orders']`                                                                                                                                                                                                                                                                                                                                                |
| `shipping`                                                            | `GET/POST /v1/vendor/shipping-methods`, `PUT /:id`, `POST /:id/deactivate`                                                | the edit dialog also re-activates (`isActive`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `wallet` (owner)                                                      | `GET /v1/vendor/wallet`, `GET /v1/vendor/ledger` (cursor)                                                                 | `pending[]` one line per currency                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `staff` (owner)                                                       | `GET /v1/vendor/staff`, `GET/POST /v1/vendor/invitations`, `POST …/revoke`, `DELETE /v1/vendor/staff/:userId`             | owner and yourself cannot be removed; revoke only for PENDING                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `zalo` (`zalo-page` + `zalo-login`, `zalo-templates`, `zalo-log`)     | `/v1/vendor/zalo/*` (account, login-requests, templates, messages)                                                        | owner + staff; connect / disconnect owner only — see "Vendor Zalo automation" below                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/invite` (`pages/invite-page`)                                       | `POST /v1/vendor-invitations/accept` → `restoreSession()` (`/auth/refresh` + `/auth/me`) → `/vendor`                      | the new role exists only in a fresh token. 409 conflict = account already in a shop. The token rides in the return path (sessionStorage, same tab) across the OAuth round-trip and is removed by `/auth/callback`                                                                                                                                                                                                                                                                                                                          |

- **Shop currency = wallet currency** (server rule, see server CLAUDE.md "Vendor catalog"): the API refuses a product / shipping method priced in any other currency (422 `common.error.validation-failed {field: 'currency', expected}`). `useVendorCurrency()` (`vendor-currency.ts`) reads it from `GET /v1/vendor/wallet` for **owners** (same cached query as the dashboard): the new-product form and the shipping dialog default to it and offer only it (an existing shipping method in another currency also shows its own, so the vendor can switch it). **Staff** cannot read the wallet and no other endpoint exposes the vendor currency, so they keep the full VND/USD choice; a wrong pick shows the translated server error naming the expected currency (`errorMessage` → `admin.vendor.form.currencyMustMatch`).
- Responses are parsed with the core Zod schemas (`VendorProductSchema`, …): branded ids, and a drifting API fails loudly.
- **Money:** prices are typed as text and parsed to minor units with `lib/money-input.ts` (`parseMoneyInput`, BigInt, exact; extra decimals are rejected, never rounded; VND 0 decimals, USD 2). Shown with `formatMoney`.
- Product attributes are one text field per variant: `Color=Red, Size=M` (`parseAttributes`). The slug follows the name until edited by hand.
- Images: `lib/upload.ts` presigns (`product-image`), PUTs with the returned headers (no cookies), then sends `{ key }` for new images and `{ id }` for kept ones; array order = display order.
- Reusable widgets (neutral names, `src/components/` and `src/lib/`): `DataTable` + `useCursorList` (cursor pagination), `MoneyInput`, `StatusBadge`, `FormField`, `ConfirmDialog`, `ImageListEditor`, `uploadFile`, `newRowId`.
- Sub-routes without a sidebar link are declared in `PortalConfig.subRoutes` (`router/portals.tsx`).
- Tests: `test/vendor/*` (product form model + component incl. max per customer, order actions, owner gating, invite flows, shop currency, Zalo page) with `test/vendor/fake-api.ts` (`stubApi` replaces global `fetch`); `test/money-input.test.ts`. Signed-in flows against a real API (OAuth) are not exercised.

## Vendor Zalo automation (`/vendor/zalo`, plan 2026-11-26 T9.5)

`zalo-page.tsx` (+ `zalo-login.tsx`, `zalo-templates.tsx`, `zalo-log.tsx`), text under `admin.zalo.*`. API and roles:
server `CLAUDE.md` "Zalo notifications". Open to owner **and** staff (sidebar link for both); the owner-only parts
are gated in the page (the API enforces them too).

- **Account** (`GET /v1/vendor/zalo/account`, parsed with `ZaloAccountResponseSchema`, which keeps public fields only —
  credentials and the Zalo uid are never returned or shown): name, avatar, status (Connected / Session expired /
  Disconnected), signed-in / last-active times; EXPIRED adds a "reconnect" hint. **Owner only:** Connect / Reconnect
  and Disconnect (confirm dialog → `POST …/account/disconnect`); staff see a note instead.
- **QR sign-in** (`ZaloConnect`, owner only): the button calls `POST /v1/vendor/zalo/login-requests` (`useApiMutation`,
  a new Idempotency-Key once the previous start succeeded; a failed start is retried with the same key), then
  `useQuery` polls `GET …/login-requests/:loginId` every `ZALO_LOGIN_POLL_MS` (1 s) while PENDING / QR_READY /
  SCANNED or after a transient error (at most `ZALO_LOGIN_MAX_TRANSIENT_FAILURES` in a row, then the error shows).
  Polling stops on SUCCESS / EXPIRED / DECLINED / FAILED, on a definite error (404 `zalo.error.login-not-found` =
  expired), on Cancel and on unmount; TanStack skips ticks while the tab is hidden (`refetchIntervalInBackground`
  false). A late answer for a cancelled login is ignored. `qrImage` (a `data:image/…` URL, checked by the core
  schema) is only ever an `<img src>`; `gcTime: 0`, so a QR is never served from cache. SUCCESS toasts, closes the
  panel and refetches the account; final states show the reason (`already-linked` / `login-failed`) and "Get a new
  QR code".
- **Templates** (`GET/PUT /v1/vendor/zalo/templates[/:event]`, owner + staff): one row per `ZaloMessageEvent`; the edit
  dialog has the on/off switch, the message (trimmed 1..`ZALO_TEMPLATE_MAX_LENGTH`), buttons that insert the API's
  `placeholders` as `{{name}}` at the caret, and — AFTER_DELIVERY only — the delay in whole minutes
  (0..`ZALO_MAX_DELAY_MINUTES`; every other event sends 0). Unknown placeholders are caught before sending with core
  `findUnknownZaloPlaceholder`; a server 422 is shown in the dialog. Template bodies are vendor content, not i18n.
- **Message log** (`GET /v1/vendor/zalo/messages`, owner + staff): cursor list ("Load more") with a status filter;
  columns scheduled, event, order (`formatOrderCode(orderId)` — the code the customer saw — linked to the sub-order),
  status + translated `skipReason`, sent, rendered message.
- Tests: `test/vendor/zalo.test.tsx` (role gating, private fields never rendered, disconnect, QR polling with fake
  timers — QR image, ~1 s cadence, stop on every final state and on 404, retry with a new key, hidden tab, Cancel,
  unmount, transient-failure cap, late answer for a cancelled login —, template list / validation / PUT body +
  Idempotency-Key / server error, log filter + paging).

## Env

| Var                | Where                                            | Notes                                                                                                                                                                                 |
| ------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_API_URL`     | build time (bundle, **public**)                  | API **origin** (no `/v1`; a trailing `/v1` is stripped). Unset: the dev server uses `http://localhost:3001`, a production build uses `''` = `/v1` on the admin's own origin           |
| `API_ORIGIN`       | Pages Function (`wrangler.jsonc` `vars` per env) | Where the `/v1` proxy forwards to: `preview` → `https://elma-api-dev.fly.dev`, `production` → `https://elma-api.lecaotanloc.dev` (VPS); top-level `http://localhost:3001` (pages dev) |
| `API_PROXY_SECRET` | Pages Function (secret, per env)                 | Same value as the API's `API_PROXY_SECRET`; lets the API rate-limit by the user's IP instead of Cloudflare's egress IP. `wrangler pages secret put`, or `.dev.vars` locally           |

Vite reads `.env*` from the repo root (`envDir` in `vite.config.ts`). Anything `VITE_*` is public — never
put a secret there.

## Same-origin `/v1` proxy (Pages Function)

Browsers only send the SameSite=Lax refresh cookie (and the OAuth state cookie) to the site that set it, and
`elma-admin.pages.dev` + `elma-api-*.fly.dev` are different sites. So the deployed admin never calls the API
origin: the production bundle calls `/v1/...` on its own origin (`env.ts`: `VITE_API_URL` unset +
`import.meta.env.PROD` → base `''`; the login buttons navigate to `/v1/auth/<provider>?app=admin`), and
`functions/v1/[[path]].ts` forwards every `/v1/*` request to `API_ORIGIN` with `proxyApiRequest` from
`@repo/sdk/proxy` (method, headers, streamed body; `Set-Cookie` and 3xx `Location` untouched, redirects not
followed; client IP from `CF-Connecting-IP`). Pages serves every other path as the SPA without running a
function. Cookies are therefore first-party on the admin origin and sign-in persists.

- `wrangler.jsonc` (Pages project `elma-admin`, `pages_build_output_dir: dist`) carries `API_ORIGIN` per Pages
  environment. `deploy-admin.yml` builds without `VITE_API_URL` and runs `wrangler pages deploy dist` **from
  `apps/admin`**, which is what makes wrangler pick up `functions/` and `wrangler.jsonc`.
- The dev server (`pnpm --filter @apps/admin dev`) does not run the function: it calls
  `VITE_API_URL` / `http://localhost:3001` directly (CORS, `ADMIN_ORIGIN`). To exercise the function
  locally: `pnpm --filter @apps/admin build` (with `VITE_API_URL` unset) then
  `pnpm --filter @apps/admin exec wrangler pages dev`.
- Depends on configuration outside the repo (owner): the API's `OAUTH_CALLBACK_ORIGIN_ADMIN` and
  `AUTH_REDIRECT_URL_ADMIN` must be the admin origin of that environment,
  `<admin origin>/v1/auth/google/callback` and `…/facebook/callback` must be registered redirect URIs in the
  Google / Facebook consoles, and `API_PROXY_SECRET` must be set on the Pages project (both environments) —
  see `docs/ci-cd-plan.md` "Same-origin `/v1` proxies". Sign-in only completes on that one admin origin:
  a per-deployment URL (`<hash>.elma-admin.pages.dev`) serves the app but its logins fail at the callback.
- Tests: `test/v1-proxy.test.ts` (the function with a fake `fetch`), `normalizeApiUrl` in `test/lib.test.ts`;
  the forwarding rules themselves are tested in `packages/sdk/test/proxy.test.ts`.

## Security headers

`public/_headers` (Vite copies it into `dist/`; Cloudflare Pages and `wrangler pages dev` serve it, the Vite dev
server does not) sets on every SPA path: `Content-Security-Policy: script-src 'self'; object-src 'none'; base-uri
'self'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin`, `Strict-Transport-Security: max-age=31536000`. No other site
may frame the consoles, and only the bundle's own scripts run — so **never add an inline `<script>` to
`index.html`** or load a script from another origin without widening `script-src`. There is no `default-src`
on purpose: images, fonts, styles and connections stay open (Google Fonts, R2 media + presigned uploads,
OAuth avatars, `data:` QR codes). Pages Function responses (`/v1/*`) do not get these headers; they carry
the API's. Test: `test/security-headers.test.ts` (parses `_headers`, checks `index.html` has no inline script).

## Platform console (`/platform/*`, T5.4)

Pages live in `src/pages/platform/`; all use cursor lists (`useCursorList` + `<CursorTable>`, "Load more"),
`useApiMutation` and `admin.platform.*` i18n keys. Roles: STAFF and ADMIN see everything except the
admin-only rows below (sidebar + route guard + in-page gating; the API enforces it too).

| Path                     | Role  | Notes                                                                                                                                                                                                                                                                                                           |
| ------------------------ | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/platform`              | any   | Pending applications / refunds counts (first 100, shown "100+" beyond) + 5 recent orders                                                                                                                                                                                                                        |
| `/platform/applications` | any   | Masked list + status filter. `?id=` opens the detail dialog: full numbers + KYC links (`target=_blank rel=noopener`), fetched on every open with `gcTime: 0` (60 s presigned URLs, never cached). Approve (name + slug, prefilled from the application (see below), 409 → "slug taken") / Reject (reason ≤ 500) |
| `/platform/vendors`      | any   | Status filter + search; Suspend (reason) / Reactivate. The suspend dialog tells the moderator that, while suspended, the shop's delivered orders are not auto-completed and its payouts are held, both resuming on reactivation (worker rule, `workers/jobs/CLAUDE.md`)                                         |
| `/platform/products`     | any   | Status / shop / search; Block (reason) / Unblock                                                                                                                                                                                                                                                                |
| `/platform/orders`       | any   | Search by id prefix / customer email + status. `?id=` opens detail: sub-orders + items, payments (no raw payload), ledger, refunds. **ADMIN only:** "Refund sub-order" (reason; server `not-refundable` reason shown)                                                                                           |
| `/platform/refunds`      | any   | Status filter; links to the order. **ADMIN only:** "Retry refund" on FAILED rows (`POST /v1/platform/refunds/:id/retry`, confirm dialog, `RetryRefundAction` in `retry-refund.tsx`; also on FAILED refunds in the order detail)                                                                                 |
| `/platform/settings`     | ADMIN | Commission as percent (`lib/bps.ts`: exact integer bps ↔ percent, ≤ 2 decimals), hold / refund-window days, payment timeout, max coupon stack, currencies. `lib/settings-form.ts` mirrors the server bounds (default ∈ supported)                                                                               |
| `/platform/users`        | ADMIN | Search; grant / revoke PLATFORM_STAFF / PLATFORM_ADMIN. `params.reason` (`last-platform-admin`, `self-demotion`, `not-platform-admin`) maps to specific texts in `errorMessage`                                                                                                                                 |

**Approve form prefill (T8.5):** the detail shows the shop `displayName` / `slug` the applicant proposed (labelled
"Proposed …": the shop created on approval may carry other values), and the approve form starts from them (a proposed slug is kept when the reviewer only edits the name). Applications
without a proposal (`null`, created before those fields) fall back to the applicant name + a slug suggested from
it via `lib/slug.ts`. Whatever the reviewer submits is what the shop gets.

`/platform/seasonal-events` (**ADMIN only**, T8.8, `seasonal-events-page`): one row per calendar event
(`GET /v1/platform/seasonal-events`, a plain list, not a cursor list) with On / Off and its featured
categories; "Edit" opens a dialog — switch + category checkboxes from `GET /v1/categories` (at most
`SEASONAL_EVENT_MAX_CATEGORIES`, saved in the order they were ticked, shown as "Order: A → B") →
`PUT /v1/platform/seasonal-events/:eventId` (the whole setting). Event names come from the shared
`events.<id>.name` catalog; dates and artwork are code. No categories = the storefront shows top-rated
products. Like settings and users it is hidden from staff (sidebar + route guard). The page description
tells admins that shoppers see a change within 5 minutes: browsers may reuse the public list that long
(`Cache-Control: public, max-age=300`, server `CLAUDE.md` "Seasonal events").

Reusable widgets in `src/components/`: `status-badge` (enum → translated coloured badge), `money-text`
(core `Money` via `formatMoney`), `confirm-reason-dialog` (required trimmed `minLength`..500 reason, default 1: suspend, block,
reject, refund, live terminate (3), CRM stop (3)), `cursor-table`, `filter-bar` (`FilterSelect`, `SearchForm`, `FilterBar`).
`errorMessage` (lib/api-error.ts) also turns `refund.error.not-refundable` `params.reason` (incl. the retry's
`refund-not-failed` and the duplicate-payment reasons `payment-not-confirmed` / `duplicate-refund-exists` /
`not-duplicate`) into an extra sentence, and replaces the generic text of `common.error.forbidden` /
`common.error.conflict` for the role-related `params.reason` values (`ROLE_REASON_KEYS`): the users page ones
(above), `self-moderation` (suspend / reactivate / block / unblock of a shop the user owns or staffs) and
`platform-role-revoked` (`PlatformRoleGuard`: the platform role was removed since sign-in — "sign in again"),
texts under `admin.platform.forbiddenReason.*`. Any page that shows `ErrorAlert` / `errorMessage` gets them.

**Duplicate payments** (`/platform/refunds`, plan 2026-11-26 T8.4): above the refunds list,
`DuplicatePaymentsSection` (`pages/platform/duplicate-payments.tsx`) shows
`GET /v1/platform/payments/duplicates` — CONFIRMED payments for an order that was already paid, whose
money the platform holds (order link, provider + attempt, amount, provider transaction, confirmed at).
**ADMIN only:** "Refund payment" opens the reason dialog and calls
`POST /v1/platform/payments/:id/refund-duplicate` (order-level refund of the whole payment); the row
then leaves the section and appears in the refunds list tagged "Duplicate payment" (`subOrderId` null),
where a FAILED one is retried like any other refund. STAFF see the section without the action column.

Tests: `test/platform-lib.test.ts` (bps, slug, settings validation, reason mapping) and
`test/platform-pages.test.tsx` (approve / reject dialogs, suspend dialog text, forbidden reasons (self-moderation, platform-role-revoked), role gating, refund, refund retry, duplicate payments, settings, users, dashboard;
global `fetch` faked), `test/platform-seasonal-events.test.tsx` (staff gating, list, edit dialog → PUT body +
Idempotency-Key, category cap, server error). Signed-in flows need the OAuth round-trip, so they are covered by these tests, not
exercised in a real browser.

## Live shopping (T9.2, plan 2026-11-26)

Server contract: `server/CLAUDE.md` "Live sessions" + "Live realtime". Text under `admin.live.*`; sidebar
entry "Live" in both portals (`router/portals.tsx`), owners **and** staff / platform staff **and** admins.

| Path (file)                                          | API                                                                                                                                                                                                                                                         | Notes                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/vendor/live` (`pages/vendor/live-page`)            | `GET /v1/vendor/live-sessions[?status]`, `POST /v1/vendor/live-sessions` (`params.header` Idempotency-Key), `GET /v1/vendor/products?limit=100`                                                                                                             | Plain list (API max 100, no cursor) + status filter. "New live session": title (core `LiveSessionTitleSchema`), optional `datetime-local` start (browser time → ISO, empty = `null`), line-up picker (`live-products.tsx`: ACTIVE products ticked in display order, ≤ 50) → studio                                                                                                          |
| `/vendor/live/:id` (`pages/vendor/live-studio-page`) | `GET …/:id`, `POST …/go-live\|end\|cancel`, `PUT …/products`, `POST …/products/:productId/pin\|unpin`, `GET …/ingest-credentials`, `GET /v1/live-sessions/:id/messages`, `POST …/messages/:messageId/delete`, `POST …/mutes`, `POST …/mutes/:userId/unmute` | Status, encoder state, viewers; **Go live** only when provisioned + encoder connected (else disabled with the hint); End / Cancel behind a confirm dialog; a 409 refetches the session. Polls every 3 s while SCHEDULED until provisioned and the encoder is connected (those SSE events are best-effort). Line-up edit + pin (one pinned product, server rule) only while SCHEDULED / LIVE |
| `/platform/live` (`pages/platform/live-page`)        | `GET /v1/platform/live-sessions[?status]`, `POST /v1/platform/live-sessions/:id/terminate {reason}`                                                                                                                                                         | All vendors (max 100); shop shown as vendor id (the payload has no shop name). Terminate on LIVE rows: `ConfirmReasonDialog` with `minLength` 3 (core `TerminateLiveSessionSchema`); the reason becomes the session's `endNote`, shown to the shop                                                                                                                                          |

- **Stream key (`live-ingest.tsx`):** fetched only when the vendor clicks "Get stream credentials" (API answers `no-store`).
  The query (`['vendor', 'live-ingest', id]`, outside the `['vendor', 'live']` prefix so studio refreshes don't re-fetch it)
  has `gcTime: 0` and no refetch, and lives in a child that unmounts on "Hide credentials" — the key leaves the cache
  then. Masked until "Show stream key"; copy buttons use `navigator.clipboard`. Never logged.
- **Realtime (`live-events.ts`):** while SCHEDULED / LIVE the studio opens `EventSource(${env.apiUrl}/v1/live-sessions/:id/events)`
  (same-origin `/v1` in deployed builds, through the Pages Function). Frames are validated with core `LiveEventSchema`;
  `chat.message` / `chat.deleted` update the chat query (`appendChatMessage` dedupes + keeps 100), `viewers.updated` the
  viewer count, everything else refetches the session (events carry no revision). Every (re)connect refetches over
  REST (no `Last-Event-ID` replay), and a history refetch keeps messages pushed meanwhile (`mergeChatHistory`). A non-200
  answer (429 over the stream caps, 5xx, 404 once over) closes an `EventSource` for good: the hook then shows
  "reconnecting", refetches the session (an ended one disables the hook) and re-opens the stream with backoff
  (`RECONNECT_DELAYS_MS`, 2 s → 30 s). jsdom has no `EventSource`: the hook is a no-op there; tests stub it.
  Known gap: the public stream registers every connection as a viewer, so each open studio tab counts in
  the viewer count and `peakViewers` (no vendor-only stream exists yet).
- **Chat moderation (`live-chat.tsx`):** delete / mute / unmute are 204 routes (`expectNoContent`). The API has no
  "list mutes" endpoint, so the "Muted" badge / Unmute button reflect mutes made during this page visit only.
  Messages render as plain text.
- **Idempotency:** only `POST /vendor/live-sessions` declares the header (`params.header`); the other live
  mutations are idempotent state transitions on the server, and get the `useApiMutation` key through `headers` anyway.
- Tests: `test/vendor/live.test.tsx` (helpers, list, create body + key + redirect, go-live gating, end / cancel,
  stream key on demand / masked / dropped from the cache, pin + line-up PUT, chat moderation, SSE events with a fake
  `EventSource`), `test/platform-live.test.tsx` (list + filter, terminate reason ≥ 3 + body + key, server refusal,
  vendor users kept out).

## Vendor CRM (`/vendor/crm/*`) + platform campaigns (`/platform/crm`) (T9.4)

API, roles and error codes: `server/CLAUDE.md` "Vendor CRM"; decisions C1–C13 in
`docs/superpowers/plans/2026-11-23-vendor-crm.md`. Pages in `src/pages/vendor/crm/` (shared bits in
`crm-common.tsx`: `CrmNav` section links, `useIsVendorOwner`, segment / campaign badges, `parseTagList`,
`issuesByField`) and `src/pages/platform/crm-campaigns-page.tsx`; text under `admin.crm.*`.

| Path                                      | Who                     | Notes                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/vendor/crm` (sidebar "CRM")             | owner + staff           | Customers: segment / sort selects, name-or-id search, tag filter — all in the URL (`?segment=&tag=&q=&sort=`), opaque server cursor ("Load more"). Name, segment, orders, spend per currency, last order, province, tags, marketing opt-in. **Never email / phone (C4)**                                                                                     |
| `/vendor/crm/customers/:customerId`       | owner + staff           | Summary, recent orders (link to `/vendor/orders/:id`), reviews on the shop's products; tags editor (`PUT …/tags`, whole list); notes add / delete (delete: author or owner — the API answers 403 to other staff, shown inline)                                                                                                                               |
| `/vendor/crm/segments`                    | owner + staff           | Customers + marketing opt-ins per segment; each row links to `/vendor/crm?segment=…`                                                                                                                                                                                                                                                                         |
| `/vendor/crm/automations`                 | owner edits, staff read | One card per kind: enabled switch, delay (range per kind mirrored from the server's `CRM_AUTOMATION_DELAY` in `AUTOMATION_DELAY`), vi / en text (empty = platform default, shown as placeholder), voucher id on REORDER_REMINDER only. Staff: fieldset disabled, no Save                                                                                     |
| `/vendor/crm/campaigns`, `…/new`, `…/:id` | owner + staff           | List with recipients, sent / skipped / failed, voucher uses. Create / edit a DRAFT (segments, tags, up to 20 of the shop's first 100 products, ordered-within days, vi / en text, voucher id); other statuses read-only + delivery stats. Preview (staff too; writes nothing)                                                                                |
| ↳ schedule / cancel                       | **owner only** (C13)    | Schedule dialog: send now (`scheduledAt: null`) or a `datetime-local` time within 30 days; cancel (DRAFT / SCHEDULED) with a confirm. Hidden for staff (note shown); the API enforces it                                                                                                                                                                     |
| `/platform/crm` (sidebar "CRM campaigns") | PLATFORM_STAFF / ADMIN  | All shops' campaigns with their Vietnamese message, status + shop filters (shop list = first 100 of `GET /v1/platform/vendors`; campaign rows carry no shop). "Stop" on DRAFT / SCHEDULED / SENDING → reason dialog (3–500 chars, the core `CancelCrmCampaignSchema` minimum checked before sending) → `POST /v1/platform/crm/campaigns/:id/cancel {reason}` |

- Templates are validated in the form with the core schemas (`CreateCrmCampaignSchema`, `UpdateCrmAutomationSchema`):
  a link or an unknown placeholder shows the translated domain error (`crm.error.links-not-allowed`, …) via
  `issuesByField` before any request; the server's own refusals (empty audience, weekly limit 429, coupon, not
  editable) come back through `ErrorAlert` / `errorMessage`. Scheduling does not auto-retry the weekly limit (429
  `crm.error.campaign-limit-reached` is definite, `retrySchedule`); a saved draft edit resets a shown preview.
- No vendor coupon endpoint exists, so the voucher is typed as its id (must be a ULID; the API checks ownership /
  validity → `crm.error.coupon-invalid`).
- Every write goes through `useApiMutation` (Idempotency-Key); the preview is a plain `useMutation` (its route
  declares no key and writes nothing). Writes invalidate `['vendor', 'crm']`.
- Tests: `test/vendor/crm.test.tsx` (customer filters + detail + tags + note, segments link, automation save +
  range check + link rejection + staff read-only, campaign create → preview → schedule, schedule error, cancel,
  staff gating, list stats, weekly limit shown without retries, preview reset after save) and
  `test/platform-crm.test.tsx` (filters, message column, stop with reason (min length) + Idempotency-Key, API
  refusal, sidebar).

## Adding a portal page (T5.3 / T5.4)

1. Create the page in `src/pages/<portal>/<name>-page.tsx` (kebab-case file, `export function XxxPage`),
   starting with `<PageHeader title={t('admin.nav.<name>')} />`.
2. In `src/router/portals.tsx`, declare the page lazily (`const XxxPage = lazy(() => import('@/pages/<portal>/<name>-page').then((m) => ({ default: m.XxxPage })))`, never a static import — it would pull the page into the entry chunk) and add
   `{ path, labelKey, icon, roles?, element: <XxxPage /> }`. Keep `roles` for owner/admin-only pages —
   it drives both the sidebar and the route guard. Sub-routes (`products/:id`) go in `routes.tsx` under
   the same portal (wrap them in `RequireRole` with the same `roles`).
3. Reads: `useQuery` + `unwrap(api.GET(...))`; writes: `useApiMutation` (forward its `headers`), then
   `queryClient.invalidateQueries`. Forms validate with the `@repo/core` schema.
4. Text: add `admin.<area>.*` keys to `packages/i18n/src/messages/admin-en.ts` then `admin-vi.ts` (with diacritics).
5. Test: component test under `test/` (render with `createMemoryRouter(appRoutes, …)` + set
   `authStore` state, see `test/guards.test.tsx`); mock `fetch` like `test/auth-store.test.ts`.

## Commands

```bash
pnpm --filter @apps/admin dev        # → http://localhost:5173
pnpm --filter @apps/admin lint       # eslint . --max-warnings 0
pnpm --filter @apps/admin typecheck  # tsc for src + test, and vite/vitest configs
pnpm --filter @apps/admin test       # vitest run
pnpm --filter @apps/admin build      # tsc -b && vite build (needs @repo/core, i18n, sdk built: `pnpm turbo build --filter=@apps/admin`)
```

E2E (Playwright, `pnpm e2e`, see `e2e/CLAUDE.md`): vendor accept → ship → deliver, wallet net, admin approves an application. `pnpm e2e` serves a separate build in `dist-e2e/` (ESLint-ignored).

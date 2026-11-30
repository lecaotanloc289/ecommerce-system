# @repo/i18n

UI text and formatting for web + admin + the worker's emails (Golden Rule #7). Framework-agnostic TypeScript: no React,
no next-intl. React glue (`useT` / `useLocale`) lives in each app — see `apps/client/src/i18n/use-locale.ts`
and `apps/admin/src/i18n/use-locale.ts`. Admin text lives under the `admin.*` namespace.
Depends on `@repo/core` (Money, Locale, ErrorCode types); never on apps or server.

## Layout

| File                     | What                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `src/messages/en.ts`     | English catalog — **the shape source**. `Messages` type is derived from it.                 |
| `src/messages/vi.ts`     | Vietnamese catalog, typed `Messages` (a missing/extra key is a compile error).              |
| `src/messages/errors.ts` | `errorsEn` / `errorsVi`: `Record<ErrorCode, string>` for every core error code.             |
| `src/translator.ts`      | `MessageKey` (dot paths), `createTranslator(locale)`, `interpolate`, `translateError`.      |
| `src/format.ts`          | `formatMoney`, `formatDate` / `formatDateTime` (fixed `Asia/Ho_Chi_Minh`), `formatCompact`. |
| `src/locale.ts`          | `AppLocale`, `DEFAULT_LOCALE`, `isAppLocale`, `toCoreLocale` / `fromCoreLocale`.            |

Root export only (`@repo/i18n`), built by tsup to `dist/`.

## Rules

- **Locale casing:** UI code uses `AppLocale` = `'vi' | 'en'` (BCP 47, matches `<html lang>`, storage,
  next-intl). `@repo/core` `Locale` = `'VI' | 'EN'` mirrors Prisma and is only for persisted values
  (`User.primaryLocale`). Convert at that boundary with `toCoreLocale` / `fromCoreLocale`.
- **Adding text:** add the key to `en.ts`, then `vi.ts` (the compiler forces it). Interpolate with
  `{name}` placeholders; `test/catalog.test.ts` fails if vi and en use different placeholders.
- **Error codes:** a new code in core's `ERROR_CODES` must get a message in both `errorsEn` and
  `errorsVi` (compile error + test). Error messages carry no `{params}` until the server guarantees them.
- **Missing keys:** `t()` returns the key itself, so a gap is visible rather than blank.
- **Money:** `formatMoney` takes core `Money` (integer minor units), throws on non-integers, and divides
  USD cents by 100 only at the `Intl` boundary. Do money math with `@repo/core/money`, not here.
- **Seasonal events:** `events.<id>.{name,tagline,description,offer}` is keyed by `@repo/core`'s
  `SEASONAL_EVENT_IDS` (kebab ids); `test/catalog.test.ts` fails if an event lacks copy or has extra copy.
  `appearance.*` = storefront appearance panel, `seasonal.*` = shared event UI (ribbon, hero, calendar).
- **`benefit.*`** (storefront trust strip) is static copy with no digits and no `{placeholders}`: there is
  no platform-wide shipping threshold and every window / rate is a `PlatformSettings` tunable
  (`test/catalog.test.ts`).
- Existing catalog keys are camelCase leaves (`common.addToCart`); keep that style within the tree.
- **`crm.*` namespace:** platform default CRM templates (each must pass core `assertCrmTemplate`, and none may
  contain `{couponCode}`; tested in `test/crm-templates.test.ts`), notification titles, and the email /
  unsubscribe / preferences strings.
- **`customerCrm.*` namespace:** the storefront CRM screens (T9.3) — navbar bell, `/account/notifications`,
  `/account/preferences` (per-shop switches) and the public `/unsubscribe` page. (`crm.unsubscribe.*` /
  `crm.preferences.*` predate them and are unused: the unsubscribe API returns no shop name.)
- **`orderLifecycle.*` namespace** (plan 2026-11-30 T11.2): `reason.*` (one label per `@repo/core` `SubOrderRefundReason`; `REFUND_REASON_KEYS` in `src/order-lifecycle.ts` maps the code → key, `test/order-lifecycle.test.ts` checks every code has vi + en text), `notification.*` (ORDER notification titles / bodies the worker renders), `storefront.*` (cancel dialog, refund reason note). Admin text for reject / countdown / bell / SLA settings is `admin.orderLifecycle.*`; the related emails are `email.vendorNewOrder`, `email.subOrderRefunded`, `email.refundSucceeded`.
- **`legal.*` namespace (decision G8):** long-form copy of the storefront legal / help pages — `legal.<page>.{title,
description, intro, sections.<id>.{title, body}}` for `terms`, `privacy`, `cookies`, `returnsPolicy`,
  `shippingPolicy`, `sellerAgreement`, `about`, `contact`, `faq`, plus `legal.nav.*` labels and the draft notice.
  Section order = key order; a blank line in `body` starts a paragraph; no `{braces}` (tested in `test/legal.test.ts`).
  **The text is a draft: a lawyer must review it before launch** (contact addresses use the reserved `.example`
  domain until the company details exist). `cookieConsent.*`, `terms.*` (accept prompt + checkout box) and
  `accountData.*` (export / delete on `/account`) are the related storefront strings.
- Transactional email text lives under `email.*` (+ `paymentSession.description`, sent to payment
  providers); `@workers/jobs` renders it in the recipient's `User.primaryLocale` (`fromCoreLocale`).

## Commands

- `pnpm --filter @repo/i18n typecheck` — `tsc` for `src/` and `test/`
- `pnpm --filter @repo/i18n test` — Vitest (needs `@repo/core` built)
- `pnpm --filter @repo/i18n build` — tsup → `dist/` (ESM + CJS + d.ts)

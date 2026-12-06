# CI/CD Setup — Cloudflare (Workers + Pages) + Fly.io

## Context

Elma e-commerce monorepo currently has:

- `.github/workflows/ci.yml` that lints / typechecks / tests / builds — but does **not deploy** anywhere.
- No `Dockerfile`, no platform configs (Vercel / Fly / Railway / Cloudflare).
- Branches: `dev` (active) + `prod` (production trunk — already renamed on origin from the old `main`).
- 3 deployables: `apps/client` (package `@apps/web`, Next.js 15 SSR), `apps/admin` (Vite SPA), `server` (NestJS + Fastify).

Goal: every push to `dev` triggers a build + deploy of all 3 to the **dev environment**; every push to `prod` (merged from `dev`) triggers the same to the **production environment**.

Chosen stack (per user answers):

| Concern                    | Platform                                                                                       |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| `apps/client` (storefront) | **Cloudflare Workers** — Next.js SSR via `@opennextjs/cloudflare` (subdomain `*.workers.dev`)  |
| `apps/admin`               | **Cloudflare Pages** (subdomain `*.pages.dev`)                                                 |
| `server`                   | dev: **Fly.io** Docker (`elma-api-dev.fly.dev`); prod: **VPS** (see "VPS — prod API + worker") |
| `workers/jobs`             | dev: **Fly.io** Docker app `elma-worker-dev`, no HTTP service; prod: **VPS**                   |
| Postgres                   | dev: **Neon**; prod: Postgres 16 container on the VPS                                          |
| Redis                      | dev: **Upstash**; prod: Redis 7 container on the VPS                                           |
| Secrets                    | GitHub Actions repo secrets, mirrored to Fly via `fly secrets set`                             |

---

## Branch model

```
feature/* ──PR──▶ dev ────push────▶ Deploy DEV
                   │
                   └──PR──▶ prod ────push────▶ Deploy PROD
```

Steps:

1. **Already done** by the user: `main` → `prod` on origin. Local clone still shows `main` (stale) — refresh once:
   ```bash
   git fetch --prune
   git branch -m main prod              # rename local pointer
   git branch --set-upstream-to=origin/prod prod
   ```
2. Confirm `prod` is GitHub's default branch (Settings → Branches → Default branch). PRs from `dev` will target it.
3. Add branch-protection on `prod`: require PR + green CI + 1 review before merge. Recommended for `dev` too.

---

## File map (every file to create or edit)

### New — platform configs

| Path                              | Purpose                                                                                       |
| --------------------------------- | --------------------------------------------------------------------------------------------- |
| `server/Dockerfile`               | Node 24 (pinned digest) build → production-deps-only runtime, runs as `node`                  |
| `.dockerignore` (repo root)       | Build context of both Fly images: drops `.env*`, `node_modules`, `dist`, `.git`, `.claude`    |
| `server/fly.toml`                 | Fly app config (region `sin`, port `3001`, check `/v1/health`, SIGTERM + `kill_timeout` 30s)  |
| `workers/jobs/Dockerfile`         | Node 24 worker image (build context = repo root; `Dockerfile.dockerignore` beside it)         |
| `workers/jobs/fly.toml`           | Worker Fly app config (region `sin`, no `[http_service]`, `kill_timeout` 90s)                 |
| `apps/client/wrangler.jsonc`      | Worker config: `.open-next/worker.js`, `nodejs_compat`, `ASSETS` binding, envs `dev` / `prod` |
| `apps/client/open-next.config.ts` | OpenNext config (read-only static-assets incremental cache — no R2/KV yet)                    |

### New — GitHub Actions workflows

| Path                                            | Triggers                                 | Jobs                                                                          |
| ----------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------- |
| `.github/workflows/ci.yml` _(replace existing)_ | PR open + push to `dev` + push to `prod` | `lint` · `typecheck` · `test` · `build`                                       |
| `.github/workflows/deploy-web.yml`              | push to `dev` or `prod`                  | `opennextjs-cloudflare build` → `opennextjs-cloudflare deploy --env <branch>` |
| `.github/workflows/deploy-admin.yml`            | push to `dev` or `prod`                  | Build Vite → `wrangler pages deploy dist` from `apps/admin` (SPA + function)  |
| `.github/workflows/deploy-server.yml`           | push to `dev` or `prod`                  | `flyctl deploy --app $APP --remote-only`                                      |
| `.github/workflows/deploy-worker.yml`           | push to `dev` or `prod` (worker paths)   | `flyctl deploy --app elma-worker-<branch> --remote-only` (no smoke check)     |

Each deploy workflow:

- `needs: ci` to gate on green tests.
- Branch-based env selection: `${{ github.ref_name }}` is already `dev` or `prod`, used directly as the secret suffix and Fly app suffix.
- Concurrency group `deploy-${{ github.workflow }}-${{ github.ref }}` w/ `cancel-in-progress: true`.
- pnpm + Turbo cache restored from `actions/cache` keyed on `pnpm-lock.yaml` + `turbo.json`.
- Every `uses:` is pinned to a full commit SHA with the version in a comment (`actions/checkout@<sha> # v4.4.0`), never a movable tag or branch — these jobs hold `FLY_API_TOKEN` / `CLOUDFLARE_API_TOKEN`. `.github/dependabot.yml` (github-actions, weekly) proposes the bumps; the CI step "Workflow actions pinned to commit SHAs" fails on any `uses:` that is not a 40-hex SHA. Every workflow declares `permissions:` (`contents: read`, plus `deployments: write` where Pages/Workers deploys need it).

### Edits

| Path                         | Change                                                                                        |
| ---------------------------- | --------------------------------------------------------------------------------------------- |
| `apps/client/package.json`   | Add `@opennextjs/cloudflare` + devDep `wrangler`; scripts `preview` / `deploy` / `cf-typegen` |
| `apps/client/next.config.ts` | No `output: 'export'`; next-intl plugin + `initOpenNextCloudflareForDev()`                    |
| `apps/admin/package.json`    | Add devDep `wrangler`                                                                         |
| `.env.example`               | Add comment block listing the GitHub secret keys + Fly secret keys (no values)                |
| `README.md`                  | Add a brief "Deploy" section pointing at the workflows + the 6 public URLs                    |

---

## Cloudflare Workers — storefront (`apps/client`)

The storefront renders SSR on a Worker built by `@opennextjs/cloudflare` (roadmap D1). Nothing to create by hand: the first `opennextjs-cloudflare deploy --env <branch>` creates the Worker.

| Branch | wrangler env | Worker          | Public URL                                    |
| ------ | ------------ | --------------- | --------------------------------------------- |
| `dev`  | `dev`        | `elma-web-dev`  | `https://elma-web-dev.<account>.workers.dev`  |
| `prod` | `prod`       | `elma-web-prod` | `https://elma-web-prod.<account>.workers.dev` |

`deploy-web.yml` steps: `pnpm install --frozen-lockfile` → `pnpm turbo run build --filter=@apps/web^...` (builds `@repo/core` / `@repo/i18n` / `@repo/sdk` dist) → in `apps/client`: `pnpm exec opennextjs-cloudflare build --env $BRANCH` (runs `next build`, writes `.open-next/`) → `pnpm exec opennextjs-cloudflare deploy --env $BRANCH`. `API_URL` (server-side) is set for `next build`; at runtime the Worker reads `API_URL` from the `vars` of its `wrangler.jsonc` environment. `NEXT_PUBLIC_API_URL` is deliberately **not** set: the browser calls `/v1` on the storefront origin (see "Same-origin `/v1` proxies"). `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` are exposed to the deploy step only.

Caching: `open-next.config.ts` uses the read-only static-assets incremental cache, so no R2 bucket / KV / Durable Object is needed yet. When pages start using ISR or `revalidate`, switch to the R2 incremental cache and add the bucket + `WORKER_SELF_REFERENCE` service binding to `wrangler.jsonc` (https://opennext.js.org/cloudflare/caching). Custom domains: add a `routes` entry per env in `wrangler.jsonc`.

Runtime secret (**required in production**, one-time per env, kept across deploys): `SSR_CLIENT_KEY` — the storefront's server-side API reads send it with the visitor's IP (`CF-Connecting-IP`) so the API rate-limits them per visitor instead of per Worker egress IP. Same value on the Worker and on the API of that environment:

```bash
KEY=$(openssl rand -base64 32)
fly secrets set --app elma-api-dev SSR_CLIENT_KEY="$KEY"
cd apps/client && printf '%s' "$KEY" | pnpm exec wrangler secret put SSR_CLIENT_KEY --env dev
```

The API refuses to boot with `NODE_ENV=production` without it. Unset on the Worker (or different values) → every visitor's SSR reads share the Worker egress IP's single bucket (`RATE_LIMIT_MAX`/min), which one client looping over product pages can exhaust (every page render then answers 429 → error page) — so set it on both sides in every deployed environment. It is a runtime secret, not a build variable: it is not in GitHub secrets and never `NEXT_PUBLIC_`.

Local check of the Workers build: `pnpm --filter @apps/web preview` (OpenNext build + `wrangler dev`).

## Cloudflare Pages — admin project to create

Create via dashboard (one-time, manual):

| CF Pages project | Production branch | Preview branches | Public URL                                                   |
| ---------------- | ----------------- | ---------------- | ------------------------------------------------------------ |
| `elma-admin`     | `prod`            | `dev`            | prod `elma-admin.pages.dev` · dev `dev.elma-admin.pages.dev` |

Connect the project's GitHub source to the repo so CF's own auto-deploy is **disabled** — Actions drive the deploy via `wrangler pages deploy`. (CF auto-deploy can't run our pnpm/Turbo monorepo build correctly.)

`deploy-admin.yml` builds the SPA **without** `VITE_API_URL` and runs `wrangler pages deploy dist --project-name=elma-admin --branch=<branch>` with `apps/admin` as the working directory, so wrangler also bundles `apps/admin/functions/` (the `/v1` proxy) and applies `apps/admin/wrangler.jsonc` (`API_ORIGIN` per Pages environment: `preview` = branch `dev`, `production` = branch `prod`). With a `wrangler.jsonc` in place, that file — not the dashboard — is the source of the project's variables.

## Same-origin `/v1` proxies (storefront + admin)

Decision H3 (`docs/superpowers/plans/2026-11-26-completion-and-hardening.md`): the frontends and the API are on different sites (`*.workers.dev`, `*.pages.dev`, `*.fly.dev`), and browsers do not send a `SameSite=Lax` cookie on a cross-site `fetch`. So each frontend serves the API under its own origin and the browser only ever calls relative `/v1/...`:

| Frontend   | Proxy                                                          | Upstream from                                   |
| ---------- | -------------------------------------------------------------- | ----------------------------------------------- |
| Storefront | Next route handler `apps/client/src/app/v1/[...path]/route.ts` | `API_URL` (`apps/client/wrangler.jsonc` vars)   |
| Admin      | Pages Function `apps/admin/functions/v1/[[path]].ts`           | `API_ORIGIN` (`apps/admin/wrangler.jsonc` vars) |

Both call `proxyApiRequest` (`@repo/sdk/proxy`): only `/v1/*`, only to that fixed origin, streamed bodies (SSE works), `Set-Cookie` and 3xx `Location` passed through untouched, client-supplied `X-Forwarded-*` dropped. SSR does not go through the proxy (the Worker calls `API_URL` directly), nor do payment / Cloudflare Stream webhooks (they call the API host).

**Per environment, the owner must set (one-time):**

| Where                                                                                                                                                                                 | Key                           | Value                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------------------------- |
| API (`fly secrets set --app elma-api-<env>`)                                                                                                                                          | `OAUTH_CALLBACK_ORIGIN_WEB`   | storefront origin, e.g. `https://elma-web-dev.<account>.workers.dev`              |
|                                                                                                                                                                                       | `OAUTH_CALLBACK_ORIGIN_ADMIN` | admin origin: `https://dev.elma-admin.pages.dev` / `https://elma-admin.pages.dev` |
|                                                                                                                                                                                       | `AUTH_REDIRECT_URL_WEB`       | `<storefront origin>/auth/callback`                                               |
|                                                                                                                                                                                       | `AUTH_REDIRECT_URL_ADMIN`     | `<admin origin>/auth/callback`                                                    |
|                                                                                                                                                                                       | `WEB_ORIGIN` / `ADMIN_ORIGIN` | the same two origins (CORS, links in emails)                                      |
|                                                                                                                                                                                       | `API_PROXY_SECRET`            | `openssl rand -base64 32` — one value per environment                             |
| Storefront Worker (`wrangler secret put API_PROXY_SECRET --env dev\|prod`, in `apps/client`)                                                                                          | `API_PROXY_SECRET`            | the API's value for that environment                                              |
| Pages project `elma-admin` (dashboard → Settings → Variables and Secrets, or `wrangler pages secret put API_PROXY_SECRET --project-name elma-admin`), **both** Preview and Production | `API_PROXY_SECRET`            | Preview = the dev API's value, Production = the prod API's value                  |

`GOOGLE_OAUTH_CALLBACK_URL` / `FACEBOOK_OAUTH_CALLBACK_URL` are no longer read — remove them from Fly / Doppler. The API **refuses to boot in production** while `OAUTH_CALLBACK_ORIGIN_WEB` / `_ADMIN` are unset or point at localhost, or while `API_PROXY_SECRET` is unset — set them before deploying this change. Sign-in only works on the one origin configured per app: a Pages per-deployment URL (`<hash>.elma-admin.pages.dev`) or a second domain serves the app, but a login started there fails at the callback.

`API_PROXY_SECRET` is what lets the API see the end user's IP: the proxy writes `X-Forwarded-For: <CF-Connecting-IP>` and presents the secret; the API then counts the proxy as one more trusted hop on top of `TRUSTED_PROXY_HOPS=1` (Fly edge, `server/fly.toml` — do **not** raise it to 2: direct callers would then choose their own rate-limit bucket). If a frontend's value is missing or differs from the API's, requests still work, but all browser traffic of that frontend shares the rate-limit buckets of Cloudflare's egress IPs (429s under real load) and VNPay receives that egress IP as `vnp_IpAddr`. After the first deploy, check one proxied request in the API log: its `x-forwarded-for` must read `<your IP>, <Cloudflare egress IP>` (two entries; a third would mean another hop sits in between and the count needs revisiting).

### Admin 2FA (T11.5, decision G9)

The API encrypts admins' TOTP secrets and keys the recovery-code HMAC with `MFA_ENCRYPTION_KEY` (32 bytes, base64). It is **required in production** (boot fails without it) and optional elsewhere (unset → enrolment answers 503 `auth.error.mfa-unavailable`). One value per environment, API only (no frontend or worker reads it); rotating it voids every enrolled factor and recovery code (admins reset each other's factor, or everyone enrols again):

```bash
fly secrets set --app elma-api-dev MFA_ENCRYPTION_KEY="$(openssl rand -base64 32)"
fly secrets set --app elma-api-prod MFA_ENCRYPTION_KEY="$(openssl rand -base64 32)"
```

`ADMIN_MFA_REQUIRED` (optional, `true` / `false`) decides whether `/v1/platform/*` refuses PLATFORM_STAFF / PLATFORM_ADMIN sessions that did not pass the second factor; unset = on when `NODE_ENV=production` (both Fly apps), off in dev, tests and e2e. Before the first production deploy of this change, every platform user must be able to enrol at their next sign-in (the admin app shows the enrolment screen), so no extra step is needed — but keep one admin able to sign in to reset a colleague's lost factor (`/platform/users` → "Reset 2FA").

### OAuth redirect URIs (Google + Facebook consoles)

The provider sends the browser back to the origin of the app that started the login, so **each app origin of each environment** needs its callback registered — "Authorised redirect URIs" of the Google OAuth client, "Valid OAuth Redirect URIs" of Facebook Login:

```
https://elma-web-dev.<account>.workers.dev/v1/auth/google/callback
https://elma-web-dev.<account>.workers.dev/v1/auth/facebook/callback
https://dev.elma-admin.pages.dev/v1/auth/google/callback
https://dev.elma-admin.pages.dev/v1/auth/facebook/callback
https://elma-web-prod.<account>.workers.dev/v1/auth/google/callback
https://elma-web-prod.<account>.workers.dev/v1/auth/facebook/callback
https://elma-admin.pages.dev/v1/auth/google/callback
https://elma-admin.pages.dev/v1/auth/facebook/callback
http://localhost:3001/v1/auth/google/callback        # local dev (callback origins default to the API)
http://localhost:3001/v1/auth/facebook/callback
```

The old `https://elma-api-<env>.fly.dev/v1/auth/<provider>/callback` entries can be removed. A custom domain later means: new origins in the table above, new redirect URIs here.

---

## VPS — prod API + worker

Decided 2026-12-04: production `server` + `workers/jobs` run on a DigitalOcean droplet (`178.128.214.11`,
Ubuntu 26.04, 1 vCPU / 1 GB RAM + 2 GB swap, Docker + Compose) instead of Fly; Postgres and Redis run
there too. The storefront and admin stay on Cloudflare. Fly (`deploy-server.yml`, `deploy-worker.yml`) now
deploys `dev` only.

- **Layout on the VPS:** `/srv/apps/caddy` — the VPS-wide Caddy reverse proxy (ports 80/443, automatic
  HTTPS), joined to the external docker network `web`; `/srv/apps/elma` — `compose.yml` (copied from
  `deploy/vps/compose.yml` on every deploy), `sync-env.sh` (same, from `deploy/vps/`), `.doppler-token`
  (read-only Doppler service token for `elma-ecommerce` / `prd`, mode 600, **only on the VPS**), `.env`
  (rendered from Doppler by `sync-env.sh`, mode 600; the previous one is kept as `.env.prev`), `.deployed`
  (last deployed `IMAGE_TAG`). Services: `postgres`, `redis` (`noeviction`, AOF), `api`
  (container `elma-api`, on `web` so Caddy reaches `elma-api:3001`), `worker`, and the one-off `migrate`
  (profile `tools`). Postgres / Redis publish no ports and are pinned by digest (bump them on purpose).
  `TRUSTED_PROXY_HOPS=1` (Caddy). Prisma pools: api `connection_limit=5`, worker 7
  (`3 × OUTBOX_CONCURRENCY + 1`). Memory limits and Node heaps are in the compose header comment.
- **Workflow `deploy-vps.yml`** (push to `prod` touching the API / worker / their packages / root build
  files, or manual dispatch — both jobs refuse any ref but `prod`): builds `ghcr.io/lecaotanloc289/elma-api`
  and `…/elma-worker` (tags `<sha>` + `prod`, GHA layer cache, `org.opencontainers.image.source` label so
  the packages are linked to the repo) → SSH with the pinned ED25519 host key → copies `sync-env.sh` and
  renders `.env` from Doppler (on failure nothing on the VPS changes) → copies `compose.yml` → logs the VPS in to GHCR with the job's short-lived `GITHUB_TOKEN` (logged out at the end) → pulls the app
  images → `up --wait postgres redis` → `run --rm -T migrate` (`prisma migrate deploy`) →
  `up --wait api worker` (api must turn healthy on `/v1/health`) → 30 s later the worker must still be
  running with 0 restarts (it has no healthcheck) — on any failure the step prints `ps` + the last 80 log
  lines and fails → removes images unused for 7 days. Never cancelled mid-run. Then a public smoke check
  of `$VPS_API_URL/v1/health` (repo variable, skipped when unset).
- **GitHub secrets:** `SSH_HOST`, `SSH_USER`, `SSH_KEY` (private key whose public half is the
  `gh-actions-deploy` entry in the VPS `authorized_keys`). Rebuilt droplet → update the pinned host key in
  the workflow (`ssh-keyscan -t ed25519 <ip>`).
- **Runtime env = Doppler `elma-ecommerce` / `prd`** (workplace "chillchill"; `doppler.yaml` links the
  repo to the same project). Edit secrets there, never `.env` on the VPS (the next deploy overwrites it);
  to apply without a deploy: `/srv/apps/elma/sync-env.sh && cd /srv/apps/elma && docker compose up -d`.
  `sync-env.sh` downloads the config through the Doppler API with `.doppler-token`, writes every key
  single-quoted (compose then reads `$` / `#` literally) and drops `DOPPLER_*` and the keys in its
  `SKIP_KEYS` (`PG_CA_CERT`, unused here). It **fails and keeps the old `.env`** when Doppler is unreachable,
  `POSTGRES_PASSWORD` is missing, or a value holds a newline or a single quote (the error names the key);
  the previous file is kept as `.env.prev` (mode 600). The service token was created once with
  `doppler configs tokens create vps-elma-api --project elma-ecommerce --config prd --plain` and written
  to `/srv/apps/elma/.doppler-token` (mode 600); a new droplet needs the same.
  Older keys of that config are reused through Doppler references instead of copies:
  `GOOGLE_OAUTH_CLIENT_ID|SECRET` = `${GOOGLE_CLIENT_ID|SECRET}`, `S3_ENDPOINT` / `S3_ACCESS_KEY_ID` /
  `S3_SECRET_ACCESS_KEY` / `MEDIA_PUBLIC_BASE_URL` / `S3_BUCKET_MEDIA` = `${R2_ENDPOINT}` / … /
  `${R2_PUBLIC_BASE_URL}` / `${R2_BUCKET}`, `CLOUDFLARE_STREAM_ACCOUNT_ID` = `${CLOUDFLARE_ACCOUNT_ID}`.
  `S3_BUCKET_KYC` = `elma-ecommerce-kyc` (private R2 bucket, APAC, created 2026-12-04; the media bucket is
  `${R2_BUCKET}`). `POSTGRES_PASSWORD`,
  `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `CRM_UNSUBSCRIBE_SECRET`, `API_PROXY_SECRET`, `SSR_CLIENT_KEY`
  were generated on the server and moved into Doppler (copy the last two to the storefront Worker / admin
  Pages project; changing `POSTGRES_PASSWORD` in Doppler does not change the existing database role).
  Everything the API and worker require in production must be set before they boot: the public origins (`API_PUBLIC_URL`, `WEB_ORIGIN`, `ADMIN_ORIGIN`,
  `OAUTH_CALLBACK_ORIGIN_WEB|ADMIN`, `AUTH_REDIRECT_URL_WEB|ADMIN`), Google + Facebook OAuth, S3 / R2
  (`S3_*`, `MEDIA_PUBLIC_BASE_URL`), Cloudflare Stream (`LIVE_STREAM_PROVIDER=cloudflare` + `CLOUDFLARE_*`),
  SMTP; VNPay / Stripe keys are optional. `DATABASE_URL`, `REDIS_URL`, `NODE_ENV`, `PORT` and
  `TRUSTED_PROXY_HOPS` come from `compose.yml` and win over the same keys in Doppler (its `DATABASE_URL`
  is ignored on the VPS). `POSTGRES_PASSWORD` is put into a URL unencoded: keep it hex / base64url.
- **Domain:** `elma-api.lecaotanloc.dev` (zone `lecaotanloc.dev` on Cloudflare DNS). A record → the
  droplet IP, **DNS only** (grey cloud): Caddy gets the Let's Encrypt certificate itself, and a Cloudflare
  proxy hop would break `TRUSTED_PROXY_HOPS=1`. Caddy site block in `/srv/apps/caddy/Caddyfile`
  (`elma-api.lecaotanloc.dev { reverse_proxy elma-api:3001 }`; after an edit:
  `docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile`). The same origin is the prod
  `API_URL` in `apps/client/wrangler.jsonc` + `deploy-web.yml`, `API_ORIGIN` (production) in
  `apps/admin/wrangler.jsonc`, `API_PUBLIC_URL` in the VPS `.env` and the repo variable `VPS_API_URL`.
  Changing it means updating all of them.
- **Rollback:** `cd /srv/apps/elma && IMAGE_TAG=<older sha> docker compose up -d api worker` (images used in
  the last 7 days stay on the VPS; an older sha is pulled from GHCR — `docker login ghcr.io` with a token
  that can read the package first). Migrations are forward-only, so roll back code only
  across releases that did not migrate.
- **Backups:** not automated yet — `docker compose exec postgres pg_dump -U elma elma | gzip > …` until a
  scheduled dump / droplet backups are set up.

## Fly.io — apps to create (dev)

```bash
fly launch --no-deploy --name elma-api-dev  --region sin --copy-config server/fly.toml
fly launch --no-deploy --name elma-api-prod --region sin --copy-config server/fly.toml
```

Size: `shared-cpu-1x 256mb` for `elma-api-dev` (~$1.94 / mo), `512mb` for `elma-api-prod`.

Secrets set per app via `fly secrets set --app elma-api-{dev|prod} KEY=value` (see secret list below).

Worker apps (`workers/jobs`, outbox dispatcher — see `workers/jobs/CLAUDE.md`):

```bash
fly launch --no-deploy --name elma-worker-dev  --region sin --copy-config workers/jobs/fly.toml
fly launch --no-deploy --name elma-worker-prod --region sin --copy-config workers/jobs/fly.toml
fly secrets set --app elma-worker-dev DATABASE_URL=... REDIS_URL=... SMTP_HOST=... SMTP_PORT=... SMTP_USER=... SMTP_PASS=... SMTP_FROM=... \
  WEB_ORIGIN=... ADMIN_ORIGIN=... API_PUBLIC_URL=https://elma-api-dev.fly.dev VNPAY_TMN_CODE=... VNPAY_HASH_SECRET=... \
  VNPAY_PAY_URL=... VNPAY_API_URL=... STRIPE_SECRET_KEY=... CRM_UNSUBSCRIBE_SECRET=<same value as elma-api-dev> \
  LIVE_STREAM_PROVIDER=cloudflare CLOUDFLARE_STREAM_ACCOUNT_ID=... CLOUDFLARE_STREAM_API_TOKEN=... CLOUDFLARE_STREAM_CUSTOMER_CODE=...
```

`CRM_UNSUBSCRIBE_SECRET` is required by the worker (it fails to boot without it) and must equal the API's
value of the same environment: the worker derives the unsubscribe token for CRM emails, the API verifies it.

The worker also runs the live-shopping outbox handlers and grace queue, so it needs the same
`LIVE_STREAM_PROVIDER=cloudflare` + `CLOUDFLARE_STREAM_ACCOUNT_ID` / `_API_TOKEN` / `_CUSTOMER_CODE` as the API
of that environment (not the webhook secrets). Like the API it **refuses to boot** in production with the
default `fake` provider or a missing key — set these secrets before deploying a worker image that has the live
handlers. Its Redis must be durable (`maxmemory-policy noeviction`, AOF): delayed grace jobs live only there.

Stripe webhook endpoint (Stripe dashboard, per environment): `POST https://<api>/v1/payments/webhook/stripe`,
subscribed to `checkout.session.*` **and** the refund events `refund.updated`, `refund.failed`,
`charge.refund.updated` (they settle PENDING refunds). The worker's `reconcile-pending-refunds` job is the
backstop for both providers; its defaults (`JOB_RECONCILE_PENDING_REFUNDS_EVERY_MS` 10 min,
`REFUND_RECONCILE_AFTER_MINUTES` 15) need no secret.

Run exactly one machine per worker app for now (`fly scale count 1`); more are safe (claims use `FOR UPDATE SKIP LOCKED`) but not needed.

`server/fly.toml`:

```toml
app = "elma-api-dev"           # overridden at deploy via --app flag
primary_region = "sin"
kill_signal = "SIGTERM"        # graceful shutdown: drain ≤ 20 s, forced exit at 25 s
kill_timeout = "30s"           # Fly's default (SIGINT, 5 s) would cut the drain short
[build]
  dockerfile = "Dockerfile"
[http_service]
  internal_port = 3001
  force_https = true
  auto_stop_machines = "stop"   # dev only; prod uses "off"
  min_machines_running = 0      # dev only; prod uses 1
[[http_service.checks]]
  grace_period = "10s"
  interval = "30s"
  method = "get"
  path = "/v1/health"
  timeout = "5s"
```

`server/Dockerfile` outline (build context = repo root, so the root `.dockerignore` applies):

```dockerfile
# Pinned by digest; Dependabot (docker, /server) bumps it.
FROM node:24-slim@sha256:<digest> AS base
RUN apt-get install openssl ca-certificates && corepack prepare pnpm@9.15.0 --activate
WORKDIR /repo

# The API + its workspace packages (+ root devDeps: tsup).
FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json turbo.json tsconfig.base.json ./
COPY packages packages/
COPY server server/
RUN pnpm install --frozen-lockfile --filter "@server/api..." --filter "ecommerce-system"
RUN pnpm --filter @repo/db generate && pnpm --filter "@server/api..." run build

# Same tree, production dependencies only. The root `prepare` (husky, a devDependency) would
# fail a --prod install, so it is dropped from the image's package.json first.
FROM build AS prod
RUN rm -rf node_modules packages/*/node_modules server/node_modules && npm pkg delete scripts.prepare
RUN pnpm install --frozen-lockfile --prod --filter "@server/api..." && pnpm --filter @repo/db generate

# Root-owned, read-only files; the process runs as `node`.
FROM base AS runtime
ENV NODE_ENV=production PORT=3001
COPY --from=prod /repo /repo
WORKDIR /repo/server
USER node
CMD ["node", "dist/main.js"]
```

---

## Neon — DB branching

One Neon project `elma`:

- Default branch `prod` (used by `elma-api-prod`).
- Child branch `dev` (used by `elma-api-dev`). Created from `prod` so schema is in sync; can be reset on demand.

Connection strings (pooled + direct) stored as GitHub secrets `DATABASE_URL_DEV` / `DATABASE_URL_PROD` and `SHADOW_DATABASE_URL_DEV` / `_PROD`.

Optional follow-up: GitHub Action that branches Neon per PR (`@neondatabase/create-branch-action`) — out of scope for v1.

---

## Upstash — Redis

Two databases:

- `elma-dev` (regional Singapore, free tier — 10 000 commands / day, plenty for dev).
- `elma-prod` (regional Singapore, pay-as-you-go).

Connection URLs stored as `REDIS_URL_DEV` / `REDIS_URL_PROD`.

---

## Secrets — exact keys

**GitHub repo secrets** (one of each per env unless noted):

```
CLOUDFLARE_API_TOKEN          # one — both envs share; scoped to "Workers Scripts: edit" (storefront) + "Pages: edit" (admin)
CLOUDFLARE_ACCOUNT_ID         # one
FLY_API_TOKEN                 # one — generate with `fly tokens create deploy`

DATABASE_URL_DEV
DATABASE_URL_PROD
SHADOW_DATABASE_URL_DEV
SHADOW_DATABASE_URL_PROD
REDIS_URL_DEV
REDIS_URL_PROD

JWT_ACCESS_SECRET_DEV
JWT_ACCESS_SECRET_PROD
JWT_REFRESH_SECRET_DEV
JWT_REFRESH_SECRET_PROD

CRM_UNSUBSCRIBE_SECRET_DEV / _PROD   (API + worker, same value per env)
MFA_ENCRYPTION_KEY_DEV / _PROD       (API only; 32 bytes base64; required by the prod API — see "Admin 2FA")
GOOGLE_OAUTH_CLIENT_ID_DEV
GOOGLE_OAUTH_CLIENT_ID_PROD
GOOGLE_OAUTH_CLIENT_SECRET_DEV
GOOGLE_OAUTH_CLIENT_SECRET_PROD
FACEBOOK_OAUTH_CLIENT_ID_DEV
FACEBOOK_OAUTH_CLIENT_ID_PROD
FACEBOOK_OAUTH_CLIENT_SECRET_DEV
FACEBOOK_OAUTH_CLIENT_SECRET_PROD

VNPAY_TMN_CODE_DEV / _PROD
VNPAY_HASH_SECRET_DEV / _PROD
STRIPE_SECRET_KEY_DEV / _PROD
STRIPE_WEBHOOK_SECRET_DEV / _PROD

SMTP_HOST_DEV / _PROD
SMTP_USER_DEV / _PROD
SMTP_PASS_DEV / _PROD
```

The frontends no longer get a public API URL at build time (`NEXT_PUBLIC_API_URL` / `VITE_API_URL` stay unset in the deploy workflows): the browser calls `/v1` on the app's own origin. The API origin is server-side configuration, committed in the wrangler configs (it is not a secret):

```yaml
# deploy-web.yml — for `next build` only; the Worker reads API_URL from apps/client/wrangler.jsonc vars
env:
  API_URL: ${{ github.ref_name == 'prod' && 'https://elma-api.lecaotanloc.dev' || 'https://elma-api-dev.fly.dev' }}
```

`apps/admin/wrangler.jsonc` holds `API_ORIGIN` for the Pages `preview` / `production` environments. `API_PROXY_SECRET` and the `OAUTH_CALLBACK_ORIGIN_*` values are set directly on Fly / the Worker / the Pages project (see "Same-origin `/v1` proxies"), not through GitHub secrets.

---

## Reused / existing assets

- **`turbo.json`** already declares `build` outputs (`.next/**`, `dist/**`) — `actions/cache` can key on its hash.
- **`pnpm-lock.yaml`** + `pnpm-workspace.yaml` already in place — Actions uses `pnpm/action-setup@v4` w/ frozen lockfile.
- **Existing `.github/workflows/ci.yml`** stays the foundation — only add triggers for `dev` + `production` and downgrade `main` from the triggers list.
- **Existing `pnpm dev` / `pnpm build` pipelines** are unchanged — the workflows just call them.
- **Existing `.env.example`** documents all runtime variables — secret list above is the same set, split by env.

---

## Order of execution (when the user gives green light)

0. **Persist this plan inside the repo** so the team can reference it without leaving git.
   - Copy this file to `docs/ci-cd-plan.md` on the `dev` branch.
   - Commit alone (`docs(ci): persist deploy plan`) before any code changes — gives a clean rollback anchor if anything below goes sideways.

1. Branch / local hygiene
   - `git fetch --prune`
   - `git branch -m main prod` (or `git branch -D main && git switch -t origin/prod`).
   - `git branch --set-upstream-to=origin/prod prod`.
   - GitHub: confirm default branch = `prod`, add branch protection (PR + green CI + 1 review).

2. External account prep (manual, one-time, **user does this**)
   - Create Neon project `elma` + `dev` branch; copy 4 connection strings.
   - Create Upstash DBs `elma-dev` + `elma-prod`; copy URLs.
   - Create CF Pages project `elma-admin` linked to GitHub repo, **auto-deploy off**, prod branch = `prod`. (The storefront Workers `elma-web-dev` / `elma-web-prod` are created by their first deploy.)
   - Create Fly apps `elma-api-dev` + `elma-api-prod`; `fly secrets set` for each.
   - Create CF API token + Fly deploy token + add all GitHub repo secrets listed above.

3. Code changes (PR on `dev`)
   - Add `server/Dockerfile`, `.dockerignore` (repo root — the build context), `server/fly.toml`.
   - Add 3 deploy workflows.
   - Update `ci.yml` triggers to `dev` + `prod`.
   - Add `@opennextjs/cloudflare` + `wrangler` to `apps/client` (+ `wrangler.jsonc`, `open-next.config.ts`); add `wrangler` to `apps/admin` devDeps.
   - Update `.env.example` + `README.md` deploy section.
   - Commit on `dev`.

4. First-run validation
   - Push `dev` → watch Actions → confirm 3 deploys complete green.
   - Hit dev endpoints (see Verification).
   - PR `dev` → `prod` → merge → confirm prod deploys.

### Rollout notes for the hardening release (plan 2026-11-26, wave 10)

Do these for each environment when the wave-10 `dev` first deploys:

- **Before the deploy:**
  - Set `SSR_CLIENT_KEY` and `API_PROXY_SECRET` on the API. The API refuses to boot in production without them, and they must differ from each other and not start with `change-me`.
  - Set the same `SSR_CLIENT_KEY` on the storefront Worker, and the same `API_PROXY_SECRET` on the Worker and the Pages project (see "Same-origin `/v1` proxies").
- **After the deploy:**
  - Rotate `CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET` (API secret + the Cloudflare Stream notification): request logs written before this release contain it.
  - Platform admins and vendor users must sign in to the admin console once more. Sessions are now scoped to the app that started them, so a privileged pre-release refresh token is revoked at its next refresh. Customer-only sessions are kept.
- **Optional, recommended:** `ALTER ROLE <api role> SET statement_timeout = '15s'` on the Neon database, because the pooled connection string does not accept startup options. The worker and the API already bound their own Redis and outbound calls.
- The new migrations are forward-only: products `max_per_customer`, rating counters + trigger, trigram slug index, payout index. A data-only restore of `reviews` needs `pg_restore --disable-triggers` (`packages/db/CLAUDE.md`).

---

## Verification

After step 4 (first push to `dev`):

```bash
# 1. CI gate
gh run watch                                       # follows the latest run

# 2. Server health
curl -sS https://elma-api-dev.fly.dev/v1/health     # → {"status":"ok"} expected
fly status --app elma-api-dev                      # at least 1 machine "passing"

# 3. Web + admin
WEB=https://elma-web-dev.<account>.workers.dev
curl -sS -o /dev/null -w "%{http_code}\n" $WEB/                    # 307 → /vi
curl -sS -o /dev/null -w "%{http_code}\n" $WEB/vi                  # 200, <html lang="vi">
curl -sS -o /dev/null -w "%{http_code}\n" $WEB/en/design-system    # 200, <html lang="en">
curl -sS -o /dev/null -w "%{http_code}\n" https://dev.elma-admin.pages.dev/

# 3b. Same-origin /v1 proxies (both must answer from the API, not with HTML)
curl -sS $WEB/v1/health                                             # → {"status":"ok"}
curl -sS https://dev.elma-admin.pages.dev/v1/health                 # → {"status":"ok"}
curl -sS -o /dev/null -D - "$WEB/v1/auth/google?app=web" | grep -iE "^(HTTP|location|set-cookie)"
#   302, Location: accounts.google.com … redirect_uri=<WEB>/v1/auth/google/callback, Set-Cookie: oauth_state_web=…

# 4. Browser smoke test
open $WEB/vi/design-system     # tokens render, no console errors
open https://dev.elma-admin.pages.dev/   # sign in, reload → still signed in (refresh cookie is first-party)

# 5. DB connectivity
fly ssh console --app elma-api-dev -C "node -e \"require('@prisma/client');console.log('ok')\""
```

After merging `dev → prod`:

```bash
gh run watch
curl -sS https://elma-api.lecaotanloc.dev/v1/health
curl -sS -o /dev/null -w "%{http_code}\n" https://elma-web-prod.<account>.workers.dev/vi
curl -sS -o /dev/null -w "%{http_code}\n" https://elma-admin.pages.dev/
```

Rollback drill: revert the last commit on `prod` and push — workflow redeploys the previous artifact within ~3 minutes.

---

## CI details (T6.1)

- **`ci.yml`** (push/PR to `dev`/`prod`): a `postgres:16` service for the `@repo/db` tests, with `DATABASE_URL` /
  `SHADOW_DATABASE_URL` exported for the job (a `ecommerce_shadow` database is created by a step) and forwarded to
  `@repo/db#test` by `turbo.json` (`passThroughEnv`, uncached; `DOCKER_HOST` / `TESTCONTAINERS_*` are passed to every task).
  The API and worker integration suites start their own Testcontainers (Docker is preinstalled on `ubuntu-latest`).
  The SDK drift check (`pnpm sdk:generate`, fails on any change to `packages/sdk/openapi.json` / `src/schema.d.ts`) is unchanged.
- **Node version:** Node 24 LTS everywhere (decided 2026-11-26): every workflow reads `.nvmrc` (`node-version-file`) = `24`, root
  and worker `engines` require >= 24, and the server and worker Dockerfiles build from `node:24-slim`.
- **`e2e.yml`**: PRs into `prod` + manual dispatch. Postgres + Redis services, installs Chromium, runs `pnpm e2e`
  (builds the API, worker and both frontends for the e2e ports, boots them, runs the Playwright flows), uploads the
  Playwright report on failure. See `e2e/CLAUDE.md`.

---

## Out of scope (call out for follow-ups)

- Auto-branching Neon per PR.
- Turbo remote cache backed by Cloudflare R2 (speeds up CI by ~40 %).
- Custom domains (waiting on user to buy / point CNAMEs).
- Sentry / OpenTelemetry wiring.
- Migration runner step (`prisma migrate deploy`) — should be added once `packages/db` is real; placeholder in plan.
- E2E (Playwright) smoke tests **against the deployed** environments (the pre-merge suite already exists, see "CI details" below).

---

## Public URLs (after first deploy)

| Service    | Dev                                          | Production                                    |
| ---------- | -------------------------------------------- | --------------------------------------------- |
| Storefront | `https://elma-web-dev.<account>.workers.dev` | `https://elma-web-prod.<account>.workers.dev` |
| Admin      | `https://dev.elma-admin.pages.dev`           | `https://elma-admin.pages.dev`                |
| API        | `https://elma-api-dev.fly.dev`               | `https://elma-api.lecaotanloc.dev` (VPS)      |

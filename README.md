# ecommerce-system

Multi-vendor marketplace monorepo with international reach (Vietnamese and English, VND and USD).

> **Status: early stage.** The workspace, tooling and local services are in place. Application code is still scaffolding, so there is nothing to run end to end yet.

## How it works

- **Customer** browses, orders and pays through the platform.
- **Vendor** applies to sell and becomes active after admin approval. Manages their own products, sub-orders and payouts.
- **Platform** approves vendors, holds payments in escrow, charges commission and releases payouts after a hold period.

An order with products from several vendors is split into one sub-order per vendor inside a single database transaction.

## Tech stack

| Area | Choice |
| --- | --- |
| Monorepo | pnpm workspaces, Turborepo |
| Storefront (`apps/web`) | Next.js 15, React 19, Tailwind v4, shadcn/ui, next-intl |
| Admin and vendor dashboard (`apps/admin`) | Vite, React 19, React Router 7, TanStack Query, Zustand |
| API (`server`) | NestJS 11 on Fastify, Zod validation, OpenAPI |
| Database | PostgreSQL, Prisma |
| Cache and queues | Redis, BullMQ |
| Storage | S3-compatible (MinIO locally) |
| Payments | VNPay (domestic), Stripe (international) |
| Quality | ESLint, Prettier, Husky, commitlint, GitHub Actions |

## Repository layout

```
apps/       web (storefront), admin (platform and vendor dashboard)
server/     NestJS API
packages/   config, core, db, i18n, payments, sdk, ui
docker/     local service init scripts
```

## Getting started

Requires Node.js 20+ and pnpm 9+.

```bash
pnpm install
cp .env.example .env
pnpm services:up      # Postgres, Redis, MinIO, MailHog via Docker Compose
pnpm typecheck
pnpm lint
```

Other scripts: `pnpm dev`, `pnpm build`, `pnpm test`, `pnpm db:migrate`, `pnpm db:seed`, `pnpm services:down`.

## Contributing

Commits follow [Conventional Commits](https://www.conventionalcommits.org). Project rules live in [CLAUDE.md](CLAUDE.md).

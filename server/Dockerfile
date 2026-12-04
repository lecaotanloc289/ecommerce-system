# syntax=docker/dockerfile:1.7
# Build context = repo root: `docker build -f server/Dockerfile .` (the root `.dockerignore` applies).

# ---------- base ----------
# Pinned by digest (multi-arch index of node:24-slim): a rebuild never pulls a different image.
# Dependabot (docker, `/server`) proposes digest bumps.
FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base
# Prisma's query engine needs OpenSSL.
RUN apt-get update -y \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /repo

# ---------- build ----------
# The API and the workspace packages it depends on; root devDeps (tsup, turbo) come with the root
# project.
FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json turbo.json tsconfig.base.json ./
COPY packages packages/
COPY server server/
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@server/api..." --filter "ecommerce-system"
RUN pnpm --filter @repo/db generate \
    && pnpm --filter "@server/api..." run build

# ---------- prod ----------
# Same tree, reinstalled with production dependencies only (no jest, testcontainers, ts-node,
# nest CLI, typescript, …): pnpm cannot prune a workspace in place, so node_modules is recreated.
# The Prisma client is generated again into the new node_modules. pnpm runs the root `prepare`
# script (`husky`, a root devDependency) on every install, so a --prod install fails with
# `husky: not found` unless that script is dropped from the image's root package.json first.
FROM build AS prod
RUN rm -rf node_modules packages/*/node_modules server/node_modules \
    && npm pkg delete scripts.prepare
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod --prefer-offline --filter "@server/api..." \
    && pnpm --filter @repo/db generate

# ---------- runtime ----------
# Keeps the pnpm layout (workspace symlinks into packages/*/dist and the generated Prisma client).
# Files stay root-owned and read-only for the app user: a compromised process cannot rewrite them.
FROM base AS runtime
ENV NODE_ENV=production
ENV PORT=3001
COPY --from=prod /repo /repo
WORKDIR /repo/server
USER node
EXPOSE 3001
CMD ["node", "dist/main.js"]

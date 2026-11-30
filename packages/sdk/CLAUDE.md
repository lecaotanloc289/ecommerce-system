# @repo/sdk

Typed API client for web + admin, generated from the server's OpenAPI spec. Runs in browser and Node
(Next RSC). Depends on `@repo/core` (re-exported for response parsing); never on apps or server.

## Layout

| Path                  | What                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------- |
| `openapi.json`        | Committed spec, exported from the server (sorted keys, deterministic). **Generated.**     |
| `src/schema.d.ts`     | `paths` / `components` types from `openapi-typescript`. **Generated — never hand-edit.**  |
| `src/client.ts`       | `createApiClient` (openapi-fetch + auth, idempotency, single-flight refresh)              |
| `src/index.ts`        | Public API: client, generated types, and `export * from '@repo/core'` (Zod schemas/types) |
| `src/proxy.ts`        | `@repo/sdk/proxy`: `proxyApiRequest`, the same-origin `/v1` proxy for the edge runtimes   |
| `test/client.test.ts` | Vitest: headers, idempotency key, refresh retry, single-flight, failure paths             |
| `test/proxy.test.ts`  | Vitest: path allow-list, header rewriting, cookies / redirects, streaming, real HTTP      |

## Regenerating

```bash
pnpm sdk:generate    # server openapi:export -> openapi.json -> openapi-typescript -> schema.d.ts -> build
```

Run it after any change to a controller, DTO or `@repo/core` schema used by a route, and commit the
diff. CI re-runs it and fails if `openapi.json` / `schema.d.ts` differ from the commit (drift check).
`openapi:export` needs no Postgres/Redis: it builds the real `AppModule` with stubbed `PrismaService` and
`REDIS` and a fixed dummy env (`server/scripts/export-openapi.ts`).

## Declaring a route so it appears in the SDK

1. Request/response shapes are Zod schemas (in `@repo/core/schemas/*`; auth ones still in `server/src/auth/auth.schemas.ts`).
2. In the server module, wrap each schema in a DTO class: `class FooDto extends createZodDto(FooSchema) {}`.
3. Request: type `@Body()` / `@Query()` / `@Param()` parameters with the DTO class (runtime validation + spec).
4. Response: `@ZodResponse({ status: 200, description: '...', type: FooDto })` (array: `type: [FooDto]`). It
   documents the response, sets the status, and serialises through the schema (global
   `ZodSerializerInterceptor`); the handler return type must match. For empty replies use
   `@ApiNoContentResponse()` + `@HttpCode(204)`.
5. Add `@ApiTags('<module>')`, `@ApiOperation({ summary })`, and `@ApiBearerAuth(BEARER_AUTH)` /
   `@ApiCookieAuth(REFRESH_COOKIE_AUTH)` (from `server/src/openapi/openapi.ts`) on protected routes.
6. Run `pnpm sdk:generate`, commit `openapi.json` + `src/schema.d.ts`.

A route with no response decorator still appears but with an untyped response — always add one.

## Usage

```ts
import { createApiClient } from '@repo/sdk';

let accessToken: string | null = null; // in memory only — never localStorage/sessionStorage
const api = createApiClient({
  baseUrl: 'http://localhost:3001', // origin only; generated paths already start with /v1
  getAccessToken: () => accessToken,
  onAccessToken: (token) => (accessToken = token),
  onUnauthorized: () => window.location.assign('/login'),
});

const { data, error } = await api.GET('/v1/auth/me');
await api.POST('/v1/auth/logout'); // gets an auto Idempotency-Key
```

## Behaviour

- `Authorization: Bearer <token>` from `getAccessToken` (a caller-supplied header wins); `credentials: 'include'`.
- POST/PUT/PATCH get a ULID `Idempotency-Key` unless the caller passes one (Golden Rule #3). To make a user
  action safely retryable, generate the key once per action and pass it via `headers`.
- On 401: one `POST /v1/auth/refresh` shared by all concurrent callers (the server rotates the cookie, so
  parallel refreshes would log the user out), then the original request is retried once with the new token
  and the same `Idempotency-Key`. A 4xx from refresh calls `onUnauthorized` and the original 401 is returned.
  Network failures during refresh do not call `onUnauthorized`.
- The client never reads or writes cookies or storage; the refresh cookie is HttpOnly. Server-side (RSC),
  pass a custom `fetch` that forwards the incoming `cookie` header if you need to refresh there.

## Same-origin `/v1` proxy (`@repo/sdk/proxy`)

A second entry point (own bundle: no `@repo/core`, no API client) used by the storefront route handler
`apps/client/src/app/v1/[...path]/route.ts` and the admin Pages Function `apps/admin/functions/v1/[[path]].ts`.
Web-standard `Request` / `Response` / `fetch` only, so it runs on workerd and Node.

```ts
import { proxyApiRequest } from '@repo/sdk/proxy';

return proxyApiRequest(request, {
  apiOrigin: env.API_ORIGIN, // server-side config, never taken from the request
  clientIp: request.headers.get('cf-connecting-ip'), // only a value the platform sets itself
  proxySecret: env.API_PROXY_SECRET,
});
```

- **Not an open proxy:** only `/v1` and `/v1/*` are forwarded, always to `apiOrigin` (path + query copied
  verbatim). Anything else → 404; a missing / non-http(s) `apiOrigin`, or one equal to the request's own
  origin (a loop) → 500; API unreachable → 502. These use the API error shape `{ errorCode, params }`.
- **Request:** method and body (streamed, `duplex: 'half'`) pass through. Dropped: hop-by-hop headers,
  `host`, `accept-encoding`, `expect`, and every client-supplied forwarding header (`forwarded`,
  `x-forwarded-*`, `x-real-ip`, `true-client-ip`, `fly-client-ip`, `cf-*`, `x-api-proxy-secret`). The
  proxy then writes `X-Forwarded-Host` / `-Proto` from the request URL and — only when `clientIp` is a
  single IP address — a one-entry `X-Forwarded-For` plus `x-api-proxy-secret`, which makes the API count
  the proxy as a trusted hop (`server/CLAUDE.md` "Client IP").
- **Response:** status, body (streamed — SSE works) and headers pass through; redirects are not followed
  (`redirect: 'manual'`), `Location` is untouched and every `Set-Cookie` stays its own header line.
  `content-encoding` / `content-length` are removed when `fetch` already decoded the body.

## Rules

- `src/schema.d.ts` and `openapi.json` are excluded from Prettier (generated); never edit them by hand.
- tsconfig adds the `DOM` + `DOM.Iterable` libs (global `fetch`/`Request`/`Response`/`Headers` types) — the package is isomorphic.
- One tsup entry per `exports` subpath (`.`, `./proxy`); `src/proxy.ts` must not import `@repo/core` or `client.ts`.
- `API_PROXY_SECRET_HEADER` in `src/proxy.ts` and `server/src/common/api-proxy.ts` is the same literal — change both together.
- The proxy also drops the trusted-SSR headers `x-ssr-client-key` / `x-ssr-client-ip` (decision H4): only the storefront's server runtime may send them, never a browser. Same literals as `SSR_CLIENT_KEY_HEADER` / `SSR_CLIENT_IP_HEADER` in `server/src/common/rate-limit.ts` and `apps/client/src/lib/api/ssr-client.ts` — change all three together.
- `pnpm --filter @repo/sdk lint` — ESLint (shared type-checked `@repo/config/eslint`), 0 warnings; the generated `src/schema.d.ts` is ESLint-ignored. `tsconfig.json` extends `../config/...` by relative path, as in every linted package (typescript-eslint does not realpath the `@repo/config` symlink).

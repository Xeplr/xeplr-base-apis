# @xeplr/base-apis — map

Service bootstrap for every xeplr backend: `createApp()` (Express with the auth gate ON by default),
plain `createHttpServer`, `requireApi()` per-route permission, `genericRoute`/`genericController` CRUD over
Objection models, uploads, `sendTenantFile`, SSE, cluster, `checkEnv`. Used by auth, email, jobs, imports,
workflow-api, monitor, CLI app template, BI backend, suite workflow. It does NOT verify tokens itself —
it asks `@xeplr/auth`'s `/verify` over HTTP (auth requires this package, so no require back).

## Where things are
- `index.js` — exports + `gateRequiredEnv` (`AUTH_URL`)
- Setup mode (`options.setup`): `express.js → createApp()` checks first; core missing or `setup.invalid` non-empty → `@xeplr/setup` `serve()` on the same port, returns `{ app: null, setupMode: true, ready }`; else `GET /setup/status` mounted BEFORE the auth gate
- `express.js` → `createApp(port, appName, options)` — middleware order: checkEnv → `@xeplr/logs` requestLogger → views → cors → json/urlencoded (+ `rawBodyPaths` → `req.rawBody`) → cookies → static → AUTH GATE → `options.middleware` → upload → SSE → `options.routes` (all through one `mounted` router, so `mount()` after return still precedes the 404; `{ router, catalog }` entries queue their catalog, sent after `createServer`) → 404 → error handler → `lib/server.js createServer()`
- `lib/catalog.js` — `checkShape()`, `withPrefix()` (pure), `registrar({ url, token, appName })` → `send()` (POST auth `/auth/api/catalog/register`, retries 1 s doubling to 60 s, 400 = refused, no retry), `tokenMaker()` (`auth.catalogToken` or lazy `@xeplr/auth` `createCatalogToken`)
- `lib/remoteAuth.js` → `remoteAuth(config)` — asks `<url>/auth/api/verify` with `x-verify-method/path/tenant`; sets `req.user`, `req.access`; per-process cache (`cacheSeconds`, default 5) + in-flight de-dupe; `REFUSALS` codes; `tenantOf(req)` builds the company/workspace from `@xeplr/db` `getMtConfig()`
- `lib/requireApi.js` → `requireApi(name)` — 403 unless `req.access.apis` contains the `apis` row name
- `lib/genericRoute.js` → `genericRoute(hierarchy, { auth })` — `GET /`, `GET /:id`, `POST /save`, `POST /delete`; `resolveAuth()`, `buildGraph()`
- `lib/genericController.js` — `save()` (ui-table changeset, one transaction, `afterCommit` callbacks via query context), `deleteByIds()`, `getById()`, `list()` (page/limit, stoppable; `Model` may be an object with only `query()` — `knexOf()` asks the builder's model class), `stoppable()` (one held connection: res close → `cancelQuery`, PG `statement_timeout` + knex `.timeout(cancel)`, reset on release — after waiting for a sent cancel, so a late one never hits the next request; a query built after the close throws `REQUEST_STOPPED` and is never sent; a close before it started, while it waited for a connection, counts too), `LIST_TIMEOUT_MS`, `sendError()`
- `lib/uploadRoute.js` → `uploadRoute()`, `tenantUploads()` (requester's `uploads/` under `XEPLR_DATA_DIR`); `lib/sendTenantFile.js` → `sendTenantFile(res, name, opts)` via `@xeplr/db` `dataDir.resolve`
- `lib/sse.js` — `handler` (legacy, unauthenticated), `createHandler({ validateTicket, authorizeTopics })`, `defaultAuthorizeTopics()` (`user:me:*` rewrite), `publish()` (cluster fan-out), `publishLocal()`
- `lib/cluster.js` — `runCluster()`, `broadcast()`, `isPrimary()`, `isWorker()`
- `lib/checkEnv.js` + `bin/check-env.js` (`xeplr-check-env --file ./env.required.js`); `withSetup()` — with `options.setup` (a `@xeplr/setup` schema) never exits: `{ setupMode, missing, features }`
- `http.js` → `init(port, name, handler)`; `lib/server.js` → `createServer()`, `normalizePort()`
- `lib/requestLogger.js` — old file logger; not exported or used (createApp uses `@xeplr/logs`)
- `examples/department-api.js`; `test.js` (root) — stale script, not run by `npm test`

## Flow
Request → `createApp` middleware chain → `remoteAuthMiddleware` (public path? cache? → `ask()` auth `/verify`) → `apply()` (401 / 403 refused / 503 unavailable / next with `req.user`, `req.access`, `X-New-Token`) → app middleware (e.g. `mtMiddleware`) → route → `requireApi(name)` → handler.

## To change X, edit Y
- How a router's catalog reaches auth (prefix, retries, token) → `lib/catalog.js`; when it is sent → `express.js` routes block + end of `createApp`
- Middleware order or a new `createApp` option → `express.js → createApp()` (and README → createApp)
- What the gate sends/accepts from auth → `lib/remoteAuth.js → ask()` / `apply()`; must match `@xeplr/auth` `/verify`
- Tenant header levels sent for membership → `tenantOf()`
- CRUD behaviour / response shape → `lib/genericController.js` (`respond`, `sendError`)
- Upload limits/defaults → `express.js` upload block, `lib/uploadRoute.js`
- SSE topic policy → `lib/sse.js → defaultAuthorizeTopics()`

## Rules and traps
- `@xeplr/setup` is an optional peer, required lazily only when `setup` is passed; apps without it keep `process.exit(1)` on a missing setting.
- Auth is on unless `auth: false`; without `AUTH_URL` (or `auth.url` / `auth.middleware`) `createApp` THROWS. Never default the URL.
- The gate fails CLOSED: auth unreachable or an old auth (no `state`, tenant not `checked`) → 503, never pass-through.
- A revoked token works up to `cacheSeconds` in this process; responses carrying `X-New-Token` are never cached.
- `requireApi` with no `req.access` → 403 `NO_ACCESS_INFO` (route mounted outside the gate). Every `requireApi('X')` needs an `apis` row 'X' + role mappings in the app's `migrations-auth/` (workspace rule).
- Never `express.static` over tenant data — serve with `sendTenantFile`. Default uploads go to the requester's own folder.
- `sse.handler` is unauthenticated; production uses `createHandler`. Timers here are `.unref()`ed.
- `genericController.list()` is stoppable (workspace "No query runs that nobody needs"): it holds ONE connection per request so a close cancels that backend; `getById()`/`save()` are not yet. A connection whose `RESET statement_timeout` fails is marked `__knex__disposed`, never reused.
- `save()` drops `SERVER_FIELDS` (mtId1-4, applicationId, record* audit) from every entry: tenant and maker never come from a body. A hook error with `status 403` + `code` answers 403 (`sendError`).
- `lib/catalog.js` must never `require('@xeplr/auth')` at the top (cycle: auth requires base-apis); `tokenMaker()` loads it only when a catalog is mounted.
- Packages pinned to base-apis `^2` (auth, email, imports, jobs at the time) carry their own nested copy, so a fix here reaches their routes only once they move to `^3`.
- Objection errors are matched by `err.name` (two copies of objection can coexist in a monorepo).

## Test
- `npm test` (`node --test test/*.test.js`) — no DB/Redis; a stand-in auth server is started in-process. `tenant-gate.test.js` sets a temp `XEPLR_DATA_DIR` and needs devDeps `@xeplr/db` + `multer`. `list-stoppable.test.js` and `stoppable-reuse.test.js` need Postgres from `PG_HOST`… (what the gate sets) or `BASE_APIS_TEST_PG` (JSON), via `test/pgSettings.js`; create/drop a scratch DB, check `pg_stat_activity`; skipped without it. `save-server-fields.test.js` (same PG var): body tenant/maker dropped on insert and patch. `catalog-register.test.js` (same PG var + Redis): real `@xeplr/auth` devDep in-process on a scratch DB. Files: `auth-gate`, `setup-mode` (needs devDep `@xeplr/setup`), `tenant-gate`, `require-api`, `raw-body`, `generic-errors`, `sse`, `sse-ticket`.

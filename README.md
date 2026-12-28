# @xeplr/base-apis

**The service layer for a xeplr app.** `createApp` builds an Express service that is **authenticated by default**, `genericRoute` gives a model hierarchy a full CRUD API, and the rest — env checks, uploads, server-sent events, clustering — is what every service otherwise hand-rolls.

```js
var { createApp, genericRoute } = require('@xeplr/base-apis')

createApp(process.env.PORT, 'myapp', {
  requiredEnv: require('./env.required'),
  routes: { '/api/departments': genericRoute({ key: 'department', model: Department }) }
})
```

## How the pieces fit

| what | where |
|---|---|
| An Express service: logging, CORS, body parsing, auth gate, routes, 404, errors | `createApp(port, appName, options)` |
| Who the caller is | the **auth gate** — asks `@xeplr/auth` at `AUTH_URL`; sets `req.user` and `req.access` |
| List / get / save / delete for a model and its children | `genericRoute(hierarchy)` |
| Refusing to start without the settings a service needs | `checkEnv` / `requiredEnv` / `xeplr-check-env` |
| Server → browser push | `sse` |
| Several processes | `runCluster`, `broadcast` |
| A server without Express | `createHttpServer.init(port, name, handler)` |

Models, tenancy and connections come from [`@xeplr/db`](https://www.npmjs.com/package/@xeplr/db).

## Install

```sh
npm i @xeplr/base-apis express
```

Peers: `express` (4 or 5), `multer` (optional — only for uploads). Depends on `@xeplr/logs` and `@xeplr/utils`.

## Quick start

```js
// env.required.js
module.exports = ['XEPLR_DB_CONNECTION', 'ENCRYPTION_KEY', 'DB_API'].concat(require('@xeplr/base-apis').gateRequiredEnv)
```

```js
var { createApp, genericRoute } = require('@xeplr/base-apis')
var { getConnection, registerMTs, mtMiddleware, BaseModel } = require('@xeplr/db')

registerMTs({ l1: { name: 'companyId', header: 'x-company-id' } })
await getConnection(process.env.DB_API, process.env.XEPLR_DB_CONNECTION)

class Department extends BaseModel { static get tableName() { return 'departments' } }

createApp(3000, 'myapp', {
  requiredEnv: require('./env.required'),
  auth: { publicPaths: ['/public/'] },        // omitted = every route gated
  middleware: [mtMiddleware()],               // runs after the gate, so req.user is set
  routes: { '/api/departments': genericRoute({ key: 'department', model: Department }) }
})
```

## Exports

| export | |
|---|---|
| `createApp(port, appName, options)` | Express service → `{ app, server }` |
| `genericRoute(hierarchy, { auth })` | CRUD router |
| `genericController` | `{ list, getById, save, deleteByIds }` — the handlers behind `genericRoute` |
| `remoteAuth(config)` | the default gate, as middleware |
| `gateRequiredEnv` | `['AUTH_URL']` |
| `checkEnv(names, options)` | missing-variable check |
| `requireApi(name)` | a route's own permission, after the gate: `req.access.apis` must name the route's `apis` row, or 403 `{ error: 'Access denied: <name>' }`. No access information on the request (mounted outside the gate) is refused too |
| `uploadRoute(options)` | a standalone "receive a file, return its path" router — into the requester's own `uploads/` unless told otherwise |
| `sendTenantFile(res, name, { download? })` | serve a stored file back, only from the requesting tenant's own folder (404 another company's name, 400 a path out, 400 no tenant) |
| `sse` | `{ handler, createHandler, publish, defaultAuthorizeTopics }` |
| `runCluster(options)`, `broadcast(msg)`, `isPrimary()`, `isWorker()` | Node cluster helpers |
| `createHttpServer` | `{ init(port, appName, handler) }` — a plain `http.Server` |

## createApp

`createApp(port, appName, options)` listens on `port` (a number or a named pipe) and returns `{ app, server, mount, catalogsRegistered }`. `EADDRINUSE` / `EACCES` print a message and exit.

| option | |
|---|---|
| `requiredEnv` | variable names; any missing → message and `process.exit(1)` before anything starts (unless `setup` is given) |
| `setup` | `{ schema, envFile, codeFile?, alsoWrite?, invalid?, env?, title?, onDone? }` (`env`: the settings as found at boot, for `/setup/status`) — opt into **setup mode** (`@xeplr/setup`, see below): a missing setting never stops the process |
| `auth` | the gate — see below. **On when omitted** |
| `middleware` | array, mounted after the gate |
| `rawBodyPaths` | path prefixes whose body is also kept byte for byte as `req.rawBody` (a `Buffer`) — see below |
| `routes` | `{ '/path': router }`, or `{ '/path': { router, catalog } }` to register what it serves with auth — see [Every route is registered](#every-route-is-registered) |
| `log` | `@xeplr/logs` settings (`logDir` `'./logs'`, `fatalThreshold`, `emailThreshold`, `emailTo`, `emailService`), or `false` |
| `corsOptions` | passed to `cors` (default: allow all) |
| `staticDir` | `express.static` directory |
| `views` | `{ engine: 'pug', dir }` — also switches 404 and errors to rendered pages |
| `upload` | file upload — see below |
| `sse` | `true` for `GET /events`, or `{ path }` |
| `errorHandler` | replaces the default `{ error: message }` JSON handler |

### Order of the middleware

1. request logger (`@xeplr/logs` — sets `req.log`), unless `log: false`
2. view engine, `cors`, `express.json`, `express.urlencoded` (and the raw body, for `rawBodyPaths`), `cookie-parser`
3. `staticDir`
4. uploaded files served at `upload.serveRoute` — **before the gate, so public**
5. **the auth gate**
6. `options.middleware`
7. `POST upload.route`
8. SSE endpoint
9. `options.routes`
10. 404, then the error handler

### Webhooks: the raw body

A payment provider (Stripe, Razorpay…) signs **the bytes it sent**, and `req.body` is those bytes parsed. `JSON.stringify(req.body)` is not them — spacing, key order and `1.50` vs `1.5` all change — so a signature checked against it fails, or worse, gets "fixed" by skipping the check. Name the webhook paths and they also get the bytes:

```js
createApp(3000, 'myapp', {
  auth: { publicPaths: ['/billing/webhook/'] },   // a provider cannot sign in
  rawBodyPaths: ['/billing/webhook/'],           // so it must be checked by signature, over these
  routes
})
// in the route: hmac(secret).update(req.rawBody) === req.headers['x-signature']
```

- JSON and form bodies are still parsed into `req.body`; any other type (`text/plain`, `application/octet-stream`) is read only into `req.rawBody`.
- Only the paths named: every other request keeps just its parsed body, not a second copy.
- A prefix, matched like `publicPaths`.

### The auth gate

| `auth` | result |
|---|---|
| omitted | gated through `remoteAuth` with `AUTH_URL`. **No `AUTH_URL` → `createApp` throws** |
| `{ url, publicPaths, cacheSeconds, endpoint, timeoutMs }` | gated, configured here |
| `{ middleware: fn }` | your gate instead — how `@xeplr/auth`'s own server gates itself (it cannot ask itself over HTTP) |
| `false` | public, on purpose and visible in the diff |

Why on by default: a service that forgot to configure auth used to boot clean, pass every health check, and serve every route to anybody — nothing distinguished it from a working one.

`remoteAuth` sends the caller's `Authorization: Bearer …` **and the request it is serving** (`x-verify-method`, `x-verify-path`) to `url + endpoint` (`/auth/api/verify`). Auth answers who the caller is and whether they may call that API, so **every request is checked for access, not only for a signed-in token**; the answer's `user` and `access` go on `req.user` / `req.access`. See `@xeplr/auth`'s "Every request is checked".

**And whether the caller belongs to the company and workspace the request names.** When the app registered tenancy (`@xeplr/db`'s `registerMTs`) and the request carries those headers, the gate sends them as `x-verify-tenant` (`{"l1":"<company>","l2":"<workspace>"}`), and auth refuses a caller without a membership for each (`403 NOT_A_MEMBER`, Super Admin excepted) — before the app sees the request. So `mtMiddleware`'s tenant, which every query and every file path (`@xeplr/db`'s `dataDir`) reads, can be trusted on every request of every app, and no route has to add `mtMembershipMiddleware` itself. An auth that does not answer `tenant: 'checked'` (older than `@xeplr/auth` 1.4) is refused (503), never taken as a member.

| situation | response |
|---|---|
| path starts with a `publicPaths` entry | skipped |
| no `Bearer` token | 401 `No token provided` |
| auth answers `403` with `code` `DISABLED`, `HIDDEN`, `UNLICENSED`, `NOT_A_MEMBER`, `NOT_IN_CATALOG` or `NOT_MAPPED` | 403 with that `code`: signed in, but not allowed this API (`UNLICENSED`: its module is not in the caller's licence; `NOT_A_MEMBER`: not in the company or workspace the request names; `NOT_IN_CATALOG` / `NOT_MAPPED`: auth runs `AUTH_ROUTES=closed` and the route has no row, or no role) |
| the request names a company, and auth answers without `tenant: 'checked'` | **503**: an auth that ignored the question is not an answer |
| auth answers 401 / other 403 | same status, `Invalid or expired token` |
| auth answers 200 **without** `state: 'enabled'` (an older auth, or an `endpoint` such as `/me` that only says who the caller is) | **503**: "did not say no" is not "said yes" |
| auth unreachable, times out (`timeoutMs`, 5000), answers anything else, or answers non-JSON | **503 `Authentication service unavailable` — never let through** |

- **Validated over HTTP, not in-process** — so a service needs no `@xeplr/auth` dependency (it would be a cycle), no JWT secret and no Redis. The cost is a hop per request.
- **A burst makes one call.** Requests with the same token, method and path that arrive while a check is on its way share its answer: ten at once, one call to auth. This holds with `cacheSeconds: 0` too.
- **`cacheSeconds` (default 5)** caches each answer (allowed or refused) per token, method, path **and company named**, per process — another company with the same token is asked about afresh; a revoked token or a changed mapping takes that long to reach here. `0` checks every request.
- **`X-New-Token` is forwarded** (with `Access-Control-Expose-Headers`) when the auth service slides a token, to every request in the burst that shared the check, so none is rejected because the token changed. That answer is **not cached** — otherwise the next requests would be answered from memory without telling the client to switch, and it would be logged out when the window closed.

### Every route is registered

A router can carry its **catalog**: the groups it uses and every route with its group. A package (jobs, workflow, factory…) exports one beside its router; an app writes one for its own routers.

```js
var made = createApp(port, 'my-app', {
  routes: { '/jobs': { router: jobs.router(cfg), catalog: jobs.catalog } }
});
made.mount('/reports', reportsRouter, reportsCatalog);   // a router added later: same thing
```

```js
// a catalog: paths are inside the router; the app's prefix goes in front
{ source: '@xeplr/jobs',
  groups: ['jobs:view', 'jobs:run'],
  routes: [{ method: 'GET', path: '/runs/:id', group: 'jobs:view' },
           { method: 'POST', path: '/trigger', group: 'jobs:run' },
           { method: 'GET', path: '/health', public: true }],
  menus:  [{ name: 'Jobs', group: 'jobs:view' }] }
```

- **Once the server is up, each catalog is sent to auth** (`POST /auth/api/catalog/register`, @xeplr/auth 1.9) with the prefix put in front of every path: `GET /jobs/runs/:id`. Auth adds the rows it lacks, **mapped to Super Admin only**, and never changes one it has. The app grants each group to its own roles in its `migrations-auth/` (by group name, which has no prefix) or on the Access Matrix.
- **Nobody writes path rows by hand**, and a package needs no migration for them: the same package under `/jobs` in one app and `/ops/jobs` in another gets the right rows in each.
- **Auth not up yet** (it often starts beside the app): tried again, waiting 1 s, then twice as long each time up to a minute, until it is taken. **A catalog auth refuses as wrong** (a route naming a group it did not declare, say) is logged as an error and not retried. `catalogsRegistered` settles when every catalog given to `createApp` was taken or refused.
- **The token:** a catalog token from `@xeplr/auth`'s `createCatalogToken`, loaded when needed (auth requires this package, so never at the top). The app must share auth's Redis and `REDIS_PREFIX`, as it already does for sessions. Or pass `auth.catalogToken: async (appName) => token`. With neither, `createApp` refuses to start.
- **A router with no catalog** is served as before, with a warning that its routes are not registered. Auth answers those as open, unless it runs with `AUTH_ROUTES=closed` (@xeplr/auth 1.15): then they are refused, `403 NOT_IN_CATALOG` — and a route with a row but no role, `403 NOT_MAPPED`. Both reach the caller as refusals, like `HIDDEN`.
- `mount()` serves a router added after `createApp` returns before the 404 handler.

### Uploads

```js
createApp(port, 'myapp', { upload: { allowedTypes: ['image/*'], maxSize: 2e6 } })
```

| option | default |
|---|---|
| `route` | `/internal/upload` — `POST`, multipart, behind the gate |
| `fieldName` | `file` |
| `maxFiles` | `10` |
| `destination` | **the requester's own `uploads/`** under `XEPLR_DATA_DIR` (`@xeplr/db`'s `dataDir`), asked per upload — never one folder for every company. A request with no tenant is refused. A folder named here is the app's own, and the app serves it |
| `allowedTypes` | `['*']` |
| `maxSize` | `5242880` (5 MB) |
| `serveRoute` | `/uploads` — `GET /uploads/:name`, **behind the gate**, from the requester's own `uploads/` (`sendTenantFile`). It used to be `express.static` over the whole folder before the gate: every company's files to anyone with a name. Only with the default `destination` |
| `auth` | a function passed to `@xeplr/utils`' `FileUploader` |

Returns `{ filename, originalName, size, mimetype }`, or an array of them for several files; 400 when none arrived. Files are stored under a generated id plus the original extension.

`uploadRoute({ destination, maxSize, allowedTypes, fieldName, auth })` is the same as a router of its own: `POST /` (single file) → `{ filePath, fileName, originalName, size, mimetype }`. With no `destination`, into the requester's own `uploads/`.

**Serving a stored file back:** `sendTenantFile(res, 'uploads/' + name)` — the one way. It reads only the requesting tenant's own folder: another company's name is 404, a path out (`../`, a link, a full path elsewhere) is 400, a request with no tenant is 400. Never `express.static` over a shared folder.

**From 2.x (3.0.0):** an upload with no folder named goes into the requester's own folder (it was `UPLOAD_DIR` / `./uploads`, shared), and `createApp`'s uploads are no longer served before the gate. Set `XEPLR_DATA_DIR` (`@xeplr/db`'s `dataRequiredEnv`) and register the application (`registerApplication`).

## genericRoute

```js
genericRoute({
  key: 'department',
  model: Department,
  children: [
    { key: 'employees', model: Employee, foreignKey: 'departmentId',
      children: [{ key: 'monthlySalaries', model: MonthlySalary, foreignKey: 'employeeId' }] }
  ]
}, { auth: { list: gate, getById: gate, save: [gate, adminOnly], delete: [gate, adminOnly] } })
```

`children[].key` is the Objection relation name; it becomes the eager graph (`employees.monthlySalaries`). `auth` is a middleware, an array, or per operation; omitted means no extra middleware (the `createApp` gate still applies).

| route | does |
|---|---|
| `GET /` | list with children; `?page=1&limit=50` → `pagination: { page, limit, total, totalPages }`; `?limit=0` returns everything |
| `GET /:id` | one record with children; 404 if none |
| `POST /save` | a changeset array, **in one transaction** → `updatedIds` |
| `POST /delete` | `{ ids }` → `isActive = false` |

Queries go through `Model.query()`, so a `BaseModel` gets its active, tenant and application filters.

### A list stops when nobody waits for it

`GET /` (`genericController.list(req, res, Model, graph, { timeoutMs })`) holds one pooled connection for the request and runs its count, page and `withGraphFetched` child queries on it, so there is exactly one backend to stop:

| what happens | what stops the query |
|---|---|
| the person leaves (the response closes before it was sent) | `cancelQuery` **in the database** — Postgres `pg_cancel_backend` — and nothing is answered |
| it runs past the limit (default `LIST_TIMEOUT_MS`, 30 s) | Postgres `statement_timeout`, set on that connection and reset before it returns to the pool; plus knex `.timeout(ms, { cancel: true })` for other dialects → 500 |

A cancel can land after the query it was for has ended. So `release()` waits until it has been delivered before the reset runs, and a late cancel never reaches the next request's query on that connection. A query **built after** the person left (the handler was still on an earlier step, so the cancel found nothing running) is refused with `code: 'REQUEST_STOPPED'` and never sent, and so is one whose person left while `stoppable()` was still waiting for a connection. A connection whose limit cannot be reset, including one a late cancel hit, is discarded, not reused. The same helper is exported as `genericController.stoppable(req, res, knex, timeoutMs)` → `{ onBuild, stopped(), release() }` for a hand-written route: put `onBuild` in each query's `.context({ onBuild })` and `await release()` in a `finally`.

### The changeset

```json
[
  { "id": "a1b2", "name": "Engineering", "employees": [
      { "name": "New Hire" },
      { "id": "d4e5", "role": "Senior" },
      { "id": "x1y2", "deleted": true } ] },
  { "name": "New Department" }
]
```

| entry | action |
|---|---|
| no `id` | insert with a generated id |
| `id` that exists | patch the fields given |
| `id` that does not exist | insert with that id |
| `deleted: true` | `isActive = false` |
| a key matching a child `key` | processed recursively; the child's `foreignKey` is set to the parent id |

**A body never says who owns a row.** `mtId1`–`mtId4`, `applicationId`, `recordCreatedBy`, `recordModifiedBy`, `recordCreatedDate` and `recordModifiedDate` are dropped from every entry before insert or patch (`genericController.SERVER_FIELDS`). The company and workspace come from the request (its headers, checked by the auth gate), through `@xeplr/db`'s BaseModel, which also refuses a row that still names another tenant. Without this, a body with `mtId1: '*'` made a row every company's, a known company id planted it there, a patch moved a row away, and a job's `recordCreatedBy` made it run as somebody else.

Every query carries `.context({ user: req.user, afterCommit: [] })`. A model hook that must write to **another connection** pushes a function onto `afterCommit` instead of writing inline: the callbacks run only after the transaction commits, so a later failure in the same changeset cannot leave an orphan behind. A failing callback is logged, not returned.

### Responses and errors

Responses use `@xeplr/utils`' shape: `{ code, message, error, dataArray, updatedIds, sessionId }` (+ `pagination`). Database errors are mapped by `err.name` (so two copies of objection still match):

| error | status |
|---|---|
| `ValidationError` | 422. jsonSchema's answers `Validation failed` with `fields`; one a model hook throws with its own `type` (e.g. a licence limit) answers its own `message` |
| `UniqueViolationError`, `ForeignKeyViolationError` | 409 |
| `NotNullViolationError` (`<column> is required`), `CheckViolationError`, `DataError` | 400 |
| `NotFoundError` | 404 |
| an error with `status: 403` and a `code` (a model hook's refusal, e.g. `@xeplr/db`'s `TENANT_MISMATCH`) | 403 with its message |
| anything else | 500 |

## checkEnv

```js
checkEnv(['XEPLR_DB_CONNECTION', 'AUTH_URL'], { appName: 'myapp' })
```

Options: `appName`, `exit` (default `true` — `process.exit(1)` on failure), `throw` (throw instead), `silent` (no success line), `setup` (a `@xeplr/setup` schema — never exits; see "Setup mode" below). Returns `{ ok, missing }` (with `setup`: also `setupMode`, `features`).

```sh
npx xeplr-check-env                          # checks ./env.required.js
npx xeplr-check-env --file ./env.list.js --name myapp
```

The same check at build time. It reads `process.env` only; load the `.env` first (e.g. `dotenv-cli`).

### Setup mode: a deploy never fails because of settings

With `setup: schema` (a [`@xeplr/setup`](https://www.npmjs.com/package/@xeplr/setup) schema — install it beside this package) `checkEnv` never exits:

- **core settings missing** → `{ ok: false, setupMode: true, missing, features }`. `createApp` then builds **no app**: it serves the setup page on the same port (`/setup`, behind a one-time code in a 0600 file beside the env file; everything else 503 `SETUP_REQUIRED`) and returns `{ app: null, server: null, setupMode: true, ready }`, `ready` resolving to `{ server, codeFile, close }`. Once the page is saved the process exits 75 and its service manager starts it again as the app.
- **only a feature's settings missing** → the app runs; each such feature is logged off, and `GET /setup/status` (served before the auth gate, names and labels only — never values) says which features need which settings, for the UI.
- names in `requiredEnv` the schema does not describe count as core.
- a value set but wrong (a typo in a feature's switch, limits that contradict each other) turns its feature off; the log and `/setup/status` give the reason, never the value.
- `setup.invalid` — core values the app found unusable itself (`setup.verify()`, e.g. an encrypted login this key cannot read): setup mode too, and the page asks for them again.

Apps that do not pass `setup` keep the old behaviour (`process.exit(1)`).

```js
var out = createApp(process.env.PORT, 'api', { requiredEnv: required, setup: { schema: schema, envFile: file } });
if (out.setupMode) return;          // the setup page is serving; nothing else starts
```

`gateRequiredEnv` is separate from any plain `requiredEnv` on purpose: only an app using the default gate needs `AUTH_URL`; one with `auth: false` or its own `middleware` would have to invent a value.

## Server-sent events

```js
var { sse } = require('@xeplr/base-apis')

app.get('/events', sse.createHandler({ validateTicket: ticketService.consumeTicket }))
sse.publish('user:42:jobs', { jobId, status })
```

```js
new EventSource('/events?ticket=<tk>&topics=user:me:jobs').onmessage = (e) => { const { topic, data } = JSON.parse(e.data) }
```

| | |
|---|---|
| `createHandler({ validateTicket, authorizeTopics? })` | production handler. `?ticket` required (401), `?topics` required (400). `validateTicket(ticket)` → `{ userId, scopes }` or `null` (401); throwing → 500. No authorised topic → 403 |
| `defaultAuthorizeTopics(payload, requested)` | rewrites `user:me:` to `user:<userId>:`, keeps topics matching a scope glob (default scope `user:me:*`), and **always drops another user's `user:<id>:` topic**, whatever the scopes say |
| `handler` | **no ticket, no topic check** — what `createApp({ sse: true })` mounts. For development and private networks |
| `publish(topic, data)` | writes to local subscribers and relays to every cluster worker |

A comment line is sent every 25 s so proxies do not drop idle streams; subscriptions are removed when the connection closes. The per-topic check exists because checking the ticket on connect is easy, while trusting client-supplied topics is how one user ends up subscribed to another's.

## Cluster

```js
runCluster({
  workers: 4,                 // default: CPU count
  respawn: true,              // default
  start: function () { createApp(3000, 'myapp', { … }) },
  onMessage: function (msg) { if (msg.type === 'cache-clear') clearCache() }
})

broadcast({ type: 'cache-clear' })   // from a worker: relayed to every other worker
```

## Environment

| variable | |
|---|---|
| `AUTH_URL` | the auth service base URL — **required** for the default gate |
| `XEPLR_DATA_DIR` | the root of every tenant's files: an upload with no folder named goes in the requester's `uploads/` under it (`@xeplr/db` `dataRequiredEnv`) |
| `NODE_ENV` | anything but `production` puts the logger in dev mode |

## Tests

```sh
npm test
```

The auth gate against a stand-in auth service (refusal to boot, 401 / 503, public paths, caching, `X-New-Token`), SSE publish and subscribe, and ticket-authorised SSE. `tenant-gate.test.js`: the gate naming the company and workspace, refusing a non-member before the app sees the request, refusing an auth that did not check, caching per company; a real multipart upload landing in the company's own `uploads/` and served back only to it; `createApp`'s uploads no longer public; `sendTenantFile` refusing another company's name, a path out and no tenant. `raw-body.test.js`: a `rawBodyPaths` route gets the exact bytes a provider signed (JSON, form and other types), and every other path does not. `setup-mode.test.js`: `checkEnv` with a schema returning `setupMode` instead of exiting, `createApp` serving the real setup page (503 elsewhere, the code required) when core settings are missing, and `/setup/status` answering before the gate when they are not. Needs `@xeplr/setup` (a devDependency).

`list-stoppable.test.js` and `stoppable-reuse.test.js` run against a real Postgres, from `PG_HOST` / `PG_PORT` / `PG_USER` / `PG_PASSWORD` (what the commit gate sets) or `BASE_APIS_TEST_PG`, and are skipped without one:

```sh
BASE_APIS_TEST_PG='{"host":"localhost","port":5432,"user":"me","password":""}' npm test
```

`save-server-fields.test.js` uses the same Postgres: through a real Express app and `mtMiddleware`, a new row whose body names `mtId1: '*'` or another company lands in the request's company with no maker taken from the body, a patch naming another company or maker changes neither, and another company's row id cannot be patched.

`catalog-register.test.js` uses the same Postgres and Redis on localhost, with the **real** `@xeplr/auth` (a devDependency) in-process on a scratch database: a router mounted with its catalog is served and its rows land under the prefix, mapped to Super Admin (a Viewer is refused until granted); one package under two prefixes gets both; a router mounted later is served and registered; an app started before auth registers once auth comes up; a wrong catalog is refused and not retried; a router with no catalog is said to be unregistered.

`list-stoppable.test.js` creates and drops its own scratch database and proves the database stopped — the slow query is gone from `pg_stat_activity` after the client disconnects, and after its time limit — and that the connection returns to the pool with `statement_timeout` reset. `stoppable-reuse.test.js` (same Postgres): a person leaving just as their query ends does not cancel the next request's query on the same connection, and a query built after they left never reaches the database.

## License

MIT

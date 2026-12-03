// A mounted router's catalog reaches the REAL auth service: @xeplr/auth's own
// router, in-process, on a scratch Postgres database (auth's own migrations)
// and the real Redis. The app mounts a router with its catalog under /jobs;
// auth ends up with '/jobs/…' rows mapped to Super Admin, a Viewer is refused
// until granted, a router mounted after createApp is served and registered,
// an app started before auth registers once auth comes up, and a wrong
// catalog is refused without retrying.
// Needs BASE_APIS_TEST_PG (as list-stoppable.test.js) and Redis on localhost;
// skipped, saying so, without either.
process.env.REDIS_PREFIX = process.env.REDIS_PREFIX || 'xeplr-base-apis-test-catalog:';
process.env.AUTH_JWT_SECRET = process.env.AUTH_JWT_SECRET || 'test-secret-for-catalog';
var { test, before, after } = require('node:test');
var assert = require('node:assert/strict');
var fs = require('node:fs');
var path = require('node:path');
var http = require('node:http');
var express = require('express');

var catalogLib = require('../lib/catalog');

var PG = process.env.BASE_APIS_TEST_PG ? JSON.parse(process.env.BASE_APIS_TEST_PG) : null;
var DB = 'xeplr_base_apis_catalog_' + process.pid;
var skip = PG ? null : 'BASE_APIS_TEST_PG is not set';
var admin, knex, authServer, authUrl, apps = [], cache;

var JOBS = {
  source: '@xeplr/jobs',
  groups: ['jobs:view', 'jobs:run'],
  routes: [
    { method: 'GET', path: '/runs/:id', group: 'jobs:view' },
    { method: 'POST', path: '/trigger', group: 'jobs:run' },
    { method: 'GET', path: '/health', public: true }
  ],
  menus: [{ name: 'Jobs', group: 'jobs:view' }]
};

function jobsRouter() {
  var r = express.Router();
  r.get('/runs/:id', function(req, res) { res.json({ run: req.params.id }); });
  r.post('/trigger', function(req, res) { res.json({ ok: true }); });
  r.get('/health', function(req, res) { res.json({ ok: true }); });
  return r;
}

// A port nothing listens on yet: auth comes up there later.
function freePort() {
  return new Promise(function(resolve) {
    var s = http.createServer().listen(0, function() { var p = s.address().port; s.close(function() { resolve(p); }); });
  });
}

function startAuth(port) {
  var app = express();
  app.use('/auth/api', require('@xeplr/auth').router());
  return new Promise(function(resolve) { var s = app.listen(port || 0, function() { resolve(s); }); });
}

function startApp(routes, extra) {
  var { createApp } = require('../index');
  var made = createApp(0, 'catalog-test', Object.assign({
    auth: { url: authUrl, middleware: function(req, res, next) { next(); } },
    log: false, routes: routes
  }, extra || {}));
  apps.push(made.server);
  return made;
}

async function rows(like) {
  return knex('apis').where('name', 'like', like).orderBy('name').select('name', 'apiGroup', 'isPublic');
}

before(async function() {
  if (skip) return;
  // Auth's own copy of @xeplr/utils (it may differ from this package's):
  // the Redis it keeps catalog tokens and the access cache in.
  cache = require(path.join(path.dirname(require.resolve('@xeplr/auth/package.json')), 'node_modules', '@xeplr', 'utils')).cache;
  try {
    await Promise.race([cache.getClient().ping(), new Promise(function(_, no) { setTimeout(function() { no(new Error('no answer in 2 s')); }, 2000); })]);
  } catch (err) { skip = 'no Redis available (' + err.message + ')'; return; }
  var knexLib = require('knex');
  admin = knexLib({ client: 'pg', connection: Object.assign({}, PG, { database: 'postgres' }) });
  await admin.raw('DROP DATABASE IF EXISTS ??', [DB]);
  await admin.raw('CREATE DATABASE ??', [DB]);
  knex = knexLib({ client: 'pg', connection: Object.assign({}, PG, { database: DB }), pool: { min: 0, max: 6 } });
  var dir = path.join(path.dirname(require.resolve('@xeplr/auth/package.json')), 'migrations');
  for (var f of ['0001_extensions.sql', '0002_users.sql', '0003_catalog_tables.sql', '0004_role_mappings.sql',
                 '0007_license_module.sql', '0009_menu_labels.sql', '0010_system_scope.sql', '0013_mapping_state.sql',
                 '0017_catalog_register.sql']) {
    await knex.raw(fs.readFileSync(path.join(dir, f), 'utf8'));
  }
  require('@xeplr/db').BaseModel.knex(knex);
  await knex('roles').insert([{ id: 'rsa', name: 'Super Admin', isActive: true }, { id: 'rvw', name: 'Viewer', isActive: true }]);
  await knex('users').insert({ id: 'uvw', email: 'vw@x.com', isActive: true });
  await knex('userRolesMapping').insert({ id: 'm1', userId: 'uvw', roleId: 'rvw', isActive: true });
  await require('@xeplr/auth').accessService.clearAllAccess();
  authServer = await startAuth();
  authUrl = 'http://127.0.0.1:' + authServer.address().port;
});

after(async function() {
  apps.forEach(function(s) { s.close(); });
  if (authServer) authServer.close();
  if (knex) await knex.destroy();
  if (admin) { await admin.raw('DROP DATABASE IF EXISTS ??', [DB]).catch(function() {}); await admin.destroy(); }
  if (cache) { try { await require('@xeplr/auth').accessService.clearAllAccess(); cache.getClient().disconnect(); } catch (e) { /* gone */ } }
});

function needs(fn) { return async function(t) { if (skip) return t.skip(skip); return fn(t); }; }

test('the prefix goes in front of every path; the catalog is otherwise untouched', function() {
  var p = catalogLib.withPrefix('/jobs/', JOBS);
  assert.deepEqual(p.routes.map(function(r) { return r.method + ' ' + r.path; }), ['GET /jobs/runs/:id', 'POST /jobs/trigger', 'GET /jobs/health']);
  assert.equal(p.routes[2].public, true);
  assert.deepEqual(p.menus, JOBS.menus);
  assert.equal(JOBS.routes[0].path, '/runs/:id', 'the package\'s own catalog is not changed');
  assert.equal(catalogLib.joinPath('/', '/'), '/');
  assert.throws(function() { catalogLib.checkShape({ groups: [], routes: [] }, '/x'); }, /\/x has no source/);
  assert.throws(function() { catalogLib.checkShape({ source: 's', groups: [] }, '/x'); }, /no routes list/);
});

test('a catalog needs a token maker: @xeplr/auth beside the app, or auth.catalogToken', function() {
  var given = async function() { return 't'; };
  assert.equal(catalogLib.tokenMaker(given, 'a'), given);
  assert.equal(catalogLib.tokenMaker(null, 'a'), require('@xeplr/auth').createCatalogToken);
});

test('a router mounted with its catalog: served, and registered with auth under its prefix', needs(async function() {
  var made = startApp({ '/jobs': { router: jobsRouter(), catalog: JOBS } });
  var results = await made.catalogsRegistered;
  assert.equal(results[0].status, 'fulfilled');
  assert.deepEqual(results[0].value.added.routes, ['GET /jobs/runs/:id', 'POST /jobs/trigger', 'GET /jobs/health']);
  assert.deepEqual((await rows('% /jobs/%')).map(function(r) { return [r.name, r.apiGroup, r.isPublic]; }), [
    ['GET /jobs/health', '', true], ['GET /jobs/runs/:id', 'jobs:view', false], ['POST /jobs/trigger', 'jobs:run', false]
  ]);
  var res = await fetch('http://127.0.0.1:' + made.server.address().port + '/jobs/runs/7');
  assert.deepEqual(await res.json(), { run: '7' }, 'the router is served at its prefix');

  var access = require('@xeplr/auth').accessService;
  assert.equal((await access.requestApiState('uvw', 'GET', '/jobs/runs/7')).state, 'hidden', 'a Viewer is refused until granted');
}));

test('the same package under another prefix in another app gets its own rows', needs(async function() {
  var made = startApp({ '/ops/jobs': { router: jobsRouter(), catalog: JOBS } });
  await made.catalogsRegistered;
  assert.equal((await rows('% /ops/jobs/%')).length, 3);
}));

test('a router mounted after createApp is served before the 404, and registered', needs(async function() {
  var made = startApp({});
  var answer = await made.mount('/late', jobsRouter(), Object.assign({}, JOBS, { source: 'late-jobs' }));
  assert.equal(answer.added.routes.length, 3);
  var res = await fetch('http://127.0.0.1:' + made.server.address().port + '/late/health');
  assert.equal(res.status, 200);
}));

test('an app started before auth registers once auth comes up', needs(async function() {
  var port = await freePort();
  var { createApp } = require('../index');
  var lines = [];
  var made = createApp(0, 'early-app', {
    auth: { url: 'http://127.0.0.1:' + port, middleware: function(req, res, next) { next(); } },
    log: false, routes: { '/early': { router: jobsRouter(), catalog: Object.assign({}, JOBS, { source: 'early' }) } }
  });
  apps.push(made.server);
  var late = null;
  setTimeout(async function() { late = await startAuth(port); }, 1500).unref();
  var t0 = Date.now();
  var results = await made.catalogsRegistered;
  assert.equal(results[0].status, 'fulfilled');
  assert.ok(Date.now() - t0 >= 1000, 'it waited for auth');
  assert.equal((await rows('% /early/%')).length, 3);
  if (late) late.close();
}));

test('a catalog auth refuses as wrong is not retried, and says why', needs(async function() {
  var made = startApp({ '/bad': { router: jobsRouter(), catalog: { source: 'bad', groups: ['jobs:view'],
    routes: [{ method: 'GET', path: '/x', group: 'jobs:nope' }] } } });
  var results = await made.catalogsRegistered;
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[0].reason.code, 'CATALOG_INVALID');
  assert.match(results[0].reason.message, /jobs:nope/);
  assert.equal((await rows('% /bad/%')).length, 0);
}));

test('a router with no catalog is served, and said to be unregistered', needs(async function() {
  var warned = [];
  var original = console.warn;
  console.warn = function(m) { warned.push(String(m)); };
  try {
    var made = startApp({ '/plain': jobsRouter() });
    assert.equal((await fetch('http://127.0.0.1:' + made.server.address().port + '/plain/health')).status, 200);
  } finally { console.warn = original; }
  assert.ok(warned.some(function(w) { return /\/plain is mounted with no catalog/.test(w); }), warned.join('\n'));
}));

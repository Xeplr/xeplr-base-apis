// genericController.list() obeys "No query runs that nobody needs": the person
// leaving cancels the query IN Postgres, and Postgres itself has a time limit.
// Proof is pg_stat_activity, not our promise rejecting.
//
// Needs a real Postgres; skipped without it:
//   BASE_APIS_TEST_PG='{"host":"localhost","port":5432,"user":"vikasbhandari","password":""}' npm test
// Creates and drops its own scratch database.
var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var express = require('express');
var Knex = require('knex');
var { Model } = require('objection');
var { list } = require('../lib/genericController');

var PG = process.env.BASE_APIS_TEST_PG ? JSON.parse(process.env.BASE_APIS_TEST_PG) : null;
var DB = 'base_apis_list_test_' + process.pid;

var admin, knex, server, base;

class SlowThing extends Model { static get tableName() { return 'slow_things'; } }
class Thing extends Model { static get tableName() { return 'things'; } }

function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// Active statements on the scratch database that read the slow view.
async function slowRunning() {
  var r = await admin.raw(
    "select pid from pg_stat_activity where datname = ? and state = 'active' and query ilike '%slow_things%' and pid <> pg_backend_pid()",
    [DB]
  );
  return r.rows.length;
}

async function until(fn, ms) {
  var end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await wait(100);
  }
  return false;
}

test('list() queries are stoppable', { skip: !PG && 'BASE_APIS_TEST_PG not set' }, async function (t) {
  admin = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: 'postgres' }), pool: { min: 0, max: 2 } });
  await admin.raw('create database ' + DB);
  knex = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: DB }), pool: { min: 0, max: 1 } });
  await knex.raw('create view slow_things as select 1 as id from (select pg_sleep(30)) s');
  await knex.raw('create table things (id serial primary key, name text)');
  await knex.raw("insert into things (name) values ('a'), ('b'), ('c')");
  SlowThing.knex(knex);
  Thing.knex(knex);

  var app = express();
  app.get('/slow', function (req, res) { list(req, res, SlowThing); });
  app.get('/slow-limited', function (req, res) { list(req, res, SlowThing, null, { timeoutMs: 500 }); });
  app.get('/things', function (req, res) { list(req, res, Thing); });
  // A caller narrowing the rows passes only a query() (BI's company list).
  app.get('/narrowed', function (req, res) { list(req, res, { query: function () { return Thing.query().where('id', '>', 1); } }); });
  server = http.createServer(app).listen(0);
  base = 'http://127.0.0.1:' + server.address().port;

  t.after(async function () {
    server.close();
    await knex.destroy();
    await admin.raw('drop database if exists ' + DB + ' with (force)');
    await admin.destroy();
  });

  await t.test('the person leaving cancels the query in Postgres', async function () {
    var req = http.get(base + '/slow');
    req.on('error', function () {});
    assert.ok(await until(async function () { return (await slowRunning()) > 0; }, 5000), 'the slow query should start');
    req.destroy();
    assert.ok(await until(async function () { return (await slowRunning()) === 0; }, 5000),
      'the query is still in pg_stat_activity after the client left');
  });

  await t.test('a time limit inside the database ends a query nobody stops', async function () {
    var started = Date.now();
    var res = await fetch(base + '/slow-limited');
    assert.strictEqual(res.status, 500);
    assert.ok(Date.now() - started < 10000, 'answered within the limit, not after pg_sleep(30)');
    assert.strictEqual(await slowRunning(), 0);
  });

  await t.test('the held connection goes back to the pool with its limit reset', async function () {
    // pool max is 1, so this is the same connection list() used.
    var r = await knex.raw('show statement_timeout');
    assert.strictEqual(r.rows[0].statement_timeout, '0');
  });

  await t.test('an ordinary list still answers rows and pages', async function () {
    var paged = await (await fetch(base + '/things?limit=2')).json();
    assert.strictEqual(paged.dataArray.length, 2);
    assert.strictEqual(Number(paged.pagination.total), 3);
    var all = await (await fetch(base + '/things?limit=0')).json();
    assert.strictEqual(all.dataArray.length, 3);
  });

  await t.test('a caller passing only query() (no knex of its own) still lists', async function () {
    var narrowed = await (await fetch(base + '/narrowed?limit=0')).json();
    assert.strictEqual(narrowed.dataArray.length, 2, JSON.stringify(narrowed));
    var paged = await (await fetch(base + '/narrowed?limit=1')).json();
    assert.strictEqual(Number(paged.pagination.total), 2);
  });
});

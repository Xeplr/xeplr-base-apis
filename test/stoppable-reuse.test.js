// stoppable(): what happens around the moment the person leaves.
//
//   - They leave just as their query ends. The cancel is already on its way,
//     on a connection of its own. Had the held connection gone straight back
//     to the pool, the next request's query would be running on it when the
//     cancel lands, and Postgres would cancel THAT query.
//   - They leave before stoppable() even started (it waited for a connection):
//     the close came before anyone listened, and must still stop it.
//   - They leave before the handler has sent its query (it was still on an
//     earlier step). The cancel finds nothing running, so the query that
//     follows must be refused, not run for nobody.
//
// Needs a real Postgres; skipped without it (PG_HOST…, or BASE_APIS_TEST_PG).
// Creates and drops its own scratch database.
var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var express = require('express');
var Knex = require('knex');
var { Model } = require('objection');
var { stoppable } = require('../lib/genericController');

var PG = require('./pgSettings')();
var DB = 'base_apis_reuse_test_' + process.pid;

function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

test('stoppable() around the moment the person leaves', { skip: !PG && 'no Postgres: set PG_HOST (or BASE_APIS_TEST_PG)' }, async function (t) {
  var admin = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: 'postgres' }), pool: { min: 0, max: 1 } });
  await admin.raw('create database ' + DB);
  // One connection: the next request gets the very one the stopped request held.
  var knex = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: DB }), pool: { min: 0, max: 1 } });
  await knex.raw('create table things (id serial primary key)');
  class Thing extends Model { static get tableName() { return 'things'; } }
  Thing.knex(knex);

  var left = null;     // the handler, as it goes: a promise while it waits, then what happened
  var app = express();
  // The person leaves before the answer is sent; the handler then releases.
  app.get('/quick', async function (req, res) {
    var stopper = await stoppable(req, res, knex, 30000);
    left = new Promise(function (r) { res.on('close', r); });
    await left;
    await stopper.release();
    left = 'released';
  });
  // The person leaves while the handler is still on an earlier step; its query comes after.
  app.get('/later', async function (req, res) {
    var stopper = await stoppable(req, res, knex, 30000);
    left = new Promise(function (r) { res.on('close', r); });
    await left;
    await wait(50);   // the cancel has gone out, to a connection running nothing
    try {
      await Thing.query().context({ onBuild: stopper.onBuild }).select(knex.raw('pg_sleep(5) as slept'));
      left = 'ran';
    } catch (e) {
      left = e.code || e.message;
    } finally {
      await stopper.release();
    }
  });
  // The person leaves while the handler waits for its connection (the pool's one is busy).
  app.get('/queued', async function (req, res) {
    await new Promise(function (r) { req.socket.on('close', r); });   // they have gone
    left = 'gone';
    var stopper = await stoppable(req, res, knex, 30000);
    try {
      await Thing.query().context({ onBuild: stopper.onBuild }).select(knex.raw('pg_sleep(5) as slept'));
      left = 'ran';
    } catch (e) {
      left = e.code || e.message;
    } finally {
      await stopper.release();
    }
  });
  var server = http.createServer(app).listen(0);
  var base = 'http://127.0.0.1:' + server.address().port;

  t.after(async function () {
    server.close();
    await knex.destroy();
    await admin.raw('drop database if exists ' + DB + ' with (force)');
    await admin.destroy();
  });

  async function leave(path, until) {
    left = null;
    var req = http.get(base + path);
    req.on('error', function () {});
    while (!left) await wait(10);
    req.destroy();
    while (typeof left !== 'string') await wait(5);
    return left;
  }

  await t.test('a late cancel does not stop the next request', async function () {
    for (var i = 0; i < 5; i++) {
      assert.strictEqual(await leave('/quick'), 'released');
      // The next request, straight after, on the pool's one connection.
      var r = await knex.raw('select pg_sleep(0.3), 1 as ok');
      assert.strictEqual(r.rows[0].ok, 1, 'the next query ran to the end');
    }
  });

  await t.test('a query built after the person left never reaches the database', async function () {
    var started = Date.now();
    assert.strictEqual(await leave('/later'), 'REQUEST_STOPPED');
    assert.ok(Date.now() - started < 2000, 'refused at once, not after pg_sleep(5)');
    var running = await admin.raw("select count(*)::int as n from pg_stat_activity where datname = ? and query ilike '%pg_sleep(5)%' and pid <> pg_backend_pid()", [DB]);
    assert.strictEqual(running.rows[0].n, 0);
    // And the connection is fine for the next request.
    assert.strictEqual((await knex.raw('select 1 as ok')).rows[0].ok, 1);
  });

  await t.test('a person who left before stoppable() started is stopped too', async function () {
    left = null;
    var req = http.get(base + '/queued');
    req.on('error', function () {});
    await wait(50);
    req.destroy();
    while (left === null || left === 'gone') await wait(5);
    assert.strictEqual(left, 'REQUEST_STOPPED');
  });
});

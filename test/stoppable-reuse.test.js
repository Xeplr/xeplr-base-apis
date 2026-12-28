// stoppable(): a cancel that lands late never reaches the next request.
//
// The person leaves just as their query ends. The cancel is already on its way
// (on a connection of its own); if the held connection went straight back to
// the pool, the next request's query would be running on it when the cancel
// lands — and it would be that query Postgres cancels.
//
// Needs a real Postgres; skipped without it (BASE_APIS_TEST_PG, as list-stoppable).
// Creates and drops its own scratch database.
var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var express = require('express');
var Knex = require('knex');
var { stoppable } = require('../lib/genericController');

var PG = require('./pgSettings')();
var DB = 'base_apis_reuse_test_' + process.pid;

test('a late cancel does not stop the next request', { skip: !PG && 'no Postgres: set PG_HOST (or BASE_APIS_TEST_PG)' }, async function (t) {
  var admin = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: 'postgres' }), pool: { min: 0, max: 1 } });
  await admin.raw('create database ' + DB);
  // One connection: the next request gets the very one the stopped request held.
  var knex = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: DB }), pool: { min: 0, max: 1 } });
  var left = null;

  var app = express();
  // A quick query, then the person leaves before the answer is sent.
  app.get('/quick', async function (req, res) {
    var stopper = await stoppable(req, res, knex, 30000);
    left = new Promise(function (r) { res.on('close', r); });
    await left;
    await stopper.release();
    left = 'released';
  });
  var server = http.createServer(app).listen(0);
  var base = 'http://127.0.0.1:' + server.address().port;

  t.after(async function () {
    server.close();
    await knex.destroy();
    await admin.raw('drop database if exists ' + DB + ' with (force)');
    await admin.destroy();
  });

  for (var i = 0; i < 5; i++) {
    left = null;
    var req = http.get(base + '/quick');
    req.on('error', function () {});
    while (!left) await new Promise(function (r) { setTimeout(r, 10); });
    req.destroy();
    while (left !== 'released') await new Promise(function (r) { setTimeout(r, 5); });
    // The next request, straight after, on the pool's one connection.
    var r = await knex.raw('select pg_sleep(0.3), 1 as ok');
    assert.strictEqual(r.rows[0].ok, 1, 'the next query ran to the end');
  }
});

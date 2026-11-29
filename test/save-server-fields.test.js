// genericController.save() never lets a body choose who owns a row, which app
// it is, or who made it. Real Postgres, real Express, real @xeplr/db models
// behind mtMiddleware(); every check reads the table back with plain knex.
//
// Needs a real Postgres; skipped without it:
//   BASE_APIS_TEST_PG='{"host":"localhost","port":5432,"user":"vikasbhandari","password":""}' npm test
// Creates and drops its own scratch database.
var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var express = require('express');
var Knex = require('knex');
var db = require('@xeplr/db');
var { save, SERVER_FIELDS } = require('../lib/genericController');

var PG = process.env.BASE_APIS_TEST_PG ? JSON.parse(process.env.BASE_APIS_TEST_PG) : null;
var DB = 'base_apis_save_fields_test_' + process.pid;

class Note extends db.BaseModel { static get tableName() { return 'notes'; } }

function post(base, body, headers) {
  return new Promise(function (resolve, reject) {
    var data = JSON.stringify(body);
    var req = http.request(base + '/notes/save', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }, headers)
    }, function (res) {
      var chunks = '';
      res.on('data', function (c) { chunks += c; });
      res.on('end', function () { resolve({ status: res.statusCode, body: chunks ? JSON.parse(chunks) : null }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('save() drops tenant, application and maker fields from every body', { skip: !PG && 'BASE_APIS_TEST_PG not set' }, async function (t) {
  var admin = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: 'postgres' }), pool: { min: 0, max: 1 } });
  await admin.raw('create database ' + DB);
  var knex = Knex({ client: 'pg', connection: Object.assign({}, PG, { database: DB }), pool: { min: 0, max: 2 } });
  var server;
  t.after(async function () {
    if (server) await new Promise(function (r) { server.close(r); });
    await knex.destroy();
    await admin.raw('drop database if exists ' + DB);
    await admin.destroy();
  });

  await knex.raw('create table notes (id text primary key, name text, "mtId1" text, "mtId2" text, "applicationId" text, ' +
    '"isActive" boolean, "recordCreatedDate" text, "recordModifiedDate" text, "recordCreatedBy" text, "recordModifiedBy" text)');
  db.BaseModel.knex(knex);
  db.registerMTs({ l1: { name: 'companyId', header: 'x-company-id' }, l2: { name: 'workspaceId', header: 'x-workspace-id' } });

  var app = express();
  app.use(express.json());
  app.use(function (req, res, next) { req.user = { id: req.headers['x-test-user'] }; next(); });
  app.use(db.mtMiddleware());
  app.post('/notes/save', function (req, res) { save(req, res, { key: 'note', model: Note }); });
  server = app.listen(0);
  var base = 'http://127.0.0.1:' + server.address().port;
  var A = { 'x-company-id': 'compA', 'x-workspace-id': 'wsA', 'x-test-user': 'alice' };

  await t.test('the list names every server-owned column', function () {
    ['mtId1', 'mtId2', 'mtId3', 'mtId4', 'applicationId', 'recordCreatedBy', 'recordModifiedBy'].forEach(function (f) {
      assert.ok(SERVER_FIELDS.indexOf(f) !== -1, f);
    });
  });

  await t.test('a new row naming "*" or another company lands in the request company', async function () {
    var r1 = await post(base, [{ name: 'everyone', mtId1: '*', mtId2: '*', applicationId: '*', recordCreatedBy: 'admin1' }], A);
    var r2 = await post(base, [{ name: 'planted', mtId1: 'compB', mtId2: 'wsB', recordCreatedBy: 'admin1' }], A);
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r2.status, 200);
    var rows = await knex('notes').whereIn('name', ['everyone', 'planted']).orderBy('name');
    assert.deepStrictEqual(rows.map(function (r) { return [r.name, r.mtId1, r.mtId2, r.applicationId, r.recordCreatedBy]; }),
      [['everyone', 'compA', 'wsA', null, null], ['planted', 'compA', 'wsA', null, null]]);
  });

  await t.test('a patch cannot move a row to another company or change its maker', async function () {
    await knex('notes').insert({ id: 'n1', name: 'mine', mtId1: 'compA', mtId2: 'wsA', isActive: true, recordCreatedBy: 'alice' });
    var r = await post(base, [{ id: 'n1', name: 'renamed', mtId1: 'compB', mtId2: '*', recordCreatedBy: 'admin1', recordModifiedBy: 'admin1' }],
      Object.assign({}, A, { 'x-test-user': 'bob' }));
    assert.strictEqual(r.status, 200);
    var row = (await knex('notes').where({ id: 'n1' }))[0];
    assert.deepStrictEqual([row.name, row.mtId1, row.mtId2, row.recordCreatedBy], ['renamed', 'compA', 'wsA', 'alice']);
    assert.notStrictEqual(row.recordModifiedBy, 'admin1');
  });

  await t.test('another company\'s row id cannot be patched or taken over', async function () {
    await knex('notes').insert({ id: 'nB', name: 'theirs', mtId1: 'compB', mtId2: 'wsB', isActive: true });
    var r = await post(base, [{ id: 'nB', name: 'hijacked' }], A);
    assert.notStrictEqual(r.status, 200);
    var row = (await knex('notes').where({ id: 'nB' }))[0];
    assert.deepStrictEqual([row.name, row.mtId1], ['theirs', 'compB']);
  });
});

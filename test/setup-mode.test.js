// createApp({ setup }) and checkEnv(.., { setup }): a missing setting never
// stops the process. Real HTTP to the real setup server, a real env file in a
// temp directory.
var test = require('node:test');
var assert = require('node:assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var setupLib = require('@xeplr/setup');
var createApp = require('../express');
var checkEnv = require('../lib/checkEnv');

var NAMES = ['XBA_T_DB_NAME', 'XBA_T_SECRET', 'XBA_T_ML'];
function clean() { NAMES.concat(['XBA_T_EXTRA']).forEach(function(n) { delete process.env[n]; }); }
function schema() {
  return setupLib.fromRequired({ core: ['XBA_T_DB_NAME', 'XBA_T_SECRET'], automl: ['XBA_T_ML'] }, {
    XBA_T_DB_NAME: { where: 'database', label: 'Database name' },
    XBA_T_SECRET: { kind: 'generated', generate: 'hex', secret: true }
  }, { features: { automl: { label: 'AutoML' } } });
}
function quiet() { var lines = []; return { lines: lines, log: function(m) { lines.push(m); }, warn: function(m) { lines.push(m); } }; }

test('checkEnv with setup: core missing → setupMode, no exit', function(t) {
  t.after(clean);
  clean();
  var exit = process.exit;
  process.exit = function() { throw new Error('exited'); };
  try {
    var log = quiet();
    var r = checkEnv(['XBA_T_DB_NAME', 'XBA_T_EXTRA'], { appName: 'api', setup: schema(), log: log });
    assert.deepStrictEqual(r.setupMode, true);
    assert.deepStrictEqual(r.missing.sort(), ['XBA_T_DB_NAME', 'XBA_T_EXTRA', 'XBA_T_SECRET']);
    assert.deepStrictEqual(r.features, { automl: ['XBA_T_ML'] });
    assert.match(log.lines.join('\n'), /setup mode: open \/setup/);
    assert.match(log.lines.join('\n'), /automl is off until it has its settings: XBA_T_ML/);

    process.env.XBA_T_DB_NAME = 'db';
    process.env.XBA_T_EXTRA = '1';
    process.env.XBA_T_SECRET = 's';
    var log2 = quiet();
    var ok = checkEnv(['XBA_T_DB_NAME', 'XBA_T_EXTRA'], { appName: 'api', setup: { schema: schema() }, log: log2 });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.setupMode, false);
    assert.match(log2.lines.join('\n'), /All core settings present/);
    assert.strictEqual(checkEnv([], { setup: schema(), silent: true, log: quiet() }).ok, true);
  } finally { process.exit = exit; }
});

test('createApp with setup: core missing → the setup page on the app port', async function(t) {
  t.after(clean);
  clean();
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xba-setup-'));
  var envFile = path.join(dir, 'production.env');
  fs.writeFileSync(envFile, 'XBA_T_DB_NAME=\n');
  var r = createApp(0, 'api', { requiredEnv: ['XBA_T_DB_NAME'], setup: { schema: schema(), envFile: envFile, host: '127.0.0.1', log: quiet() } });
  assert.strictEqual(r.setupMode, true);
  assert.strictEqual(r.app, null);
  var s = await r.ready;
  t.after(function() { return s.close(); });
  var base = 'http://127.0.0.1:' + s.server.address().port;
  assert.strictEqual((await fetch(base + '/setup')).status, 200);
  var other = await fetch(base + '/anything');
  assert.strictEqual(other.status, 503);
  var code = fs.readFileSync(path.join(dir, 'SETUP_CODE'), 'utf8').trim();
  var noCode = await fetch(base + '/setup/unlock', { method: 'POST', body: '{}' });
  assert.strictEqual(noCode.status, 403);
  var withCode = await fetch(base + '/setup/unlock', { method: 'POST', body: JSON.stringify({ code: code }) });
  assert.strictEqual(withCode.status, 200);
  assert.deepStrictEqual((await withCode.json()).fields.map(function(f) { return f.name; }), ['XBA_T_DB_NAME']);
  assert.throws(function() { createApp(0, 'api', { setup: {} }); }, /needs \{ schema, envFile \}/);
});

test('createApp with setup: core present but a value unusable (invalid) → setup mode', async function(t) {
  t.after(clean);
  clean();
  process.env.XBA_T_DB_NAME = 'db';
  process.env.XBA_T_SECRET = 'x';
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xba-setup-inv-'));
  var envFile = path.join(dir, 'production.env');
  fs.writeFileSync(envFile, 'XBA_T_DB_NAME=db\nXBA_T_SECRET=x\n');
  var r = createApp(0, 'api', { setup: { schema: schema(), envFile: envFile, host: '127.0.0.1', log: quiet(), invalid: [{ name: 'XBA_T_DB_NAME', reason: 'XBA_T_DB_NAME: no such database' }] } });
  assert.strictEqual(r.setupMode, true);
  var s = await r.ready;
  t.after(function() { return s.close(); });
  var st = await (await fetch('http://127.0.0.1:' + s.server.address().port + '/setup/status')).json();
  assert.deepStrictEqual(st.problems, [{ name: 'XBA_T_DB_NAME', reason: 'XBA_T_DB_NAME: no such database' }]);
});

test('checkEnv with setup: a wrong feature value is logged with its reason', function(t) {
  t.after(clean);
  clean();
  process.env.XBA_T_DB_NAME = 'db';
  process.env.XBA_T_SECRET = 'x';
  process.env.XBA_T_ML = 'lots';
  var s = setupLib.fromRequired({ core: ['XBA_T_DB_NAME', 'XBA_T_SECRET'], automl: ['XBA_T_ML'] }, {
    XBA_T_ML: { validate: function(v) { return /^\d+$/.test(v) ? null : 'a whole number of MB'; } }
  });
  var log = quiet();
  var r = checkEnv([], { appName: 'api', setup: s, log: log });
  assert.strictEqual(r.ok, true);
  assert.match(log.lines.join('\n'), /automl is off until it has its settings: XBA_T_ML: a whole number of MB/);
  assert.ok(!log.lines.join('\n').includes('lots'));
});

test('createApp with setup: core present → the app, /setup/status before the gate', async function(t) {
  t.after(clean);
  clean();
  process.env.XBA_T_DB_NAME = 'db';
  process.env.XBA_T_SECRET = 'x';
  var r = createApp(0, 'api', {
    log: false, auth: { url: 'http://127.0.0.1:9' },   // nothing answers there: a gated route would 503
    setup: { schema: schema(), envFile: '/nonexistent/production.env', env: { XBA_T_DB_NAME: 'db', XBA_T_SECRET: 'x', XBA_T_ML: '' } },
    routes: { '/x': function(req, res) { res.json({ reached: true }); } }
  });
  assert.strictEqual(r.setupMode, false);
  await new Promise(function(res) { if (r.server.listening) res(); else r.server.once('listening', res); });
  t.after(function() { r.server.close(); });
  var base = 'http://127.0.0.1:' + r.server.address().port;
  var st = await (await fetch(base + '/setup/status')).json();
  assert.strictEqual(st.mode, 'running');
  assert.deepStrictEqual(st.features.automl.needs, [{ name: 'XBA_T_ML', label: 'XBA_T_ML' }]);
  assert.notStrictEqual((await fetch(base + '/x')).status, 200, 'everything else stays behind the gate');
});

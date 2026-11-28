// Validate that a required set of env vars is present. ONE implementation,
// used two ways:
//   • at startup — createApp({ requiredEnv: [...] }) runs it before booting
//   • at build   — the `xeplr-check-env` CLI runs it against the same list
// The app supplies the list; the framework owns the check.
//
//   checkEnv(['JWT_SECRET', 'XEPLR_BI_CONNECTION'], { appName: 'bi' })
//
// Options:
//   appName  label in the message (default 'app')
//   exit     process.exit(1) on failure (default true)  — set false to just return
//   throw    throw instead of logging/exiting (default false)
//   silent   suppress the success line (default false)
//   setup    a @xeplr/setup schema: the app opts into setup mode. Then this
//            NEVER exits on a missing setting. Core missing → returns
//            { ok: false, setupMode: true, missing, features } and the app
//            serves its setup page instead (createApp does that itself);
//            only a feature's settings missing → the feature is logged off
//            and { ok: true, features } returned. Names in `required` the
//            schema does not describe count as core.

function checkEnv(required, options) {
  options = options || {};
  required = required || [];
  var appName = options.appName || 'app';

  if (options.setup) return withSetup(required, options, appName);

  var missing = required.filter(function (v) { return !process.env[v]; });

  if (missing.length > 0) {
    var msg = '[' + appName + '] Missing required env vars:\n' +
      missing.map(function (v) { return '  - ' + v; }).join('\n') +
      '\n\n' + missing.length + ' env var(s) missing. Add them to your .env or CI secrets.';
    if (options.throw) throw new Error(msg);
    console.error('\n' + msg + '\n');
    if (options.exit !== false) process.exit(1);
    return { ok: false, missing: missing };
  }

  if (!options.silent) console.log('[' + appName + '] All required env vars present.');
  return { ok: true, missing: [] };
}

function withSetup(required, options, appName) {
  var setupLib = require('@xeplr/setup');
  var schema = options.setup.schema || options.setup;
  var m = setupLib.missing(schema, process.env, { required: required });
  var log = options.log || console;
  Object.keys(m.features).forEach(function(f) {
    log.warn('[' + appName + '] ' + f + ' is off until it has its settings: ' + m.features[f].map(function(n) { return m.reasons[n] || n; }).join(', ') + ' (GET /setup/status)');
  });
  if (m.core.length) {
    log.warn('[' + appName + '] ' + m.core.length + ' core setting(s) missing (' + m.core.join(', ') + ') — starting in setup mode: open /setup');
    return { ok: false, setupMode: true, missing: m.core, features: m.features };
  }
  if (!options.silent) log.log('[' + appName + '] All core settings present.');
  return { ok: true, setupMode: false, missing: [], features: m.features };
}

module.exports = checkEnv;

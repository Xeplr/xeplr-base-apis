/**
 * catalog — a router's list of what it serves, registered with auth at startup.
 *
 * A package (jobs, workflow, factory…) or an app's own router carries a
 * catalog: the groups it uses and every route with its group.
 *
 *   {
 *     source: '@xeplr/jobs',
 *     groups: ['jobs:view', 'jobs:run'],
 *     routes: [{ method: 'GET', path: '/runs/:id', group: 'jobs:view' },
 *              { method: 'GET', path: '/health', public: true }],
 *     menus:  [{ name: 'Jobs', group: 'jobs:view' }]
 *   }
 *
 * Paths are inside the router. Only the app knows where it mounts it, so the
 * app adds the prefix (withPrefix) and sends the result to its auth service
 * (POST /auth/api/catalog/register, @xeplr/auth 1.9). Auth adds the rows that
 * are missing, mapped to Super Admin only; the app grants the groups to its
 * own roles in its migrations-auth/ or on the Access Matrix.
 *
 * Sent after the server starts, and again until auth takes it: auth may still
 * be starting (it often runs as its own process). A catalog auth refuses as
 * wrong (400) is not retried — that is a bug in the catalog, logged as one.
 */

/** A catalog's shape, or throws naming what is wrong. Auth checks the rest. */
function checkShape(catalog, where) {
  var c = catalog || {};
  var problem = !c.source ? 'has no source (which package or app it is)'
    : !Array.isArray(c.groups) ? 'has no groups list'
    : !Array.isArray(c.routes) ? 'has no routes list'
    : (c.menus != null && !Array.isArray(c.menus)) ? 'has menus that are not a list'
    : null;
  if (problem) throw new Error('The catalog for ' + where + ' ' + problem + '.');
  return c;
}

function joinPath(prefix, p) {
  var joined = ('/' + String(prefix || '') + '/' + String(p || '')).replace(/\/{2,}/g, '/');
  return joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
}

/** The catalog with `prefix` put in front of every route path. Pure. */
function withPrefix(prefix, catalog) {
  return {
    source: catalog.source,
    groups: catalog.groups.slice(),
    routes: catalog.routes.map(function(r) { return Object.assign({}, r, { path: joinPath(prefix, r.path) }); }),
    menus: (catalog.menus || []).map(function(m) { return Object.assign({}, m); })
  };
}

/**
 * A registrar: send(prefixedCatalog) posts it to auth, retrying until taken.
 *
 * @param {object}   cfg
 * @param {string}   cfg.url          auth service base URL
 * @param {Function} cfg.token        async () => a catalog token (createCatalogToken)
 * @param {string}   cfg.appName      for the token and the log
 * @param {string}   [cfg.endpoint]   default '/auth/api/catalog/register'
 * @param {object}   [cfg.log]        { info, warn, error } (default console)
 * @param {number}   [cfg.firstWaitMs]  default 1000; doubles up to maxWaitMs
 * @param {number}   [cfg.maxWaitMs]    default 60000
 * @returns {{ send: Function }}   send(catalog) → Promise of auth's answer (resolves once taken;
 *                                 rejects only when auth refuses the catalog as wrong)
 */
function registrar(cfg) {
  var endpoint = cfg.endpoint || '/auth/api/catalog/register';
  var log = cfg.log || console;
  var firstWait = cfg.firstWaitMs || 1000;
  var maxWait = cfg.maxWaitMs || 60000;
  var address = String(cfg.url).replace(/\/+$/, '') + endpoint;

  function wait(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms).unref(); }); }

  async function once(catalog) {
    var token = await cfg.token(cfg.appName);
    var res = await fetch(address, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(catalog),
      signal: AbortSignal.timeout(15000)
    });
    var body = await res.json().catch(function() { return {}; });
    return { status: res.status, body: body };
  }

  async function send(catalog) {
    var delay = firstWait;
    for (;;) {
      var answer = null, failure = null;
      try { answer = await once(catalog); } catch (err) { failure = err; }
      if (answer && answer.status === 200) {
        var added = answer.body.added || { routes: [], menus: [] };
        log.info('[' + cfg.appName + '] catalog ' + catalog.source + ': ' + added.routes.length + ' route(s) and ' +
          added.menus.length + ' menu(s) added to auth, ' + (answer.body.kept || 0) + ' already there');
        return answer.body;
      }
      if (answer && answer.status === 400) {
        var refused = new Error('[' + cfg.appName + '] auth refused the catalog of ' + catalog.source + ': ' +
          (answer.body.error || 'no reason given') + ' — its routes are not registered.');
        refused.code = answer.body.code || 'CATALOG_INVALID';
        log.error(refused.message);
        throw refused;
      }
      // Auth not up yet, an older auth without the route (404), or a token it
      // does not know (401: another Redis or REDIS_PREFIX): said, and tried again.
      log.warn('[' + cfg.appName + '] catalog ' + catalog.source + ' not registered yet (' +
        (failure ? failure.message : 'auth answered ' + answer.status + (answer.body.code ? ' ' + answer.body.code : '')) +
        '); trying again in ' + Math.round(delay / 1000) + ' s');
      await wait(delay);
      delay = Math.min(maxWait, delay * 2);
    }
  }

  return { send: send };
}

/**
 * Where catalog tokens come from: the app's own `auth.catalogToken`, else
 * @xeplr/auth's createCatalogToken (loaded only now — auth requires this
 * package, so never at the top). Neither → throws, saying what to do.
 */
function tokenMaker(given, appName) {
  if (typeof given === 'function') return given;
  var auth;
  try { auth = require('@xeplr/auth'); } catch (err) { auth = null; }
  if (auth && typeof auth.createCatalogToken === 'function') return auth.createCatalogToken;
  throw new Error('[' + appName + '] a route was mounted with a catalog, so it must be registered with auth, ' +
    'and that needs a catalog token: install @xeplr/auth 1.9 or later beside this app (sharing auth\'s Redis and ' +
    'REDIS_PREFIX), or pass options.auth.catalogToken.');
}

module.exports = { checkShape, withPrefix, registrar, tokenMaker, joinPath };

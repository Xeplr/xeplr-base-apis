var express = require('express');
var cors = require('cors');
var cookieParser = require('cookie-parser');
var path = require('path');
var { createServer } = require('./lib/server');
var checkEnv = require('./lib/checkEnv');
var logs = require('@xeplr/logs');

/**
 * Create and initialize an Express application.
 * Factory function — each call returns a fresh app instance.
 *
 * @param {number|string} port       - Port or named pipe to listen on
 * @param {string}        appName    - Service name (used for debug namespace and console logs)
 * @param {object}        [options]  - Configuration options
 * @param {string[]}      [options.requiredEnv]   - Mandatory env var names; missing ones abort startup (unless options.setup)
 * @param {object}        [options.setup]         - Opt into setup mode (@xeplr/setup): { schema, envFile, codeFile, alsoWrite, invalid, title, onDone }.
 *                                                  `invalid` (from setup.verify): core values set but unusable → setup mode too.
 *                                                  Core settings missing → NO app: the setup page is served on `port` and this
 *                                                  returns { app: null, server: null, setupMode: true, ready: Promise<{ server }> }.
 *                                                  Otherwise the app runs, features with missing settings are logged off, and
 *                                                  GET /setup/status is served before the auth gate (names only, never values).
 * @param {object}        [options.routes]        - Route map: { '/path': router } or { '/path': { router, catalog } }.
 *                                                  With a catalog (lib/catalog.js), the routes are registered with
 *                                                  auth at startup, with '/path' put in front of each; without one
 *                                                  they are not, and a warning says so. createApp also returns
 *                                                  mount(path, router, catalog) for routers added later.
 * @param {object|false}  [options.auth]          - THE GATE, ON BY DEFAULT.
 *   Omit it and every route requires a valid token, validated by asking the
 *   auth service at AUTH_URL. Boot fails if that address is not set, rather
 *   than serving unauthenticated.
 *     { url }            auth service base URL (default: process.env.AUTH_URL)
 *     { publicPaths }    path prefixes that skip the gate, e.g. ['/public/']
 *     { cacheSeconds }   per-process cache of validated tokens (default 5, 0 off)
 *     { middleware }     supply your own gate instead of the HTTP one
 *     { catalogToken }   async (appName) => a catalog token; default: @xeplr/auth's createCatalogToken
 *     false              this service is public ON PURPOSE
 * @param {Function[]}    [options.middleware]     - Middleware to apply before routes (runs AFTER the auth gate)
 * @param {string[]}      [options.rawBodyPaths]  - Path prefixes whose body is also kept, byte for byte, as
 *   req.rawBody (a Buffer) — what a webhook's signature is computed over. JSON and form
 *   bodies are still parsed into req.body; any other type is read only as req.rawBody.
 * @param {object}        [options.views]         - { engine: 'pug', dir: '/abs/path' }
 * @param {string}        [options.staticDir]     - Path to static files directory
 * @param {string}        [options.corsOptions]   - Custom CORS options (default: allow all)
 * @param {Function}      [options.errorHandler]  - Custom error handler (req, res, next)
 * @param {object|false}  [options.log]           - Logger config (false to disable)
 * @param {string}        [options.log.logDir='./logs']        - Log directory
 * @param {number}        [options.log.fatalThreshold=4]       - Level >= this is fatal (4=error, 5=critical)
 * @param {number}        [options.log.emailThreshold=5]       - Level >= this triggers email
 * @param {string|string[]} [options.log.emailTo]              - Email recipient(s)
 * @param {object}        [options.log.emailService]           - Email service instance
 * @param {object}        [options.upload]        - File upload config
 * @param {string}        [options.upload.route='/internal/upload'] - Upload endpoint path
 * @param {string}        [options.upload.destination]              - A folder of the app's own; default: the requester's own uploads/ under XEPLR_DATA_DIR
 * @param {string[]}      [options.upload.allowedTypes=['*']]       - MIME types
 * @param {number}        [options.upload.maxSize=5242880]          - Max file size in bytes
 * @param {string}        [options.upload.fieldName='file']         - Form field name
 * @param {number}        [options.upload.maxFiles=10]              - Max files per request
 * @param {string}        [options.upload.serveRoute='/uploads']    - Where an upload is fetched back, signed in, from the requester's own uploads/ (default destination only)
 * @returns {{ app: Express, server: http.Server }}
 */
function createApp(port, appName, options) {
  options = options || {};

  // Fail fast if the app's mandatory env vars are missing (same check the
  // xeplr-check-env build step runs — one implementation).
  // With options.setup a missing setting never stops the process: core
  // missing → the setup page instead of the app; a feature's → feature off.
  var setupLib = null;
  if (options.setup) {
    if (!options.setup.schema) throw new Error('[' + appName + '] createApp: options.setup needs { schema, envFile }');
    setupLib = require('@xeplr/setup');
    var state = checkEnv(options.requiredEnv || [], { appName: appName, setup: options.setup.schema });
    // `invalid`: core values found set but unusable by a check the app ran
    // itself (setup.verify — an encrypted login this key cannot read).
    if (state.setupMode || (options.setup.invalid || []).length) {
      var ready = setupLib.serve(Object.assign({ port: port, appName: appName }, options.setup));
      return { app: null, server: null, setupMode: true, ready: ready };
    }
  } else if (options.requiredEnv) {
    checkEnv(options.requiredEnv, { appName: appName });
  }

  var app = express();

  // ── Logger ──
  if (options.log !== false) {
    var logCfg = options.log || {};
    logs.configure({
      appName: appName,
      logDir: logCfg.logDir || './logs',
      fatalThreshold: logCfg.fatalThreshold,
      emailThreshold: logCfg.emailThreshold,
      emailTo: logCfg.emailTo,
      emailService: logCfg.emailService,
      isDev: (process.env.NODE_ENV || 'development') !== 'production'
    });
    app.use(logs.requestLogger());
  }

  // ── View engine ──
  if (options.views) {
    app.set('views', options.views.dir);
    app.set('view engine', options.views.engine || 'pug');
  }

  // ── Standard middleware ──
  app.use(cors(options.corsOptions));
  // A webhook signs the bytes it sent, and req.body is those bytes parsed:
  // JSON.stringify(req.body) is not them (spacing, key order, number
  // formatting). So a rawBodyPaths route also gets the bytes, as req.rawBody.
  // Only for the paths named — every other request keeps just its parsed body.
  var rawBodyPaths = options.rawBodyPaths || [];
  function keepsRaw(req) {
    for (var i = 0; i < rawBodyPaths.length; i++) {
      if (req.path === rawBodyPaths[i] || req.path.indexOf(rawBodyPaths[i]) === 0) return true;
    }
    return false;
  }
  function keepRaw(req, res, buf) { if (keepsRaw(req)) req.rawBody = buf; }
  var verify = rawBodyPaths.length ? keepRaw : undefined;
  app.use(express.json({ verify: verify }));
  app.use(express.urlencoded({ extended: false, verify: verify }));
  if (rawBodyPaths.length) {
    // A type neither parser reads (text/plain, application/octet-stream…).
    var rawParser = express.raw({ type: function () { return true; } });
    app.use(function (req, res, next) {
      if (req.rawBody || !keepsRaw(req)) return next();
      rawParser(req, res, function (err) {
        if (!err && Buffer.isBuffer(req.body)) req.rawBody = req.body;
        next(err);
      });
    });
  }
  app.use(cookieParser());

  // ── Static files ──
  if (options.staticDir) {
    app.use(express.static(options.staticDir));
  }

  // ── Auth gate ──
  //
  // ON BY DEFAULT. A service that forgets to configure auth must not answer
  // as though it has none — that failure is silent, boots clean, passes every
  // health check, and is indistinguishable from a working service until
  // somebody notices the whole API is public.
  //
  // Every app answers the question, one of four ways:
  //   auth omitted             → gated, via AUTH_URL from the environment
  //   auth: { url, ... }       → gated, configured here
  //   auth: { middleware: fn } → gated by a gate you supply. This is how
  //                              @xeplr/auth's own server gates itself: it
  //                              cannot ask itself over HTTP.
  //   auth: false              → public, ON PURPOSE and visible in the diff
  //
  // BEFORE options.middleware, so anything injected below — mtMiddleware and
  // friends — runs with req.user already established.
  // Which features are off for a missing setting — read by the UI, before
  // anyone has signed in (the sign-in page itself may need to say it).
  if (setupLib) app.get('/setup/status', setupLib.statusHandler(options.setup.schema, { env: options.setup.env }));

  if (options.auth !== false) {
    var authCfg = (options.auth === true || options.auth == null) ? {} : options.auth;

    if (authCfg.middleware) {
      app.use(authCfg.middleware);
    } else {
      var authUrl = authCfg.url || process.env.AUTH_URL;
      if (!authUrl) {
        // Refuse, naming the variable. The alternative is guessing an address
        // — and a wrong-but-present one either 503s everything or points at
        // something that answers 200 to anything.
        throw new Error(
          '[' + appName + '] createApp: auth is on by default and needs the auth service address.\n' +
          '  Set AUTH_URL (e.g. http://localhost:19141), or pass options.auth = { url },\n' +
          '  or pass options.auth = false if this service is genuinely public.'
        );
      }
      app.use(require('./lib/remoteAuth')({
        url: authUrl,
        publicPaths: authCfg.publicPaths,
        cacheSeconds: authCfg.cacheSeconds,
        endpoint: authCfg.endpoint,
        timeoutMs: authCfg.timeoutMs
      }));
    }
  }

  // ── Injected middleware (auth, etc.) ──
  if (options.middleware) {
    options.middleware.forEach(function(mw) { app.use(mw); });
  }

  // ── File upload (upload endpoint — behind auth) ──
  if (options.upload) {
    var FileUploader = require('@xeplr/utils').FileUploader;
    var uploadCfg = options.upload;
    // Named: that folder. Not named: the requesting tenant's own uploads/
    // under XEPLR_DATA_DIR, asked per upload — never one folder for every
    // company (lib/uploadRoute.js tenantUploads).
    var destination = uploadCfg.destination ? path.resolve(uploadCfg.destination) : require('./lib/uploadRoute').tenantUploads;
    var uploader = new FileUploader({
      auth: uploadCfg.auth || null,
      allowedTypes: uploadCfg.allowedTypes || ['*'],
      maxSize: uploadCfg.maxSize || 5 * 1024 * 1024,
      destination: destination
    });

    var uploadRoute = uploadCfg.route || '/internal/upload';
    var fieldName = uploadCfg.fieldName || 'file';
    var maxFiles = uploadCfg.maxFiles || 10;

    // SERVED BACK SIGNED IN, from the requester's own uploads/ only. This was
    // express.static over the whole folder, BEFORE the gate: every company's
    // files to anyone who had a name. Now behind the gate (which checks the
    // caller belongs to the company named) and read in that company's folder.
    // With a folder of the app's own (`destination`), the app serves it.
    if (!uploadCfg.destination) {
      var serveRoute = uploadCfg.serveRoute || '/uploads';
      var sendTenantFile = require('./lib/sendTenantFile');
      app.get(serveRoute + '/:name', function(req, res) { sendTenantFile(res, 'uploads/' + req.params.name); });
    }

    app.post(uploadRoute, uploader.array(fieldName, maxFiles), function(req, res) {
      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ error: 'No files uploaded' });
      }
      var files = req.files.map(function(f) {
        return {
          filename: f.filename,
          originalName: f.originalname,
          size: f.size,
          mimetype: f.mimetype
        };
      });
      res.json(files.length === 1 ? files[0] : files);
    });
  }

  // ── SSE endpoint (server→client push) ──
  // Enable with `sse: true` for the default '/events' path, or
  // `sse: { path: '/api/events' }` for a custom one. Mounts AFTER the
  // middleware chain, so any auth middleware you passed in still applies.
  if (options.sse) {
    var sseCfg = options.sse === true ? {} : options.sse;
    var ssePath = sseCfg.path || '/events';
    app.get(ssePath, require('./lib/sse').handler);
  }

  // ── Routes ──
  // Each one either carries its catalog (what it serves, by group), which is
  // registered with auth once the server is up, or is said to have none.
  var catalogLib = require('./lib/catalog');
  // Every mounted router lives in this one, placed here, so a router mounted
  // after createApp returns still comes before the 404 handler.
  var mounted = express.Router();
  app.use(mounted);
  var pending = [];        // prefixed catalogs waiting for the registrar
  var registrar = null;    // made on first use: needs the auth address and a token
  var catalogAuth = (options.auth && typeof options.auth === 'object') ? options.auth : {};
  var catalogLog = { info: console.log, warn: console.warn, error: console.error };
  function registrarFor() {
    if (registrar) return registrar;
    var url = catalogAuth.url || process.env.AUTH_URL;
    if (!url) {
      throw new Error('[' + appName + '] a route was mounted with a catalog, so it is registered with auth, ' +
        'and that needs the auth service address: set AUTH_URL or pass options.auth = { url }.');
    }
    registrar = catalogLib.registrar({ url: url, appName: appName, log: catalogLog,
      token: catalogLib.tokenMaker(catalogAuth.catalogToken, appName), endpoint: catalogAuth.catalogEndpoint });
    return registrar;
  }
  function mount(routePath, entry, catalog) {
    var router = entry, cat = catalog;
    if (entry && typeof entry === 'object' && entry.router && typeof entry !== 'function') {
      router = entry.router;
      cat = cat || entry.catalog;
    }
    mounted.use(routePath, router);
    if (!cat) {
      catalogLog.warn('[' + appName + '] ' + routePath + ' is mounted with no catalog: its routes are not registered with auth.');
      return null;
    }
    catalogLib.checkShape(cat, routePath);
    var prefixed = catalogLib.withPrefix(routePath, cat);
    var reg = registrarFor();
    // Before the server is listening, wait for it; after, send now.
    if (pending) { pending.push(prefixed); return null; }
    return reg.send(prefixed).catch(function() { /* logged by the registrar */ });
  }
  if (options.routes) {
    Object.keys(options.routes).forEach(function(routePath) {
      mount(routePath, options.routes[routePath]);
    });
  }

  // ── 404 handler ──
  if (options.views) {
    var createError = require('http-errors');
    app.use(function(req, res, next) { next(createError(404)); });
  } else {
    app.use(function(req, res) { res.status(404).json({ error: 'Not found' }); });
  }

  // ── Error handler ──
  if (options.errorHandler) {
    app.use(options.errorHandler);
  } else if (options.views) {
    app.use(function(err, req, res, next) {
      res.locals.message = err.message;
      res.locals.error = req.app.get('env') === 'development' ? err : {};
      res.status(err.status || 500);
      res.render('error');
    });
  } else {
    app.use(function(err, req, res, next) {
      res.status(err.status || 500).json({ error: err.message });
    });
  }

  // ── Start HTTP server ──
  app.set('port', port);
  var server = createServer(app, port, appName);

  // The catalogs go to auth once this server is up, each on its own: one auth
  // refuses as wrong does not hold back the others.
  var registered = null;
  var queued = pending;
  pending = null;
  if (queued.length) {
    var reg = registrarFor();
    registered = new Promise(function(resolve) { setImmediate(resolve); }).then(function() {
      return Promise.allSettled(queued.map(function(c) { return reg.send(c); }));
    });
  }

  return {
    app: app, server: server, setupMode: false,
    // mount(path, router | { router, catalog }, [catalog]) — a router added
    // after createApp, served before the 404 and registered the same way.
    mount: mount,
    // Settles when every catalog given to createApp has been taken or refused.
    catalogsRegistered: registered || Promise.resolve([])
  };
}

module.exports = createApp;

var { respond } = require('@xeplr/utils/lib/response');
var { HTTP, STATUS } = require('@xeplr/utils/isomorphic');
var { generateId } = require('@xeplr/utils/lib/helpers');

/**
 * Map an Objection / DB error to a clean, client-friendly HTTP response instead
 * of a blanket 500. Matched by `err.name` (not instanceof) so it survives two
 * copies of objection in a linked monorepo. Unknown errors still fall to 500.
 *
 *   ValidationError        → 422  { fields }   (jsonSchema: required/format/…); a hook's own type keeps its message
 *   UniqueViolationError   → 409  already exists
 *   NotNullViolationError  → 400  <column> is required
 *   ForeignKeyViolationError → 409 referenced record missing / in use
 *   Check/DataError        → 400  invalid data
 *   NotFoundError          → 404
 */
function sendError(req, res, err) {
  if (req && req.log && req.log.error) req.log.error((err && err.message) || 'error', { stack: err && err.stack });

  switch (err && err.name) {
    case 'ValidationError':
      // A model's own check (a hook throwing ValidationError with a type of
      // its own, e.g. a licence limit) carries a sentence for the person;
      // jsonSchema's (ModelValidation) carries per-field detail instead.
      return respond(res, HTTP.VALIDATION_ERROR, STATUS.VALIDATION_ERROR, 'validation_error', {
        message: err.type && err.type !== 'ModelValidation' && err.message ? err.message : 'Validation failed',
        fields: err.data || {}
      });
    case 'UniqueViolationError':
      return respond(res, HTTP.CONFLICT, STATUS.CONFLICT, 'conflict', {
        message: 'A record with these values already exists', columns: err.columns
      });
    case 'NotNullViolationError':
      return respond(res, HTTP.BAD_REQUEST, STATUS.BAD_REQUEST, 'bad_request', {
        message: (err.column || 'A required field') + ' is required', column: err.column
      });
    case 'ForeignKeyViolationError':
      return respond(res, HTTP.CONFLICT, STATUS.CONFLICT, 'conflict', {
        message: 'A referenced record is missing or still in use'
      });
    case 'CheckViolationError':
    case 'DataError':
      return respond(res, HTTP.BAD_REQUEST, STATUS.BAD_REQUEST, 'bad_request', {
        message: 'Invalid data for one or more fields'
      });
    case 'NotFoundError':
      return respond(res, HTTP.NOT_FOUND, STATUS.NOT_FOUND, 'not_found');
    default:
      // A refusal from a model hook (e.g. @xeplr/db's TENANT_MISMATCH) carries
      // its own 403 and a sentence; it is not a server fault.
      if (err && err.status === HTTP.FORBIDDEN && err.code) {
        return respond(res, HTTP.FORBIDDEN, STATUS.FORBIDDEN, 'forbidden', { message: err.message });
      }
      return respond(res, HTTP.SERVER_ERROR, STATUS.SERVER_ERROR, 'server_error', { error: err });
  }
}

/**
 * Fields a client never writes. Who owns a row (mtId1-4: company, workspace),
 * which application, and who made or last changed it come from the request
 * and the server — never from a body. A body naming them is how one company
 * plants a row in another (or makes it every company's with '*'), moves its
 * own row there by patch, or makes a job run as somebody else. Dropped from
 * every insert and patch; @xeplr/db's BaseModel then stamps them from the
 * request (and refuses a row that still names another tenant).
 */
var SERVER_FIELDS = ['mtId1', 'mtId2', 'mtId3', 'mtId4', 'applicationId', 'recordCreatedBy', 'recordModifiedBy',
  'recordCreatedDate', 'recordModifiedDate'];

/**
 * Generic CRUD controller.
 * Processes the changeset from xeplr-ui-table in a single transaction.
 *
 * Changeset rules:
 *   - No id           → INSERT (new record)
 *   - Has id, deleted  → SOFT DELETE (isActive = false)
 *   - Has id           → PATCH (only changed fields)
 *   - Children nested inside parent follow same rules, recursively
 */

/**
 * Save handler — processes a changeset array in a single transaction.
 *
 * @param {object} req       - Express request. Body: changeset array.
 * @param {object} res       - Express response.
 * @param {object} hierarchy - { key, model, children: [...] }
 */
async function save(req, res, hierarchy) {
  var changeSet = req.body;
  if (!Array.isArray(changeSet) || changeSet.length === 0) {
    return respond(res, HTTP.BAD_REQUEST, STATUS.BAD_REQUEST, 'bad_request', {
      message: 'Expected a non-empty changeset array'
    });
  }

  var rootDef = hierarchy;
  var knex = rootDef.model.knex();
  var updatedIds = [];

  var trx = await knex.transaction();

  // Threaded onto every query in this save via .context(...) — lets a
  // model's own Objection lifecycle hooks (e.g. $afterInsert(queryContext))
  // know who made the request, without genericController needing to know
  // anything about what a specific model does with that. { user: req.user }
  // only (not the whole req) — keep this small and serializable-shaped.
  //
  // afterCommit: a hook that needs a side effect on ANOTHER connection (e.g.
  // a cross-DB write — see xeplr-bi's Company.$afterInsert granting the
  // creator access in the auth DB) must not run it inline: this trx hasn't
  // committed yet, so a later entry in the same changeset failing would roll
  // this row back while the other connection's write already landed —
  // orphaned data pointing at a record that no longer exists. Instead the
  // hook pushes a callback here; genericController drains it only once
  // trx.commit() has actually succeeded. genericController itself stays
  // generic — it never knows what a callback does, only that it's safe to
  // run now.
  var queryContext = req.user ? { user: req.user, afterCommit: [] } : { afterCommit: [] };

  try {
    for (var i = 0; i < changeSet.length; i++) {
      var ids = await processEntry(changeSet[i], rootDef, trx, null, queryContext);
      updatedIds = updatedIds.concat(ids);
    }

    await trx.commit();

    for (var c = 0; c < queryContext.afterCommit.length; c++) {
      try {
        await queryContext.afterCommit[c]();
      } catch (err) {
        if (req && req.log && req.log.error) req.log.error('afterCommit callback failed', { message: err.message, stack: err.stack });
        else console.error('[genericController] afterCommit callback failed:', err.message);
      }
    }

    respond(res, HTTP.OK, STATUS.UPDATED, 'updated', { updatedIds: updatedIds });
  } catch (err) {
    await trx.rollback();
    sendError(req, res, err);
  }
}

/**
 * Process a single changeset entry (recursive for children).
 * @param {object} entry      - The changeset row
 * @param {object} def        - Hierarchy definition { key, model, children, foreignKey }
 * @param {object} trx        - Knex transaction
 * @param {string} [parentId] - Parent record ID (set automatically for children)
 * @param {object} [queryContext] - Passed to .context(...) on every query — see save()
 */
async function processEntry(entry, def, trx, parentId, queryContext) {
  var Model = def.model;
  var children = def.children || [];
  var ids = [];
  queryContext = queryContext || {};

  // ── SOFT DELETE ──
  if (entry.deleted === true) {
    await Model.query(trx).context(queryContext).findById(entry.id).patch({ isActive: false });
    ids.push(entry.id);
    return ids;
  }

  // Separate own fields from child arrays
  var ownFields = {};
  var childData = {};
  var keys = Object.keys(entry);

  for (var k = 0; k < keys.length; k++) {
    var key = keys[k];
    if (key === 'deleted') continue;
    if (SERVER_FIELDS.indexOf(key) !== -1) continue;

    var childDef = findChildDef(children, key);
    if (childDef) {
      childData[key] = entry[key];
    } else {
      ownFields[key] = entry[key];
    }
  }

  // Auto-set foreign key if this is a child record
  if (def.foreignKey && parentId) {
    ownFields[def.foreignKey] = parentId;
  }

  var recordId = ownFields.id;

  // ── INSERT (no id provided) ──
  if (!recordId) {
    recordId = generateId();
    ownFields.id = recordId;
    await Model.query(trx).context(queryContext).insert(ownFields);
    ids.push(recordId);
  } else {
    // ── UPSERT (id provided): patch if exists, else insert with given id ──
    var existing = await Model.query(trx).findById(recordId);
    if (existing) {
      var patchFields = Object.assign({}, ownFields);
      delete patchFields.id;
      if (Object.keys(patchFields).length > 0) {
        await Model.query(trx).context(queryContext).findById(recordId).patch(patchFields);
      }
      ids.push(recordId);
    } else {
      await Model.query(trx).context(queryContext).insert(ownFields);
      ids.push(recordId);
    }
  }

  // ── Process children recursively ──
  for (var c = 0; c < children.length; c++) {
    var cDef = children[c];
    var childEntries = childData[cDef.key];
    if (!childEntries || !Array.isArray(childEntries)) continue;

    for (var j = 0; j < childEntries.length; j++) {
      var childIds = await processEntry(childEntries[j], cDef, trx, recordId, queryContext);
      ids = ids.concat(childIds);
    }
  }

  return ids;
}

function findChildDef(children, key) {
  for (var i = 0; i < children.length; i++) {
    if (children[i].key === key) return children[i];
  }
  return null;
}

/**
 * Delete handler — soft delete by ids.
 */
async function deleteByIds(req, res, Model) {
  var ids = req.body.ids;

  if (!Array.isArray(ids) || ids.length === 0) {
    return respond(res, HTTP.BAD_REQUEST, STATUS.BAD_REQUEST, 'bad_request', {
      message: 'Expected a non-empty ids array'
    });
  }

  try {
    await Model.query().whereIn('id', ids).patch({ isActive: false });
    respond(res, HTTP.OK, STATUS.DELETED, 'deleted', { updatedIds: ids });
  } catch (err) {
    sendError(req, res, err);
  }
}

/**
 * Get by ID — single record with eager children.
 */
async function getById(req, res, Model, graph) {
  try {
    var query = Model.query().findById(req.params.id);
    if (graph) {
      query = query.withGraphFetched(graph);
    }
    var record = await query;

    if (!record) {
      return respond(res, HTTP.NOT_FOUND, STATUS.NOT_FOUND, 'not_found');
    }

    respond(res, HTTP.OK, STATUS.SUCCESS, 'success', { dataArray: [record] });
  } catch (err) {
    sendError(req, res, err);
  }
}

/**
 * List — paginated, with optional eager graph.
 *
 * Query params:
 *   ?page=1&limit=50    — pagination (default: page 1, limit 50)
 *   ?limit=0            — no pagination, return all (use carefully)
 *
 * Response includes pagination metadata in dataArray wrapper:
 *   { dataArray: [...], pagination: { page, limit, total, totalPages } }
 */
async function list(req, res, Model, graph, options) {
  var stopper = null;
  try {
    var page = parseInt(req.query.page) || 1;
    var limit = req.query.limit !== undefined ? parseInt(req.query.limit) : 50;

    stopper = await stoppable(req, res, knexOf(Model), (options && options.timeoutMs) || LIST_TIMEOUT_MS);

    var query = Model.query().context({ onBuild: stopper.onBuild });
    if (graph) {
      query = query.withGraphFetched(graph);
    }

    // limit=0 means no pagination (return all)
    if (limit > 0) {
      var countResult = await Model.query().context({ onBuild: stopper.onBuild }).count('* as total').first();
      var total = countResult.total || 0;
      var totalPages = Math.ceil(total / limit);
      var offset = (page - 1) * limit;

      query = query.limit(limit).offset(offset);
      var records = await query;

      respond(res, HTTP.OK, STATUS.SUCCESS, 'success', {
        dataArray: records,
        pagination: { page: page, limit: limit, total: total, totalPages: totalPages }
      });
    } else {
      var records = await query;
      respond(res, HTTP.OK, STATUS.SUCCESS, 'success', { dataArray: records });
    }
  } catch (err) {
    // The person left: nobody is waiting for an answer, and the socket is gone.
    if (stopper && stopper.stopped()) return;
    sendError(req, res, err);
  } finally {
    if (stopper) await stopper.release();
  }
}

/** Default time limit for a list's queries, in the database and on our side. */
var LIST_TIMEOUT_MS = 30000;

/**
 * Run a request's queries so they can be stopped — and stopping reaches the
 * database (workspace rule "No query runs that nobody needs").
 *
 * One pooled connection is held for the request, so there is exactly one
 * backend to cancel:
 *   - the person leaves (the response closes before it was sent) →
 *     `client.cancelQuery(conn)` — Postgres `pg_cancel_backend`, MySQL `KILL QUERY`;
 *   - a time limit INSIDE the database (Postgres `statement_timeout`, set on
 *     this connection and reset before it goes back to the pool), so a query
 *     cannot outlive the process that asked for it;
 *   - and knex's own `.timeout(ms, { cancel: true })` on every query, the
 *     limit for dialects without a session setting.
 *
 * `onBuild` goes into an Objection query context, so withGraphFetched's child
 * queries run on the same connection with the same limit.
 */
/**
 * The knex a list reads through. `Model` is an Objection model, or any object
 * whose query() returns an Objection query builder — a caller narrowing the
 * rows (BI's company list: `{ query: () => Company.query().whereIn(...) }`)
 * has no knex() of its own, so it is asked of the builder's model class.
 */
function knexOf(Model) {
  if (typeof Model.knex === 'function') return Model.knex();
  var builder = Model.query();
  return builder.modelClass().knex();
}

async function stoppable(req, res, knex, timeoutMs) {
  var client = knex.client;
  var conn = await client.acquireConnection();
  var pg = /^(pg|postgres)/.test(client.dialect || client.config.client || '');
  var stopped = false;
  var released = false;
  var cancelling = null;

  if (pg) await conn.query('SET statement_timeout = ' + Math.max(1, Math.floor(timeoutMs)));

  function onClose() {
    if (res.writableFinished || released) return;
    stopped = true;
    try {
      cancelling = Promise.resolve(client.cancelQuery(conn)).catch(function () {});
    } catch (e) { /* dialect cannot cancel; the time limit still ends it */ }
  }
  res.on('close', onClose);
  // They may have left already, while this waited for a connection: the
  // close came before anyone listened, and would never be heard.
  if (res.destroyed || (req.socket && req.socket.destroyed)) onClose();

  return {
    stopped: function () { return stopped; },
    onBuild: function (builder) {
      builder.onBuildKnex(function (kb) {
        // The person left BEFORE this query was sent (the handler was still on
        // an earlier step): the cancel found nothing running, so nothing
        // would stop this one. It is refused here and never reaches the database.
        if (stopped) {
          var e = new Error('The request was stopped: nobody is waiting for it');
          e.code = 'REQUEST_STOPPED';
          throw e;
        }
        return kb.connection(conn);
      });
      builder.timeout(timeoutMs, { cancel: true });
    },
    release: async function () {
      if (released) return;
      released = true;
      res.removeListener('close', onClose);
      // A cancel that was sent travels on a connection of its own and can
      // land AFTER the query it was for has ended. Back in the pool, this
      // connection would be running the next request's query by then, and
      // that is what it would cancel ("canceling statement due to user
      // request" on a request nobody stopped). So wait until it has been
      // delivered before anything else runs here: the RESET below then either
      // runs clean, or is what the late cancel stops — and the connection is
      // retired, never reused.
      if (cancelling) await cancelling;
      try {
        if (pg) await conn.query('RESET statement_timeout');
      } catch (e) {
        // A connection that cannot reset is not handed to the next request:
        // knex's pool validation discards a connection marked disposed.
        conn.__knex__disposed = e;
      }
      await client.releaseConnection(conn);
    }
  };
}

module.exports = {
  SERVER_FIELDS: SERVER_FIELDS, save, deleteByIds, getById, list, sendError, stoppable, LIST_TIMEOUT_MS };

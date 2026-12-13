/**
 * Wirestring.js: worker (phase 1)
 * ===============================
 *
 * No Durable Objects. One D1 database. Paste this file, bind the database,
 * deploy. Tables are created automatically on the first request.
 *
 * SETUP (Cloudflare dashboard, no CLI)
 *
 *   1. Workers & Pages -> Create -> Worker -> name it -> Deploy.
 *
 *   2. Storage & Databases -> D1 SQL Database -> Create database
 *      Name it anything, for example: wirestring
 *
 *   3. Back in your Worker: Settings -> Bindings -> Add -> D1 database
 *        Variable name: WIRESTRING_DB
 *        D1 database:   the one from step 2
 *
 *   4. Settings -> Variables and Secrets -> Add (Text)
 *        ALLOWED_ORIGINS = https://crosmakesgames.github.io
 *      Use "*" while you are experimenting, then lock it down.
 *
 *   5. "Edit code" -> select everything -> paste this ENTIRE file -> Deploy.
 *
 *   6. Open https://<your-worker>.workers.dev/health
 *      Expect "databaseBound": true
 *
 * ENDPOINTS
 *   GET  /health  -> config check
 *   GET  /poll    -> events since a sequence number (holds open for new ones)
 *   POST /send    -> chat, rooms, globals
 *
 * WHY A DATABASE AND NOT JUST MEMORY
 *   A Worker has no memory between requests. Two players in the same room are
 *   handled by two separate invocations that cannot see each other, so the
 *   shared state has to live somewhere both can reach. That is what the D1
 *   database is for. No Durable Object, no WebSocket server, no extra service.
 */

const VERSION = '0.3.1';

const MAX_TEXT = 4000;
const MAX_KEY = 64;
const MAX_NAME = 32;
const MAX_WAIT = 15000;
const EVENT_KEEP = 400;
const EVENT_PAGE = 300;   // most events one poll will hand back
const EVENT_TAIL = 50;    // what a brand new client gets instead of the whole log

const PRESENCE_TTL = 35000;
const PRESENCE_REFRESH = 10000;

const CORS_METHODS = 'GET, POST, OPTIONS';
const CORS_HEADERS = 'content-type';

/* ------------------------------- helpers ------------------------------- */

function jsonResponse(body, status, cors) {
  return new Response(JSON.stringify(body, null, 2), {
    status: status || 200,
    headers: Object.assign({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }, cors || {})
  });
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function cleanName(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max || MAX_NAME);
}

function cleanKey(value) {
  return cleanName(value, MAX_KEY);
}

function clampInt(value, min, max, fallback) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

/* ------------------------------- origins ------------------------------- */

function normalizeOrigin(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/\/+$/, '');
  if (!raw) return '';
  if (raw === 'null') return 'null';
  if (raw.indexOf('*') !== -1) return raw;
  // tolerate "https://site.github.io/wirestringjs/" and "site.github.io"
  const withScheme = raw.indexOf('://') === -1 ? 'https://' + raw : raw;
  try {
    return new URL(withScheme).origin;
  } catch (err) {
    return raw;
  }
}

/**
 * No ALLOWED_ORIGINS variable, an empty one, or '*' means the worker accepts
 * any host. Set it to a comma separated list to lock the worker to those hosts.
 */
function parseAllowList(env) {
  const raw = env && env.ALLOWED_ORIGINS != null ? String(env.ALLOWED_ORIGINS) : '*';
  const parts = raw.split(',').map(normalizeOrigin).filter(Boolean);
  if (parts.length === 0 || parts.indexOf('*') >= 0) return null;
  return parts;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesOrigin(pattern, origin) {
  if (pattern === origin) return true;
  if (pattern.indexOf('*') === -1) return false;
  const rx = new RegExp('^' + pattern.split('*').map(escapeRegex).join('.*') + '$');
  return rx.test(origin);
}

function originAllowed(allowList, origin) {
  if (allowList === null) return true;
  if (!origin) return false;
  const normalized = normalizeOrigin(origin);
  return allowList.some(function (pattern) { return matchesOrigin(pattern, normalized); });
}

function corsHeaders(allowList, origin) {
  const base = {
    'access-control-allow-methods': CORS_METHODS,
    'access-control-allow-headers': CORS_HEADERS,
    'access-control-max-age': '86400',
    'vary': 'Origin'
  };
  if (allowList === null) {
    return Object.assign({}, base, { 'access-control-allow-origin': '*' });
  }
  if (origin && originAllowed(allowList, origin)) {
    return Object.assign({}, base, { 'access-control-allow-origin': origin });
  }
  return base;
}

/* -------------------------------- schema ------------------------------- */

let schemaReady = false;
let pruneTick = 0;

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS ws_events (' +
      'seq INTEGER PRIMARY KEY AUTOINCREMENT, ' +
      'type TEXT NOT NULL, ' +
      'room TEXT, ' +
      'data TEXT NOT NULL, ' +
      'at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS ws_globals (' +
      'name TEXT PRIMARY KEY, ' +
      'value TEXT NOT NULL, ' +
      'at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS ws_rooms (' +
      'name TEXT PRIMARY KEY, ' +
      'at INTEGER NOT NULL, ' +
      'created_by TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS ws_presence (' +
      'client_id TEXT PRIMARY KEY, ' +
      'name TEXT, ' +
      'room TEXT, ' +
      'at INTEGER NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS ws_events_room_seq ON ws_events (room, seq)')
  ]);
  schemaReady = true;
}

/* ------------------------------- events -------------------------------- */

function hydrateEvent(row) {
  let payload = {};
  try { payload = JSON.parse(row.data) || {}; } catch (err) { payload = {}; }
  return Object.assign({}, payload, {
    seq: row.seq,
    type: row.type,
    at: row.at,
    room: row.room || null
  });
}

async function insertEvent(db, type, room, payload) {
  const at = Date.now();
  const data = JSON.stringify(payload || {});
  const result = await db
    .prepare('INSERT INTO ws_events (type, room, data, at) VALUES (?, ?, ?, ?)')
    .bind(type, room || null, data, at)
    .run();

  pruneTick += 1;
  if (pruneTick % 25 === 0) {
    db.prepare('DELETE FROM ws_events WHERE seq <= (SELECT COALESCE(MAX(seq), 0) FROM ws_events) - ?')
      .bind(EVENT_KEEP)
      .run()
      .catch(function () { /* pruning is best effort */ });
  }

  const seq = result && result.meta ? result.meta.last_row_id : null;
  const event = Object.assign({}, payload || {}, { seq: seq, type: type, at: at });
  if (room) event.room = room;
  return event;
}

async function readEvents(db, since, room, limit) {
  const cap = limit || EVENT_PAGE;
  const sql = room
    ? 'SELECT seq, type, room, data, at FROM ws_events WHERE seq > ? AND (room = ? OR room IS NULL) ORDER BY seq ASC LIMIT ' + cap
    : 'SELECT seq, type, room, data, at FROM ws_events WHERE seq > ? ORDER BY seq ASC LIMIT ' + cap;
  const statement = room ? db.prepare(sql).bind(since, room) : db.prepare(sql).bind(since);
  const result = await statement.all();
  return (result.results || []).map(hydrateEvent);
}

/**
 * A client with no cursor wants the recent past, not the entire log, and it
 * wants to be told where the present is. Handing it a tail plus the head seq
 * means it starts at the head and never skips anything afterwards.
 */
async function readTailEvents(db, room, limit) {
  const cap = limit || EVENT_TAIL;
  const sql = room
    ? 'SELECT seq, type, room, data, at FROM ws_events WHERE room = ? OR room IS NULL ORDER BY seq DESC LIMIT ' + cap
    : 'SELECT seq, type, room, data, at FROM ws_events ORDER BY seq DESC LIMIT ' + cap;
  const statement = room ? db.prepare(sql).bind(room) : db.prepare(sql);
  const result = await statement.all();
  return (result.results || []).map(hydrateEvent).reverse();
}

/** Oldest seq still in the log for this scope. Below it, history is gone. */
async function oldestSeq(db, room) {
  const row = room
    ? await db.prepare('SELECT COALESCE(MIN(seq), 0) AS m FROM ws_events WHERE room = ? OR room IS NULL').bind(room).first()
    : await db.prepare('SELECT COALESCE(MIN(seq), 0) AS m FROM ws_events').first();
  return (row && row.m) || 0;
}

async function latestSeq(db, room) {
  const row = room
    ? await db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ws_events WHERE room = ? OR room IS NULL').bind(room).first()
    : await db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ws_events').first();
  return (row && row.m) || 0;
}

/** Hold the request open until something relevant happens, or time runs out. */
async function waitForEvents(db, since, room, waitMs) {
  if (waitMs <= 0) return;
  if (await latestSeq(db, room) > since) return;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(300);
    if (await latestSeq(db, room) > since) return;
  }
}

/* ------------------------------- globals ------------------------------- */

async function readGlobals(db) {
  const result = await db.prepare('SELECT name, value FROM ws_globals').all();
  const out = {};
  (result.results || []).forEach(function (row) {
    try { out[row.name] = JSON.parse(row.value); } catch (err) { out[row.name] = row.value; }
  });
  return out;
}

async function writeGlobal(db, name, value) {
  await db
    .prepare('INSERT INTO ws_globals (name, value, at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(name) DO UPDATE SET value = excluded.value, at = excluded.at')
    .bind(name, JSON.stringify(value === undefined ? null : value), Date.now())
    .run();
}

/* ---------------------------- rooms, presence -------------------------- */

async function ensureRoom(db, room, clientId) {
  await db
    .prepare('INSERT INTO ws_rooms (name, at, created_by) VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING')
    .bind(room, Date.now(), clientId || null)
    .run();
}

async function readRooms(db) {
  const result = await db.prepare('SELECT name, at FROM ws_rooms ORDER BY name').all();
  return result.results || [];
}

async function readPresence(db) {
  const result = await db
    .prepare('SELECT client_id, name, room, at FROM ws_presence WHERE at > ?')
    .bind(Date.now() - PRESENCE_TTL)
    .all();
  return result.results || [];
}

async function touchPresence(db, clientId, name, room) {
  if (!clientId) return;
  const now = Date.now();
  const existing = await db
    .prepare('SELECT at, room FROM ws_presence WHERE client_id = ?')
    .bind(clientId)
    .first();

  const sameRoom = (existing ? existing.room || null : null) === (room || null);
  if (existing && sameRoom && now - existing.at < PRESENCE_REFRESH) return;

  await db
    .prepare('INSERT INTO ws_presence (client_id, name, room, at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(client_id) DO UPDATE SET name = excluded.name, room = excluded.room, at = excluded.at')
    .bind(clientId, name || clientId, room || null, now)
    .run();

  if (!existing) {
    db.prepare('DELETE FROM ws_presence WHERE at < ?')
      .bind(now - PRESENCE_TTL * 4)
      .run()
      .catch(function () { /* best effort */ });
  }
}

function memberList(presence, room) {
  return presence
    .filter(function (row) { return !room || row.room === room; })
    .map(function (row) {
      return {
        clientId: row.client_id,
        name: row.name || row.client_id,
        room: row.room || null,
        transport: 'poll'
      };
    });
}

/* -------------------------------- routes ------------------------------- */

async function handlePoll(db, url, cors) {
  const since = clampInt(url.searchParams.get('since'), 0, Number.MAX_SAFE_INTEGER, 0);
  const waitMs = clampInt(url.searchParams.get('wait'), 0, MAX_WAIT, 0);
  const room = cleanName(url.searchParams.get('room'));
  const clientId = cleanName(url.searchParams.get('client'), MAX_KEY);
  const name = cleanName(url.searchParams.get('name')) || (clientId ? 'guest-' + clientId.slice(-4) : 'guest');

  await touchPresence(db, clientId, name, room);
  if (waitMs > 0 && since > 0) await waitForEvents(db, since, room, waitMs);

  const latest = await latestSeq(db, null);
  let events;
  let seq;
  let more = false;
  let dropped = false;

  if (since <= 0) {
    // no cursor: recent tail, and stand at the head
    events = await readTailEvents(db, room, EVENT_TAIL);
    seq = latest;
  } else {
    events = await readEvents(db, since, room, EVENT_PAGE);
    // where this response actually got to, NOT where the world got to: the
    // difference is exactly the events that used to be skipped
    seq = events.length ? events[events.length - 1].seq : since;
    more = events.length >= EVENT_PAGE;
    if (events.length) {
      const floor = await oldestSeq(db, room);
      // the client asked from below the oldest surviving event: the log was
      // pruned past its cursor and those events are gone for good
      dropped = floor > since + 1;
    }
  }

  const globals = await readGlobals(db);
  const presence = await readPresence(db);
  const rooms = await readRooms(db);

  return jsonResponse({
    ok: true,
    version: VERSION,
    seq: seq,
    latest: latest,
    more: more,
    dropped: dropped,
    you: clientId ? { clientId: clientId, name: name, room: room || null } : null,
    events: events,
    globals: globals,
    rooms: rooms.map(function (row) { return { name: row.name, createdAt: row.at }; }),
    members: memberList(presence, room || null)
  }, 200, cors);
}

async function handleSend(db, request, url, cors) {
  if (request.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405, cors);
  }

  let message = null;
  try { message = await request.json(); } catch (err) { message = null; }
  if (!message || typeof message !== 'object') {
    return jsonResponse({ ok: false, error: 'bad_json' }, 400, cors);
  }

  const verb = String(message.t || message.type || '');
  const clientId = cleanName(message.client || url.searchParams.get('client'), MAX_KEY) || 'anon';
  const name = cleanName(message.name || url.searchParams.get('name')) || clientId;
  const fallbackRoom = cleanName(message.room || url.searchParams.get('room'));

  switch (verb) {
    case 'ping':
      return jsonResponse({ ok: true, pong: true }, 200, cors);

    case 'join':
    case 'create': {
      const room = cleanName(message.room) || fallbackRoom;
      if (!room) return jsonResponse({ ok: false, error: 'missing_room' }, 400, cors);
      await ensureRoom(db, room, clientId);
      await touchPresence(db, clientId, name, room);
      await insertEvent(db, 'system', room, { text: name + ' joined #' + room });
      return jsonResponse({ ok: true, joined: room }, 200, cors);
    }

    case 'leave': {
      const room = cleanName(message.room) || fallbackRoom;
      if (!room) return jsonResponse({ ok: false, error: 'missing_room' }, 400, cors);
      await touchPresence(db, clientId, name, null);
      await insertEvent(db, 'system', room, { text: name + ' left #' + room });
      return jsonResponse({ ok: true, left: room }, 200, cors);
    }

    case 'chat': {
      const text = String(message.text == null ? '' : message.text).slice(0, MAX_TEXT);
      if (!text.trim()) return jsonResponse({ ok: false, error: 'empty_message' }, 400, cors);
      const room = cleanName(message.room) || fallbackRoom;
      if (!room) return jsonResponse({ ok: false, error: 'missing_room' }, 400, cors);

      await ensureRoom(db, room, clientId);
      await touchPresence(db, clientId, name, room);

      const payload = { from: clientId, name: name, text: text };
      if (typeof message.nonce === 'string' && message.nonce) {
        payload.nonce = message.nonce.slice(0, 64);
      }
      const event = await insertEvent(db, 'chat', room, payload);
      return jsonResponse({ ok: true, seq: event.seq }, 200, cors);
    }

    case 'newGlobal': {
      const key = cleanKey(message.name);
      if (!key) return jsonResponse({ ok: false, error: 'missing_name' }, 400, cors);
      const existing = await db.prepare('SELECT value FROM ws_globals WHERE name = ?').bind(key).first();
      if (existing) {
        let value = null;
        try { value = JSON.parse(existing.value); } catch (err) { value = existing.value; }
        return jsonResponse({ ok: true, name: key, value: value, created: false }, 200, cors);
      }
      await writeGlobal(db, key, message.value);
      await insertEvent(db, 'global', null, { name: key, value: message.value, from: clientId, created: true });
      return jsonResponse({ ok: true, name: key, value: message.value, created: true }, 200, cors);
    }

    case 'setGlobal': {
      const key = cleanKey(message.name);
      if (!key) return jsonResponse({ ok: false, error: 'missing_name' }, 400, cors);
      const existing = await db.prepare('SELECT value FROM ws_globals WHERE name = ?').bind(key).first();
      await writeGlobal(db, key, message.value);
      await insertEvent(db, 'global', null, { name: key, value: message.value, from: clientId, created: !existing });
      return jsonResponse({ ok: true, name: key, value: message.value }, 200, cors);
    }

    case 'deleteGlobal': {
      const key = cleanKey(message.name);
      if (!key) return jsonResponse({ ok: false, error: 'missing_name' }, 400, cors);
      await db.prepare('DELETE FROM ws_globals WHERE name = ?').bind(key).run();
      await insertEvent(db, 'global:delete', null, { name: key, from: clientId });
      return jsonResponse({ ok: true, name: key, deleted: true }, 200, cors);
    }

    case 'getGlobal': {
      const key = cleanKey(message.name);
      if (!key) return jsonResponse({ ok: false, error: 'missing_name' }, 400, cors);
      const row = await db.prepare('SELECT value FROM ws_globals WHERE name = ?').bind(key).first();
      let value = null;
      if (row) { try { value = JSON.parse(row.value); } catch (err) { value = row.value; } }
      return jsonResponse({ ok: true, name: key, value: value, exists: Boolean(row) }, 200, cors);
    }

    case 'globals': {
      const globals = await readGlobals(db);
      return jsonResponse({ ok: true, globals: globals }, 200, cors);
    }

    default:
      return jsonResponse({ ok: false, error: 'unknown_type', t: verb }, 400, cors);
  }
}

/* -------------------------------- entry -------------------------------- */

function describeError(err) {
  if (!err) return { name: 'Error', message: 'unknown error', cause: null };
  const cause = err.cause ? String(err.cause.message || err.cause) : null;
  return {
    name: String(err.name || 'Error'),
    message: String(err.message || err),
    cause: cause
  };
}

/**
 * Ask the database to do each kind of thing the worker needs, one at a time, and
 * report what happened. When a page cannot connect this says which call is at
 * fault instead of leaving a bare 500 with no explanation.
 * Everything here touches a throwaway table, never your rooms or messages.
 */
async function deepCheck(db) {
  // what the binding actually offers. every probe here is guarded: a binding
  // that throws on prepare must be reported, not allowed to escape
  const report = {
    binding: (function () {
      const info = { ok: false, result: '' };
      try {
        const stmt = db && typeof db.prepare === 'function' ? db.prepare('SELECT 1') : null;
        info.result = 'prepare=' + typeof (db && db.prepare) +
          ' batch=' + typeof (db && db.batch) +
          ' exec=' + typeof (db && db.exec) +
          ' all=' + typeof (stmt && stmt.all) +
          ' first=' + typeof (stmt && stmt.first) +
          ' run=' + typeof (stmt && stmt.run);
        info.ok = true;
      } catch (err) {
        info.result = 'prepare threw: ' + String((err && err.message) || err);
      }
      return info;
    })()
  };

  const step = async function (label, fn) {
    try {
      report[label] = { ok: true, result: await fn() };
    } catch (err) {
      report[label] = Object.assign({ ok: false }, describeError(err));
    }
  };

  await step('exec_probe', async function () {
    if (typeof db.exec !== 'function') return 'exec is not available';
    await db.exec('CREATE TABLE IF NOT EXISTS ws_probe (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)');
    return 'exec ran';
  });

  await step('create_table', async function () {
    await db.batch([
      db.prepare('CREATE TABLE IF NOT EXISTS ws_probe (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)')
    ]);
    return 'ws_probe ready';
  });

  await step('write_run', async function () {
    const result = await db.prepare('INSERT INTO ws_probe (id, at) VALUES (?, ?)').bind(1, Date.now()).run();
    return result && result.meta ? 'wrote row ' + result.meta.last_row_id : 'wrote row';
  });

  await step('read_first', async function () {
    const row = await db.prepare('SELECT at FROM ws_probe WHERE id = ?').bind(1).first();
    return row ? 'found a row' : 'no row';
  });

  await step('read_all', async function () {
    const result = await db.prepare('SELECT id FROM ws_probe').all();
    return (result.results || []).length + ' rows';
  });

  await step('delete_run', async function () {
    await db.prepare('DELETE FROM ws_probe WHERE id = ?').bind(1).run();
    return 'cleaned up';
  });

  await step('read_events', async function () {
    const result = await db.prepare('SELECT seq FROM ws_events ORDER BY seq DESC LIMIT 3').all();
    return (result.results || []).length + ' rows';
  });

  await step('read_globals', async function () {
    const result = await db.prepare('SELECT name FROM ws_globals').all();
    return (result.results || []).length + ' rows';
  });

  await step('read_presence', async function () {
    const result = await db.prepare('SELECT client_id FROM ws_presence LIMIT 3').all();
    return (result.results || []).length + ' rows';
  });

  await step('read_rooms', async function () {
    const result = await db.prepare('SELECT name FROM ws_rooms LIMIT 3').all();
    return (result.results || []).length + ' rows';
  });

  return report;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowList = parseAllowList(env);
    const origin = request.headers.get('Origin');
    const cors = corsHeaders(allowList, origin);
    // refusals and errors carry an open CORS header on purpose: the page has to
    // be able to read the reason, and these responses hold no data
    const readableCors = Object.assign({}, cors, { 'access-control-allow-origin': '*' });

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const db = env && env.WIRESTRING_DB;

    if (url.pathname === '/' || url.pathname === '/health') {
      // always readable from anywhere: this is how a page finds out why it was
      // refused, so it must not itself be blocked by the origin lock
      const payload = {
        ok: true,
        service: 'wirestring',
        version: VERSION,
        backend: 'd1',
        databaseBound: Boolean(db),
        transports: ['poll'],
        originLocked: allowList !== null,
        originMode: allowList === null ? 'open' : 'locked',
        allowedOrigins: allowList,
        originSeen: origin === null ? null : origin,
        originAllowed: originAllowed(allowList, origin)
      };
      if (url.searchParams.get('deep') === '1') {
        payload.deep = db
          ? await deepCheck(db)
          : { binding: { ok: false, message: 'no WIRESTRING_DB binding' } };
      }
      return jsonResponse(payload, 200, corsHeaders(null, origin));
    }

    // Anything below can throw: a statement the database refuses, a missing
    // table, a binding that is not what it claims. Uncaught, the runtime answers
    // with a bare 1101 page carrying no CORS header, so the page cannot even
    // read why it failed. That must never happen again.
    try {
      if (!originAllowed(allowList, origin)) {
        if (!origin) {
          return jsonResponse({
            ok: false,
            error: 'missing_origin',
            hint: 'This worker is locked to specific origins and this request had no Origin header. ' +
              'A page opened with file:// sends Origin: null, so add "null" to ALLOWED_ORIGINS, ' +
              'or use "*" while experimenting.'
          }, 403, readableCors);
        }
        return jsonResponse({
          ok: false,
          error: 'origin_not_allowed',
          origin: origin,
          allowedOrigins: allowList,
          hint: 'Add this exact origin to ALLOWED_ORIGINS in the worker settings. ' +
            'Open /health to see the origin this page is sending.'
        }, 403, readableCors);
      }

      if (!db) {
        return jsonResponse({
          ok: false,
          error: 'missing_database_binding',
          hint: 'Create a D1 database, then add a binding named WIRESTRING_DB pointing at it ' +
            '(Worker -> Settings -> Bindings -> Add -> D1 database).'
        }, 500, readableCors);
      }

      if (url.pathname === '/ws') {
        return jsonResponse({
          ok: false,
          error: 'websockets_not_available',
          hint: 'This worker uses HTTP polling, so connect without a WebSocket.'
        }, 426, cors);
      }

      if (url.pathname === '/poll' && request.method === 'GET') {
        await ensureSchema(db);
        return await handlePoll(db, url, cors);
      }

      if (url.pathname === '/send') {
        await ensureSchema(db);
        return await handleSend(db, request, url, cors);
      }

      return jsonResponse({ ok: false, error: 'not_found', path: url.pathname }, 404, cors);
    } catch (err) {
      const detail = describeError(err);
      return jsonResponse({
        ok: false,
        error: 'worker_exception',
        name: detail.name,
        message: detail.message,
        cause: detail.cause,
        path: url.pathname,
        hint: 'Open /health?deep=1 on this worker to see which database call fails.'
      }, 500, readableCors);
    }
  }
};

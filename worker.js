/**
 * Wirestring.js: worker (v0.4.1)
 * ==============================
 *
 * No Durable Objects. One D1 database. Paste this file, bind the database,
 * deploy. Tables are created automatically on the first request.
 *
 * Every deployment of this file is one "server". The frontend can talk to as
 * many servers as you can deploy, which is how you stack the free daily
 * allowance across several Cloudflare accounts.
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
 *   7. Repeat 1-6 on another Cloudflare account for every extra server.
 *      Give each one a SERVER_NAME so the page can tell them apart.
 *
 * OPTIONAL VARIABLES (Settings -> Variables and Secrets)
 *   SERVER_NAME    a label for this server, e.g. eu-west. Shown in /health and
 *                  handed to the page, which is handy in a server picker.
 *   POLL_HOLD_MS   how long a poll may be held open, 1000-30000 (default 20000).
 *                  Higher = fewer requests per player = more games per day.
 *   EVENT_KEEP     how many events to keep in the log (default 0 = keep all).
 *                  A non-zero value deletes older rows, and every deleted row
 *                  is a row written, so it costs a third of your write budget.
 *
 *   The online member list is off unless the page asks for it
 *   (connectWorker(url, { presence: true })), because every heartbeat is a
 *   row written.
 *
 * ENDPOINTS
 *   GET  /health  -> config check, server name, hold time
 *   GET  /poll    -> events since a sequence number (holds open for new ones)
 *   POST /send    -> chat, rooms, globals
 *
 * WHY A DATABASE AND NOT JUST MEMORY
 *   A Worker has no memory between requests. Two players in the same room are
 *   handled by two separate invocations that cannot see each other, so the
 *   shared state has to live somewhere both can reach. That is what the D1
 *   database is for. No Durable Object, no WebSocket server, no extra service.
 *
 * WHAT COSTS WHAT (free plan, per account, resets 00:00 UTC)
 *   100,000 Worker requests / day
 *   100,000 D1 rows written / day
 *   5,000,000 D1 rows read / day
 *
 *   A turn in a game is one /send from one player, which writes the state row
 *   and one notification row (plus the index entry on the notification): three
 *   rows written. Polls are the bigger cost, because every connected player
 *   keeps one held request in flight. At the default 20 second hold that is
 *   three requests per player per minute. See README for the estimate table.
 */

const VERSION = '0.4.1';
const SCHEMA_VERSION = 2;

const MAX_TEXT = 4000;
const MAX_KEY = 64;
const MAX_NAME = 32;
const MAX_WAIT = 30000;        // longest a poll may be held open
const HOLD_FAST_MS = 250;      // while a game is live, keep delivery snappy
const HOLD_FAST_FOR = 1500;
const HOLD_SLOW_MS = 1500;     // once quiet, stop paying for checks
const EVENT_PAGE = 300;        // most events one poll will hand back
const EVENT_TAIL = 50;         // what a brand new client gets instead of the log

const PRESENCE_TTL = 35000;
const PRESENCE_REFRESH = 10000;

const CORS_METHODS = 'GET, POST, OPTIONS';
const CORS_HEADERS = 'content-type';

/* ------------------------------- helpers ------------------------------- */

/**
 * What kind of wall did we hit? A daily allowance and a burst of traffic are
 * different things: one needs a message and a wait until midnight UTC, the other
 * clears itself in seconds. Both must reach the page with enough detail that a
 * developer can write their own full message around it.
 */
function classifyFailure(err) {
  const message = String((err && err.message) || err || 'unknown error');
  const lower = message.toLowerCase();

  const quota = lower.match(/exceeded .*?daily (row read|row write|rows read|rows written) limit/);
  if (quota) {
    const writes = /writ/.test(quota[1]);
    return {
      kind: 'quota',
      reason: writes ? 'row_writes' : 'row_reads',
      message: message,
      retryAt: nextMidnightUtc(),
      retryIn: Math.max(1, Math.ceil((nextMidnightUtc() - Date.now()) / 1000))
    };
  }
  if (/exceeded .*?(storage|read limit|write limit)/.test(lower)) {
    return { kind: 'quota', reason: 'storage', message: message, retryAt: nextMidnightUtc() };
  }
  if (/overloaded|too many concurrent|too many requests|rate.?limit|429/.test(lower)) {
    return { kind: 'rate_limit', reason: 'rate_limit', message: message, retryAt: null };
  }
  return null;
}

/** The daily counters reset at 00:00 UTC. */
function nextMidnightUtc() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

function limitedResponse(info, cors) {
  const retryIn = info.retryAt
    ? Math.max(1, Math.ceil((info.retryAt - Date.now()) / 1000))
    : 30;
  const headers = Object.assign({ 'retry-after': String(retryIn) }, cors);
  return jsonResponse({
    ok: false,
    error: 'limited',
    kind: info.kind,
    reason: info.reason,
    message: info.message,
    retryAt: info.retryAt || null,
    retryIn: retryIn,
    version: VERSION
  }, info.kind === 'quota' ? 503 : 429, headers);
}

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

function intEnv(env, name, fallback, min, max) {
  const raw = env && env[name] != null ? String(env[name]).trim() : '';
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * One object per request describing this server. Everything that changes how
 * the worker behaves is here, so the handlers never read env directly.
 */
function readConfig(env) {
  return {
    server: cleanName(env && env.SERVER_NAME, 48) || 'server-1',
    holdMs: intEnv(env, 'POLL_HOLD_MS', 20000, 1000, MAX_WAIT),
    eventKeep: intEnv(env, 'EVENT_KEEP', 0, 0, 5000000)
  };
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

// keyed by database, not by module: a worker normally binds one database, but
// a cache that assumes that is a bug waiting for the second one
const readyDbs = new WeakSet();
const roomCache = new WeakMap();
let pruneTick = 0;
let presenceTick = 0;

/**
 * D1 counts a written row for every B-tree it touches. A TEXT PRIMARY KEY on an
 * ordinary table costs a second B-tree (the automatic index), and AUTOINCREMENT
 * costs a third (sqlite_sequence). WITHOUT ROWID and a plain INTEGER PRIMARY KEY
 * remove both, which is why a turn costs three rows written instead of six.
 */
async function ensureSchema(db) {
  if (readyDbs.has(db)) return;

  // One row read answers "is the schema already here?". The DDL below makes
  // SQLite read the schema table, and a cold isolate would pay that on every
  // request, which is most of what a six message session was spending.
  try {
    const marker = await db.prepare("SELECT value FROM ws_meta WHERE key = 'schema'").first();
    if (marker && Number(marker.value) >= SCHEMA_VERSION) {
      readyDbs.add(db);
      return;
    }
  } catch (err) {
    /* no ws_meta yet: a brand new database, so create it below */
  }

  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS ws_meta (' +
      'key TEXT PRIMARY KEY, ' +
      'value TEXT NOT NULL) WITHOUT ROWID'),
    db.prepare('CREATE TABLE IF NOT EXISTS ws_events (' +
      'seq INTEGER PRIMARY KEY, ' +
      'type TEXT NOT NULL, ' +
      'room TEXT, ' +
      'data TEXT NOT NULL, ' +
      'at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS ws_globals (' +
      'name TEXT PRIMARY KEY, ' +
      'value TEXT NOT NULL, ' +
      'at INTEGER NOT NULL) WITHOUT ROWID'),
    db.prepare('CREATE TABLE IF NOT EXISTS ws_rooms (' +
      'name TEXT PRIMARY KEY, ' +
      'at INTEGER NOT NULL, ' +
      'created_by TEXT) WITHOUT ROWID'),
    db.prepare('CREATE TABLE IF NOT EXISTS ws_presence (' +
      'client_id TEXT PRIMARY KEY, ' +
      'name TEXT, ' +
      'room TEXT, ' +
      'at INTEGER NOT NULL) WITHOUT ROWID'),
    // room scoped reads are the hot path: a poll must not scan past other
    // rooms to find its own events
    db.prepare('CREATE INDEX IF NOT EXISTS ws_events_room_seq ON ws_events (room, seq)')
  ]);
  await migrateLegacy(db);
  readyDbs.add(db);
}

/**
 * A database created by an older worker still has the rowid tables and the
 * AUTOINCREMENT counter. Rebuild them once, keeping the rows. Every rebuild is a
 * single batch, so a failure leaves the old table exactly as it was.
 */
async function migrateLegacy(db) {
  try {
    const marker = await db.prepare("SELECT value FROM ws_meta WHERE key = 'schema'").first();
    if (marker && Number(marker.value) >= SCHEMA_VERSION) return;

    await db.prepare('DROP INDEX IF EXISTS ws_presence_at').run().catch(function () {});

    const shapes = {
      ws_globals: 'name TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL',
      ws_rooms: 'name TEXT PRIMARY KEY, at INTEGER NOT NULL, created_by TEXT',
      ws_presence: 'client_id TEXT PRIMARY KEY, name TEXT, room TEXT, at INTEGER NOT NULL'
    };

    for (const table of Object.keys(shapes)) {
      const row = await db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .bind(table)
        .first();
      if (!row || !row.sql || /WITHOUT\s+ROWID/i.test(row.sql)) continue;
      await db.batch([
        db.prepare('ALTER TABLE ' + table + ' RENAME TO ' + table + '_legacy'),
        db.prepare('CREATE TABLE ' + table + ' (' + shapes[table] + ') WITHOUT ROWID'),
        db.prepare('INSERT INTO ' + table + ' SELECT * FROM ' + table + '_legacy'),
        db.prepare('DROP TABLE ' + table + '_legacy')
      ]);
    }

    // the event log is a rolling buffer, so an old AUTOINCREMENT log is simply
    // replaced rather than copied when it is large
    const events = await db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ws_events'")
      .first();
    if (events && events.sql && /AUTOINCREMENT/i.test(events.sql)) {
      const head = await db.prepare('SELECT seq FROM ws_events ORDER BY seq DESC LIMIT 1').first();
      const rows = (head && head.seq) || 0;
      if (rows > 5000) {
        await db.batch([
          db.prepare('DROP TABLE ws_events'),
          db.prepare('CREATE TABLE ws_events (seq INTEGER PRIMARY KEY, type TEXT NOT NULL, ' +
            'room TEXT, data TEXT NOT NULL, at INTEGER NOT NULL)'),
          db.prepare('CREATE INDEX IF NOT EXISTS ws_events_room_seq ON ws_events (room, seq)')
        ]);
      } else {
        await db.batch([
          db.prepare('ALTER TABLE ws_events RENAME TO ws_events_legacy'),
          db.prepare('CREATE TABLE ws_events (seq INTEGER PRIMARY KEY, type TEXT NOT NULL, ' +
            'room TEXT, data TEXT NOT NULL, at INTEGER NOT NULL)'),
          db.prepare('INSERT INTO ws_events (seq, type, room, data, at) ' +
            'SELECT seq, type, room, data, at FROM ws_events_legacy'),
          db.prepare('DROP TABLE ws_events_legacy'),
          db.prepare('CREATE INDEX IF NOT EXISTS ws_events_room_seq ON ws_events (room, seq)')
        ]);
      }
    }

    await db.prepare("INSERT INTO ws_meta (key, value) VALUES ('schema', ?) " +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .bind(String(SCHEMA_VERSION))
      .run();
  } catch (err) {
    // a migration is never allowed to break a request. the old table still
    // works, it just costs more writes.
    readyDbs.add(db);
  }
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

async function insertEvent(db, type, room, payload, config) {
  const at = Date.now();
  const data = JSON.stringify(payload || {});
  const result = await db
    .prepare('INSERT INTO ws_events (type, room, data, at) VALUES (?, ?, ?, ?)')
    .bind(type, room || null, data, at)
    .run();

  // Keeping the log bounded means deleting rows, and every deleted row is a row
  // written. Off by default: storage is the cheaper limit to spend.
  if (config && config.eventKeep > 0) {
    pruneTick += 1;
    if (pruneTick % 100 === 0) {
      await db
        .prepare('DELETE FROM ws_events WHERE seq <= ' +
          '(SELECT COALESCE(MAX(seq), 0) FROM ws_events) - ?')
        .bind(config.eventKeep)
        .run()
        .catch(function () { /* pruning is best effort */ });
    }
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
  const columns = 'SELECT seq, type, room, data, at FROM ws_events ';
  if (!room) {
    const result = await db.prepare(columns + 'ORDER BY seq DESC LIMIT ' + cap).all();
    return (result.results || []).map(hydrateEvent).reverse();
  }

  // Two bounded index seeks instead of one OR over the whole room. The OR plan
  // reads every event the room ever had and sorts them, just to show the last
  // few lines, which is a scan that grows with the log.
  const results = await db.batch([
    db.prepare(columns + 'WHERE room = ? ORDER BY seq DESC LIMIT ' + cap).bind(room),
    db.prepare(columns + 'WHERE room IS NULL ORDER BY seq DESC LIMIT ' + cap)
  ]);
  const merged = (results[0].results || []).concat(results[1].results || []);
  merged.sort(function (a, b) { return a.seq - b.seq; });
  return merged.slice(-cap).map(hydrateEvent);
}

/**
 * Oldest seq still in the log. Below it, history is gone.
 *
 * Deliberately NOT filtered by room. "room = ? OR room IS NULL" makes SQLite
 * plan a MULTI-INDEX OR, and that plan cannot use its min/max shortcut: it walks
 * every row of the room instead of reading one index entry. Measured on a
 * 400-row log, the filtered MIN looked at 400 rows and this one at 1. The floor
 * is a property of the log, not of a room, and one room per client means the
 * two move together.
 */
async function oldestSeq(db) {
  const row = await db.prepare('SELECT seq AS m FROM ws_events ORDER BY seq LIMIT 1').first();
  return (row && row.m) || 0;
}

/** The head of the log. seq is the rowid, so this reads one row. */
async function latestSeq(db) {
  const row = await db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ws_events').first();
  return (row && row.m) || 0;
}

/**
 * Is there anything past the cursor? Deliberately a LIMIT 1 that returns no row
 * when the answer is no, because an empty result costs no row reads: waiting for
 * news is then free, no matter how many people are waiting.
 */
async function hasNews(db, since, room) {
  const row = room
    ? await db.prepare('SELECT 1 AS hit FROM ws_events WHERE seq > ? AND (room = ? OR room IS NULL) LIMIT 1')
      .bind(since, room).first()
    : await db.prepare('SELECT 1 AS hit FROM ws_events WHERE seq > ? LIMIT 1')
      .bind(since).first();
  return Boolean(row);
}

/**
 * Hold the request open until something relevant happens, or time runs out.
 * Each check is a query that reads nothing while the room is quiet, so the
 * cadence is about how quickly people want to hear news, not about cost.
 */
async function waitForEvents(db, since, room, waitMs) {
  if (waitMs <= 0) return;
  if (await hasNews(db, since, room)) return;
  const start = Date.now();
  const deadline = start + waitMs;
  while (Date.now() < deadline) {
    const active = Date.now() - start < HOLD_FAST_FOR;
    const step = Math.min(
      active ? HOLD_FAST_MS : HOLD_SLOW_MS,
      Math.max(1, deadline - Date.now())
    );
    await sleep(step);
    if (await hasNews(db, since, room)) return;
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

function globalWrite(db, name, value, at) {
  return db
    .prepare('INSERT INTO ws_globals (name, value, at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(name) DO UPDATE SET value = excluded.value, at = excluded.at')
    .bind(name, JSON.stringify(value === undefined ? null : value), at);
}

function eventWrite(db, type, room, payload, at) {
  return db
    .prepare('INSERT INTO ws_events (type, room, data, at) VALUES (?, ?, ?, ?)')
    .bind(type, room || null, JSON.stringify(payload || {}), at);
}

/* ---------------------------- rooms, presence -------------------------- */

async function ensureRoom(db, room, clientId) {
  let known = roomCache.get(db);
  if (!known) {
    known = new Set();
    roomCache.set(db, known);
  }
  if (known.has(room)) return;
  await db
    .prepare('INSERT INTO ws_rooms (name, at, created_by) VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING')
    .bind(room, Date.now(), clientId || null)
    .run();
  if (known.size > 5000) known.clear();
  known.add(room);
}

async function readRooms(db) {
  const result = await db.prepare('SELECT name, at FROM ws_rooms ORDER BY name').all();
  return result.results || [];
}

async function readPresence(db, room) {
  const floor = Date.now() - PRESENCE_TTL;
  // scoped to one room when we know it: reading every player on the worker to
  // fill a two-seat table is exactly how a free allowance disappears
  const sql = room
    ? 'SELECT client_id, name, room, at FROM ws_presence WHERE at > ? AND (room = ? OR room IS NULL)'
    : 'SELECT client_id, name, room, at FROM ws_presence WHERE at > ?';
  const stmt = db.prepare(sql);
  const result = await (room ? stmt.bind(floor, room) : stmt.bind(floor)).all();
  return result.results || [];
}

async function touchPresence(db, clientId, name, room) {
  if (!clientId) return;
  const now = Date.now();
  await db
    .prepare('INSERT INTO ws_presence (client_id, name, room, at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(client_id) DO UPDATE SET name = excluded.name, room = excluded.room, at = excluded.at')
    .bind(clientId, name || clientId, room || null, now)
    .run();

  presenceTick += 1;
  if (presenceTick % 40 === 0) {
    await db.prepare('DELETE FROM ws_presence WHERE at < ?')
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

async function handlePoll(db, url, cors, config) {
  const since = clampInt(url.searchParams.get('since'), 0, Number.MAX_SAFE_INTEGER, 0);
  const waitMs = clampInt(url.searchParams.get('wait'), 0, config.holdMs, 0);
  const room = cleanName(url.searchParams.get('room'));
  const clientId = cleanName(url.searchParams.get('client'), MAX_KEY);
  const name = cleanName(url.searchParams.get('name')) || (clientId ? 'guest-' + clientId.slice(-4) : 'guest');

  // A poll is one cheap question: has anything happened since the cursor? An
  // empty answer reads no rows, so an idle connection costs nothing against the
  // daily allowance, no matter how long it stays open.
  const wantTouch = url.searchParams.get('touch') === '1';
  const wantMembers = url.searchParams.get('members') === '1';

  // presence is a heartbeat, not a side effect of asking for news
  if (wantTouch) await touchPresence(db, clientId, name, room);

  let events = since <= 0
    ? await readTailEvents(db, room, EVENT_TAIL)
    : await readEvents(db, since, room, EVENT_PAGE);

  if (!events.length && waitMs > 0 && since > 0) {
    await waitForEvents(db, since, room, waitMs);
    events = await readEvents(db, since, room, EVENT_PAGE);
  }

  let seq;
  let more = false;
  let dropped = false;

  if (since <= 0) {
    // no cursor: the tail read above is the answer, and the head of the log is
    // where this client now stands. Reading the tail twice cost a full seed
    // again for every empty room.
    seq = await latestSeq(db);
  } else {
    // where this response actually got to, NOT where the world got to: the
    // difference is exactly the events that used to be skipped
    seq = events.length ? events[events.length - 1].seq : since;
    more = events.length >= EVENT_PAGE;
    if (events.length) {
      const floor = await oldestSeq(db);
      // the client asked from below the oldest surviving event: the log was
      // pruned past its cursor and those events are gone for good
      dropped = floor > since + 1;
    }
  }

  // seeding a client, or filling a gap, is the only time the rest is needed.
  // the client rebuilds globals from the global events it receives, and keeps
  // its own room and member state, so sending them every poll was pure cost.
  const seed = since <= 0 || dropped;
  // the full set is only needed to start a client. After that every event
  // carries its own value, so reading all N globals on every move would make a
  // turn cost more the more games the server holds.
  const needsGlobals = seed;

  const body = {
    ok: true,
    version: VERSION,
    server: config.server,
    holdMs: config.holdMs,
    seq: seq,
    more: more,
    dropped: dropped,
    you: clientId ? { clientId: clientId, name: name, room: room || null } : null,
    events: events
  };

  if (seed || wantMembers) {
    body.members = memberList(await readPresence(db, room), room || null);
  }
  if (seed) {
    const rooms = await readRooms(db);
    body.rooms = rooms.map(function (row) { return { name: row.name, createdAt: row.at }; });
  }
  if (needsGlobals) body.globals = await readGlobals(db);

  return jsonResponse(body, 200, cors);
}

async function handleSend(db, request, url, cors, config) {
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
      await insertEvent(db, 'system', room, { text: name + ' joined #' + room }, config);
      return jsonResponse({ ok: true, joined: room }, 200, cors);
    }

    case 'leave': {
      const room = cleanName(message.room) || fallbackRoom;
      if (!room) return jsonResponse({ ok: false, error: 'missing_room' }, 400, cors);
      await insertEvent(db, 'system', room, { text: name + ' left #' + room }, config);
      return jsonResponse({ ok: true, left: room }, 200, cors);
    }

    case 'chat': {
      const text = String(message.text == null ? '' : message.text).slice(0, MAX_TEXT);
      if (!text.trim()) return jsonResponse({ ok: false, error: 'empty_message' }, 400, cors);
      const room = cleanName(message.room) || fallbackRoom;
      if (!room) return jsonResponse({ ok: false, error: 'missing_room' }, 400, cors);

      await ensureRoom(db, room, clientId);

      const payload = { from: clientId, name: name, text: text };
      if (typeof message.nonce === 'string' && message.nonce) {
        payload.nonce = message.nonce.slice(0, 64);
      }
      const event = await insertEvent(db, 'chat', room, payload, config);
      return jsonResponse({ ok: true, seq: event.seq }, 200, cors);
    }

    case 'newGlobal': {
      const key = cleanKey(message.name);
      if (!key) return jsonResponse({ ok: false, error: 'missing_name' }, 400, cors);
      const value = message.value === undefined ? null : message.value;
      const now = Date.now();

      // one statement, no read: the row comes back only when it was created
      const created = await db
        .prepare('INSERT INTO ws_globals (name, value, at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(name) DO NOTHING RETURNING value')
        .bind(key, JSON.stringify(value), now)
        .first();

      if (!created) {
        const existing = await db.prepare('SELECT value FROM ws_globals WHERE name = ?').bind(key).first();
        let current = null;
        if (existing) {
          try { current = JSON.parse(existing.value); } catch (err) { current = existing.value; }
        }
        return jsonResponse({ ok: true, name: key, value: current, created: false }, 200, cors);
      }

      const event = await insertEvent(db, 'global', null,
        { name: key, value: value, from: clientId, created: true }, config);
      return jsonResponse({ ok: true, name: key, value: value, created: true, seq: event.seq }, 200, cors);
    }

    case 'setGlobal': {
      const key = cleanKey(message.name);
      if (!key) return jsonResponse({ ok: false, error: 'missing_name' }, 400, cors);
      const value = message.value === undefined ? null : message.value;
      const now = Date.now();

      // state and notification in one round trip. a turn is one write to the
      // state row plus one to the log, and the log entry carries the new value
      // so a watcher never has to read the state row to learn it.
      const results = await db.batch([
        globalWrite(db, key, value, now),
        eventWrite(db, 'global', null, { name: key, value: value, from: clientId }, now)
      ]);
      const seq = results && results[1] && results[1].meta ? results[1].meta.last_row_id : null;
      return jsonResponse({ ok: true, name: key, value: value, seq: seq }, 200, cors);
    }

    case 'deleteGlobal': {
      const key = cleanKey(message.name);
      if (!key) return jsonResponse({ ok: false, error: 'missing_name' }, 400, cors);
      const now = Date.now();
      await db.batch([
        db.prepare('DELETE FROM ws_globals WHERE name = ?').bind(key),
        eventWrite(db, 'global:delete', null, { name: key, from: clientId }, now)
      ]);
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
    const config = readConfig(env);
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
        server: config.server,
        backend: 'd1',
        databaseBound: Boolean(db),
        transports: ['poll'],
        holdMs: config.holdMs,
        eventKeep: config.eventKeep,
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
        return await handlePoll(db, url, cors, config);
      }

      if (url.pathname === '/send') {
        await ensureSchema(db);
        return await handleSend(db, request, url, cors, config);
      }

      return jsonResponse({ ok: false, error: 'not_found', path: url.pathname }, 404, cors);
    } catch (err) {
      // an allowance or a burst is not a bug: say which, and say when to retry
      const limit = classifyFailure(err);
      if (limit) return limitedResponse(limit, readableCors);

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

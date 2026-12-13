/**
 * Wirestring.js: worker + Durable Object (phase 1)
 * =================================================
 *
 * HOW TO DEPLOY (Cloudflare dashboard, no CLI):
 *
 *   1. Workers & Pages -> Create -> Worker -> name it -> Deploy.
 *   2. "Edit code" -> delete everything -> paste this ENTIRE file -> Deploy.
 *   3. Settings -> Bindings -> Add -> "Durable Object namespace"
 *        Variable name:  WIRESTRING_HUB
 *        Class name:     WirestringHub
 *      (Cloudflare creates the namespace + migration for you.)
 *   4. Settings -> Variables and Secrets -> Add (Text)
 *        ALLOWED_ORIGINS = https://yourname.github.io
 *      Use "*" to allow every origin while you are experimenting.
 *   5. Visit https://<your-worker>.workers.dev/health to confirm.
 *
 * ENDPOINTS
 *   GET  /health   -> JSON status / config
 *   GET  /ws       -> WebSocket upgrade (primary transport)
 *   GET  /poll     -> long-poll read (fallback transport)
 *   POST /send     -> send a message (fallback transport)
 *
 * ENV VARS
 *   ALLOWED_ORIGINS    comma separated origins. "*" = allow all.
 *                      Supports a wildcard: https://*.github.io
 *                      Add "null" to allow pages opened from file://
 *   WIRESTRING_HISTORY how many chat events to keep (default 250)
 */

const VERSION = '0.1.0';
const HUB_NAME = 'wirestring-hub';
const DEFAULT_HISTORY = 250;
const MAX_TEXT = 4000;
const MAX_KEY = 64;
const MAX_NAME = 32;
const MAX_ID = 64;
const POLLER_TTL = 30000;

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

function jsonResponse(body, status, cors) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  };
  if (cors) {
    for (const key of Object.keys(cors)) headers[key] = cors[key];
  }
  return new Response(JSON.stringify(body, null, 2), {
    status: status || 200,
    headers: headers
  });
}

function normalizeOrigin(value) {
  return String(value == null ? '' : value).trim().replace(/\/+$/, '').toLowerCase();
}

function escapeRx(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesOrigin(pattern, origin) {
  if (pattern === '*') return true;
  if (pattern === origin) return true;
  if (pattern.indexOf('*') === -1) return false;
  const rx = new RegExp('^' + pattern.split('*').map(escapeRx).join('.*') + '$');
  return rx.test(origin);
}

/** null means "allow everything". */
function parseAllowList(env) {
  const raw = env && env.ALLOWED_ORIGINS != null ? String(env.ALLOWED_ORIGINS) : '*';
  const parts = raw.split(',').map(normalizeOrigin).filter(Boolean);
  if (parts.length === 0 || parts.indexOf('*') >= 0) return null;
  return parts;
}

function originAllowed(allowList, origin) {
  if (allowList === null) return true;
  if (!origin) return false;
  const clean = normalizeOrigin(origin);
  for (const pattern of allowList) {
    if (matchesOrigin(pattern, clean)) return true;
  }
  return false;
}

function corsHeaders(allowList, origin) {
  const headers = {
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400',
    vary: 'Origin'
  };
  if (allowList === null) {
    headers['access-control-allow-origin'] = '*';
  } else if (origin && originAllowed(allowList, origin)) {
    headers['access-control-allow-origin'] = origin;
  }
  return headers;
}

function clean(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}

function safeAttachment(ws) {
  try {
    return ws.deserializeAttachment() || {};
  } catch (err) {
    return {};
  }
}

/* ------------------------------------------------------------------ *
 * the worker itself: origin gate + routing
 * ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowList = parseAllowList(env);
    const origin = request.headers.get('Origin');
    const cors = corsHeaders(allowList, origin);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (path === '/' || path === '/health' || path === '/info') {
      return jsonResponse(
        {
          ok: true,
          service: 'wirestring',
          version: VERSION,
          hubBound: Boolean(env && env.WIRESTRING_HUB),
          originLocked: allowList !== null,
          allowedOrigins: allowList,
          endpoints: ['GET /ws', 'GET /poll', 'POST /send', 'GET /health']
        },
        200,
        cors
      );
    }

    if (allowList !== null) {
      if (!origin) {
        return jsonResponse(
          {
            ok: false,
            error: 'missing_origin',
            hint:
              'This worker only accepts specific origins. Browsers always send an Origin header; ' +
              'curl and other non-browser clients do not. Add "*" to ALLOWED_ORIGINS if you need that.'
          },
          403,
          cors
        );
      }
      if (!originAllowed(allowList, origin)) {
        return jsonResponse(
          {
            ok: false,
            error: 'origin_not_allowed',
            origin: origin,
            allowedOrigins: allowList
          },
          403,
          cors
        );
      }
    }

    if (path !== '/ws' && path !== '/poll' && path !== '/send') {
      return jsonResponse({ ok: false, error: 'not_found', path: path }, 404, cors);
    }

    if (path === '/ws') {
      const upgrade = request.headers.get('Upgrade');
      if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
        return jsonResponse(
          { ok: false, error: 'expected_websocket_upgrade' },
          426,
          cors
        );
      }
    }

    const namespace = env && env.WIRESTRING_HUB;
    if (!namespace) {
      return jsonResponse(
        {
          ok: false,
          error: 'missing_durable_object_binding',
          hint:
            'Add a Durable Object binding: Settings -> Bindings -> Add -> Durable Object namespace. ' +
            'Variable name must be WIRESTRING_HUB and the class name must be WirestringHub.'
        },
        500,
        cors
      );
    }

    const stub = namespace.get(namespace.idFromName(HUB_NAME));
    const response = await stub.fetch(request);

    if (path === '/ws') return response;

    const headers = new Headers(response.headers);
    for (const key of Object.keys(cors)) headers.set(key, cors[key]);
    return new Response(response.body, { status: response.status, headers: headers });
  }
};

/* ------------------------------------------------------------------ *
 * the hub: one Durable Object holds every socket + every global
 * ------------------------------------------------------------------ */

export class WirestringHub {
  constructor(state, env) {
    this.state = state;
    this.env = env || {};
    this.maxLog = Math.max(
      25,
      Number(this.env.WIRESTRING_HISTORY || DEFAULT_HISTORY) || DEFAULT_HISTORY
    );
    this.seq = 0;
    this.globals = {};
    this.rooms = {};
    this.log = [];
    this.pollers = {};
    this._ready = this.state.blockConcurrencyWhile(async () => {
      await this._load();
    });
  }

  async _load() {
    const storage = this.state.storage;
    const seq = await storage.get('seq');
    const globals = await storage.get('globals');
    const rooms = await storage.get('rooms');
    const log = await storage.get('log');
    this.seq = typeof seq === 'number' ? seq : 0;
    this.globals = globals && typeof globals === 'object' ? globals : {};
    this.rooms = rooms && typeof rooms === 'object' ? rooms : {};
    this.log = Array.isArray(log) ? log : [];
  }

  /* ---------------------------- routing ---------------------------- */

  async fetch(request) {
    await this._ready;
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/ws') return this._websocket(request, url);
    if (path === '/poll') return this._poll(url);
    if (path === '/send') return this._sendHttp(request, url);
    return jsonResponse({ ok: false, error: 'not_found', path: path }, 404);
  }

  /* --------------------------- transports -------------------------- */

  _websocket(request, url) {
    const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();
    if (upgrade !== 'websocket') {
      return jsonResponse({ ok: false, error: 'expected_websocket_upgrade' }, 426);
    }

    const clientId = clean(url.searchParams.get('client'), MAX_ID) || 'c_' + Math.random().toString(36).slice(2, 10);
    const name = clean(url.searchParams.get('name'), MAX_NAME) || 'guest-' + clientId.slice(-4);
    const room = clean(url.searchParams.get('room'), MAX_NAME);

    // a reconnect with the same client id replaces the stale socket
    for (const existing of this.state.getWebSockets()) {
      const info = safeAttachment(existing);
      if (info.clientId && info.clientId === clientId) {
        try {
          existing.close(4001, 'replaced');
        } catch (err) {
          /* already gone */
        }
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.state.acceptWebSocket(server);
    server.serializeAttachment({ clientId: clientId, name: name, room: room || null });

    const welcome = Object.assign(
      {
        type: 'welcome',
        clientId: clientId,
        name: name,
        room: room || null,
        transport: 'ws'
      },
      this._snapshot(room || null)
    );
    try {
      server.send(JSON.stringify(welcome));
    } catch (err) {
      /* socket already dead, nothing to do */
    }

    if (room) this._join(clientId, name, room, server);

    return new Response(null, { status: 101, webSocket: client });
  }

  _poll(url) {
    const since = parseInt(url.searchParams.get('since') || '0', 10);
    const clientId = clean(url.searchParams.get('client'), MAX_ID);
    const name = clean(url.searchParams.get('name'), MAX_NAME);
    const room = clean(url.searchParams.get('room'), MAX_NAME);

    if (clientId) {
      this.pollers[clientId] = {
        name: name || clientId,
        room: room || null,
        at: Date.now()
      };
    }

    const floor = Number.isFinite(since) ? since : 0;
    const oldest = this.log.length ? this.log[0].seq : this.seq + 1;
    let events = this.log.filter((event) => event.seq > floor);
    // worker-wide events (globals) have no room and always apply
    if (room) events = events.filter((event) => !event.room || event.room === room);

    return jsonResponse({
      ok: true,
      seq: this.seq,
      reset: floor < oldest - 1,
      you: clientId ? { clientId: clientId, name: name || clientId, room: room || null } : null,
      events: events,
      globals: this.globals,
      rooms: this._roomList(),
      members: this._members(room || null)
    });
  }

  async _sendHttp(request, url) {
    if (request.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405);
    }
    let body = null;
    try {
      body = await request.json();
    } catch (err) {
      return jsonResponse({ ok: false, error: 'bad_json' }, 400);
    }
    if (!body || typeof body !== 'object') {
      return jsonResponse({ ok: false, error: 'bad_json' }, 400);
    }

    const clientId =
      clean(body.client || url.searchParams.get('client'), MAX_ID) ||
      'p_' + Math.random().toString(36).slice(2, 10);
    const name = clean(body.name || url.searchParams.get('name'), MAX_NAME) || clientId;
    const room = clean(body.room || url.searchParams.get('room'), MAX_NAME) || null;

    const ctx = {
      clientId: clientId,
      name: name,
      room: room,
      ws: null,
      transport: 'poll',
      reply: null
    };

    let result;
    try {
      result = await this._process(body, ctx);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'internal', detail: String((err && err.message) || err) }, 500);
    }
    return jsonResponse(Object.assign({ ok: true }, result || {}));
  }

  /* -------------------------- websocket API ------------------------ */

  async webSocketMessage(ws, raw) {
    await this._ready;
    let message = null;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch (err) {
      return;
    }
    if (!message || typeof message !== 'object') return;

    const info = safeAttachment(ws);
    const ctx = {
      clientId: info.clientId || 'anon',
      name: info.name || 'anon',
      room: info.room || null,
      ws: ws,
      transport: 'ws',
      reply: (payload) => {
        try {
          ws.send(JSON.stringify(payload));
        } catch (err) {
          /* socket closed mid-reply */
        }
      }
    };

    try {
      await this._process(message, ctx);
    } catch (err) {
      ctx.reply({ type: 'error', message: 'internal', detail: String((err && err.message) || err) });
    }
  }

  async webSocketClose(ws, code) {
    await this._ready;
    if (code === 4001) return; // replaced by a reconnect, not a real departure
    const info = safeAttachment(ws);
    if (info.room) {
      this._emit(
        { type: 'system', text: (info.name || 'someone') + ' left #' + info.room },
        info.room,
        { persist: false }
      );
      this._emit(
        { type: 'presence', room: info.room, members: this._members(info.room) },
        info.room,
        { persist: false }
      );
    }
  }

  async webSocketError(ws) {
    await this._ready;
    const info = safeAttachment(ws);
    if (info.room) {
      this._emit(
        { type: 'presence', room: info.room, members: this._members(info.room) },
        info.room,
        { persist: false }
      );
    }
  }

  /* ---------------------------- messages --------------------------- */

  async _process(message, ctx) {
    const type = message.t || message.type;

    switch (type) {
      case 'ping': {
        if (ctx.reply) ctx.reply({ type: 'pong', at: Date.now() });
        return { pong: true };
      }

      case 'join':
      case 'create': {
        const room = clean(message.room, MAX_NAME);
        if (!room) return { error: 'missing_room' };
        this._join(ctx.clientId, ctx.name, room, ctx.ws);
        ctx.room = room;
        if (ctx.reply) {
          ctx.reply({ type: 'joined', room: room, members: this._members(room) });
        }
        return { joined: room };
      }

      case 'leave': {
        const room = clean(message.room, MAX_NAME) || ctx.room;
        if (!room) return { error: 'missing_room' };
        if (ctx.ws) {
          try {
            ctx.ws.serializeAttachment({ clientId: ctx.clientId, name: ctx.name, room: null });
          } catch (err) {
            /* ignore */
          }
        } else if (this.pollers[ctx.clientId]) {
          this.pollers[ctx.clientId].room = null;
        }
        this._emit(
          { type: 'system', text: ctx.name + ' left #' + room },
          room,
          { persist: false }
        );
        this._emit(
          { type: 'presence', room: room, members: this._members(room) },
          room,
          { persist: false }
        );
        if (ctx.reply) ctx.reply({ type: 'left', room: room });
        return { left: room };
      }

      case 'chat': {
        const text = String(message.text == null ? '' : message.text).slice(0, MAX_TEXT);
        if (!text.trim()) return { error: 'empty_message' };
        const room = clean(message.room, MAX_NAME) || ctx.room;
        if (!room) return { error: 'missing_room' };

        if (ctx.ws) {
          const info = safeAttachment(ctx.ws);
          if (info.room !== room) this._join(ctx.clientId, ctx.name, room, ctx.ws, false);
        } else {
          this.pollers[ctx.clientId] = { name: ctx.name, room: room, at: Date.now() };
        }

        const payload = { type: 'chat', from: ctx.clientId, name: ctx.name, text: text };
        // echo the sender's nonce so polling clients can drop their local copy
        if (typeof message.nonce === 'string' && message.nonce) {
          payload.nonce = message.nonce.slice(0, 64);
        }
        const event = this._emit(payload, room, { persist: true });
        return { seq: event.seq };
      }

      case 'newGlobal': {
        const name = clean(message.name, MAX_KEY);
        if (!name) return { error: 'missing_name' };
        if (Object.prototype.hasOwnProperty.call(this.globals, name)) {
          if (ctx.reply) {
            ctx.reply({ type: 'global', name: name, value: this.globals[name], created: false });
          }
          return { name: name, value: this.globals[name], created: false };
        }
        this.globals[name] = message.value === undefined ? null : message.value;
        this._persistGlobals();
        const event = this._emit(
          { type: 'global', name: name, value: this.globals[name], from: ctx.clientId, created: true },
          null,
          { persist: true }
        );
        return { name: name, value: this.globals[name], created: true, seq: event.seq };
      }

      case 'setGlobal': {
        const name = clean(message.name, MAX_KEY);
        if (!name) return { error: 'missing_name' };
        const existed = Object.prototype.hasOwnProperty.call(this.globals, name);
        this.globals[name] = message.value === undefined ? null : message.value;
        this._persistGlobals();
        this._emit(
          { type: 'global', name: name, value: this.globals[name], from: ctx.clientId, created: !existed },
          null,
          { persist: true }
        );
        return { name: name, value: this.globals[name] };
      }

      case 'deleteGlobal': {
        const name = clean(message.name, MAX_KEY);
        if (!name) return { error: 'missing_name' };
        delete this.globals[name];
        this._persistGlobals();
        this._emit({ type: 'global:delete', name: name, from: ctx.clientId }, null, { persist: true });
        return { name: name, deleted: true };
      }

      case 'getGlobal': {
        const name = clean(message.name, MAX_KEY);
        if (!name) return { error: 'missing_name' };
        const exists = Object.prototype.hasOwnProperty.call(this.globals, name);
        const value = exists ? this.globals[name] : null;
        if (ctx.reply) {
          ctx.reply({ type: 'global', name: name, value: value, created: false, exists: exists });
        }
        return { name: name, value: value };
      }

      case 'globals': {
        if (ctx.reply) ctx.reply({ type: 'globals', globals: this.globals });
        return { globals: this.globals };
      }

      default: {
        if (ctx.reply) {
          ctx.reply({ type: 'error', message: 'unknown_type', t: String(type) });
        }
        return { error: 'unknown_type' };
      }
    }
  }

  /* ----------------------------- internals ------------------------- */

  _join(clientId, name, room, ws, announce) {
    if (!this.rooms[room]) {
      this.rooms[room] = { name: room, createdAt: Date.now(), createdBy: clientId };
      this.state.storage.put('rooms', this.rooms).catch(() => {});
      this._broadcast({ type: 'rooms', rooms: this._roomList() });
    }

    if (ws) {
      try {
        ws.serializeAttachment({ clientId: clientId, name: name, room: room });
      } catch (err) {
        /* ignore */
      }
    } else {
      this.pollers[clientId] = { name: name, room: room, at: Date.now() };
    }

    if (announce !== false) {
      this._emit(
        { type: 'system', text: name + ' joined #' + room },
        room,
        { persist: false }
      );
    }
    this._emit(
      { type: 'presence', room: room, members: this._members(room) },
      room,
      { persist: false }
    );
  }

  _emit(event, room, options) {
    this.seq += 1;
    const payload = Object.assign({}, event, { seq: this.seq, at: Date.now() });
    if (room) payload.room = room;

    const persist = !options || options.persist !== false;
    if (persist) {
      this.log.push(payload);
      if (this.log.length > this.maxLog) {
        this.log.splice(0, this.log.length - this.maxLog);
      }
      const snapshot = this.log.slice();
      this.state.storage
        .put({ seq: this.seq, log: snapshot })
        .catch(() => {});
    }

    this._broadcast(payload);
    return payload;
  }

  _broadcast(payload) {
    const data = JSON.stringify(payload);
    for (const ws of this.state.getWebSockets()) {
      const info = safeAttachment(ws);
      if (payload.room && info.room !== payload.room) continue;
      try {
        ws.send(data);
      } catch (err) {
        /* dead socket */
      }
    }
  }

  _persistGlobals() {
    this.state.storage.put('globals', this.globals).catch(() => {});
  }

  _snapshot(room) {
    const chats = this.log.filter(
      (event) => event.type === 'chat' && (!room || event.room === room)
    );
    return {
      version: VERSION,
      seq: this.seq,
      globals: this.globals,
      rooms: this._roomList(),
      members: this._members(room || null),
      history: chats.slice(-60)
    };
  }

  _roomList() {
    return Object.keys(this.rooms).map((key) => ({
      name: key,
      createdAt: this.rooms[key].createdAt || null,
      members: this._members(key).length
    }));
  }

  _members(room) {
    const out = [];
    const seen = {};
    const now = Date.now();

    for (const ws of this.state.getWebSockets()) {
      const info = safeAttachment(ws);
      if (!info.clientId || seen[info.clientId]) continue;
      if (room && info.room !== room) continue;
      seen[info.clientId] = true;
      out.push({
        clientId: info.clientId,
        name: info.name || info.clientId,
        transport: 'ws',
        room: info.room || null
      });
    }

    for (const id of Object.keys(this.pollers)) {
      const poller = this.pollers[id];
      if (!poller || poller.at < now - POLLER_TTL) {
        delete this.pollers[id];
        continue;
      }
      if (seen[id]) continue;
      if (room && poller.room !== room) continue;
      seen[id] = true;
      out.push({
        clientId: id,
        name: poller.name || id,
        transport: 'poll',
        room: poller.room || null
      });
    }

    return out;
  }
}

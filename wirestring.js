/**
 * Wirestring.js v0.6.0
 * ====================
 * Realtime rooms + "true global variables" for static pages, on as many
 * Cloudflare Workers ("servers") as you can deploy.
 *
 *   <script src="https://cdn.jsdelivr.net/gh/crosmakesgames/wirestringjs@main/wirestring.js"></script>
 *
 *   // one server
 *   const home = await wirestring.connectWorker('https://home.workers.dev', { name: 'crosby' });
 *
 *   // many servers, one per Cloudflare account, to stack the free daily allowance
 *   const pool = await wirestring.connectServers([
 *     'https://eu.workers.dev',
 *     'https://us.workers.dev'
 *   ], { name: 'crosby' });
 *
 *   // every function takes the server as its last argument: a handle, a URL,
 *   // or the label you gave it. No argument means the default (first) server.
 *   const room = await wirestring.connectRoom('lobby', home);
 *   wirestring.send('hello', 'lobby', 'eu');
 *   wirestring.global.newGlobal('round', 1, pool.servers[0]);
 *   wirestring.global.getGlobal('round', 'us');   // each server has its own
 *
 * No build step, no dependencies. Works from a <script> tag, an inlined copy,
 * or an about:blank / proxied document. Falls back to HTTP polling when
 * WebSockets are unavailable.
 */

(function (root) {
  'use strict';

  var VERSION = '0.6.0';
  var PING_MS = 25000;
  // every check the worker makes while holding is a row read against the
  // database's daily allowance, so hold as long as the worker allows: a quiet
  // room then costs about a third of what it used to
  var POLL_WAIT_MS = 15000;   // default hold, used until the worker says its own
  var POLL_WAIT_MIN_MS = 1000;
  var POLL_WAIT_MAX_MS = 30000;  // the worker caps this too; stay inside it
  var POLL_GAP_MS = 250;      // pause between two polls
  var POLL_GUARD_MS = 8000;   // grace on top of the hold before we give up
  var PRESENCE_TOUCH_MS = 20000;  // heartbeat cadence, only when presence is on
  var LIMIT_MAX_WAIT_MS = 600000; // longest we sit still before probing a limit
  var REQUEST_TIMEOUT_MS = 8000;

  /* ------------------------------------------------------------------ *
   * tiny event emitter
   * ------------------------------------------------------------------ */

  function Emitter() {
    this._handlers = Object.create(null);
  }

  Emitter.prototype.on = function (event, fn) {
    if (typeof fn !== 'function') return this;
    var list = this._handlers[event] || (this._handlers[event] = []);
    list.push(fn);
    return this;
  };

  Emitter.prototype.once = function (event, fn) {
    var self = this;
    function wrapper(payload) {
      self.off(event, wrapper);
      fn(payload);
    }
    return this.on(event, wrapper);
  };

  Emitter.prototype.off = function (event, fn) {
    var list = this._handlers[event];
    if (!list) return this;
    if (!fn) {
      delete this._handlers[event];
      return this;
    }
    var index = list.indexOf(fn);
    if (index !== -1) list.splice(index, 1);
    return this;
  };

  Emitter.prototype.emit = function (event, payload) {
    var list = this._handlers[event];
    if (list) {
      list.slice().forEach(function (fn) {
        try {
          fn(payload);
        } catch (err) {
          console.error('[wirestring] handler for "' + event + '" threw', err);
        }
      });
    }
    var any = this._handlers['*'];
    if (any) {
      any.slice().forEach(function (fn) {
        try {
          fn({ event: event, payload: payload });
        } catch (err) {
          /* ignore */
        }
      });
    }
    return this;
  };

  Emitter.prototype.listenerCount = function (event) {
    var list = this._handlers[event];
    return list ? list.length : 0;
  };

  /* ------------------------------------------------------------------ *
   * helpers
   * ------------------------------------------------------------------ */

  function makeId(prefix) {
    return (
      (prefix || 'id') +
      '_' +
      Math.random().toString(36).slice(2, 10) +
      Date.now().toString(36).slice(-4)
    );
  }

  function normalizeWorkerUrl(input) {
    var url = String(input == null ? '' : input).trim();
    if (!url) {
      throw new Error(
        'wirestring: connectWorker(url) needs your worker address, e.g. https://my-worker.workers.dev'
      );
    }
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    // people paste the /health URL they just tested; the base is what we need
    return url.replace(/\/+$/, '').replace(/\/(health|poll|send)$/i, '');
  }

  /** The worker decides how long a poll may hang; keep it inside sane bounds. */
  function clampHold(value) {
    var ms = Number(value);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return Math.max(POLL_WAIT_MIN_MS, Math.min(POLL_WAIT_MAX_MS, Math.round(ms)));
  }

  function encode(value) {
    return encodeURIComponent(String(value == null ? '' : value));
  }

  /** Turn a worker refusal into something a person can act on. */
  function describeRefusal(data, status) {
    if (data && data.error === 'origin_not_allowed') {
      var message = 'wirestring: this worker does not allow ' + (data.origin || 'this page') +
        '. Add that origin to ALLOWED_ORIGINS in the worker settings.';
      if (data.origin === 'null') {
        message += ' A page opened with file:// or from a sandboxed frame sends "null",' +
          ' so add the word null to the list to allow it.';
      }
      return message;
    }
    if (data && data.error === 'missing_origin') {
      return 'wirestring: the worker is locked to specific origins and this request arrived without one.' +
        ' Add "null" to ALLOWED_ORIGINS if you are testing from a file.';
    }
    if (data && data.error === 'missing_database_binding') {
      return 'wirestring: the worker is missing its WIRESTRING_DB database binding.';
    }
    if (data && data.error === 'worker_exception') {
      // the worker caught something it could not handle. say what it said,
      // because a bare "HTTP 500" tells nobody anything
      return 'wirestring: the worker threw an error: ' + (data.message || 'no message') +
        (data.cause ? ' (' + data.cause + ')' : '') +
        '. Open /health?deep=1 on the worker to see which database call fails.';
    }
    if (data && data.error) {
      return 'wirestring: worker refused the request (' + data.error +
        (data.message ? ': ' + data.message : '') + ')';
    }
    return 'wirestring: worker returned HTTP ' + status;
  }

  /* ------------------------------------------------------------------ *
   * Room
   * ------------------------------------------------------------------ */

  function Room(client, name) {
    Emitter.call(this);
    this.client = client;
    this.name = name;
    this.joined = false;
    this.members = [];
    this.history = [];
    // newest seq already delivered to this room, so a replay of the log can
    // never show a message twice
    this.lastSeq = 0;
  }
  Room.prototype = Object.create(Emitter.prototype);
  Room.prototype.constructor = Room;

  Room.prototype.send = function (text) {
    return this.client.sendTo(this.name, text);
  };

  Room.prototype.leave = function () {
    return this.client.leaveRoom(this.name);
  };

  Room.prototype.getGlobal = function (name) {
    return this.client.globals[String(name)];
  };

  Room.prototype.memberNames = function () {
    return this.members.map(function (member) {
      return member.name;
    });
  };

  /* ------------------------------------------------------------------ *
   * Globals
   * ------------------------------------------------------------------ */

  function Globals(client) {
    Emitter.call(this);
    this.client = client;
  }
  Globals.prototype = Object.create(Emitter.prototype);
  Globals.prototype.constructor = Globals;

  Globals.prototype.all = function () {
    var out = {};
    var source = this.client.globals;
    for (var key in source) {
      if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
    }
    return out;
  };

  Globals.prototype.has = function (name) {
    return Object.prototype.hasOwnProperty.call(this.client.globals, String(name));
  };

  Globals.prototype.getGlobal = function (name) {
    return this.client.globals[String(name)];
  };

  /** Notify local listeners before the server round trip lands. */
  Globals.prototype._local = function (name, value, deleted) {
    this.client.emit('global', {
      type: deleted ? 'global:delete' : 'global',
      name: name,
      value: value,
      local: true
    });
    this.emit('change', { name: name, value: value, local: true, deleted: Boolean(deleted) });
    this.emit('change:' + name, value);
  };

  /** Create a global. If it already exists the server keeps the existing value. */
  Globals.prototype.newGlobal = function (name, value) {
    var key = String(name);
    var initial = value === undefined ? null : value;
    if (!this.has(key)) {
      this.client.globals[key] = initial;
      this._local(key, initial, false);
    }
    this.client._send({ t: 'newGlobal', name: key, value: initial });
    return this.getGlobal(key);
  };

  Globals.prototype.setGlobal = function (name, value) {
    var key = String(name);
    var next = value === undefined ? null : value;
    this.client.globals[key] = next;
    this._local(key, next, false);
    this.client._send({ t: 'setGlobal', name: key, value: next });
    return next;
  };

  Globals.prototype.deleteGlobal = function (name) {
    var key = String(name);
    delete this.client.globals[key];
    this._local(key, undefined, true);
    this.client._send({ t: 'deleteGlobal', name: key });
    return this;
  };

  /** onChange(name, fn) for one variable, or onChange(fn) for all of them. */
  Globals.prototype.onChange = function (name, fn) {
    if (typeof name === 'function') return this.on('change', name);
    return this.on('change:' + String(name), fn);
  };

  Globals.prototype.refresh = function () {
    this.client._send({ t: 'globals' });
    return this;
  };

  Globals.prototype.ready = function () {
    return this.client.connect();
  };

  /* ------------------------------------------------------------------ *
   * Client
   * ------------------------------------------------------------------ */

  function Client(workerUrl, options) {
    Emitter.call(this);
    var opts = options || {};

    this.version = VERSION;
    this.url = normalizeWorkerUrl(workerUrl);
    // anything the rest of the file reads out of opts has to survive here: a
    // whitelist that quietly drops pollGuardMs and onLimited is a bug you only
    // find when the thing they control does not work
    this.opts = {
      name: opts.name || null,
      clientId: opts.clientId || null,
      room: opts.room || null,
      transport: opts.transport || 'auto',
      pollFallback: opts.pollFallback !== false,
      reconnect: opts.reconnect !== false,
      debug: Boolean(opts.debug),
      pollGuardMs: opts.pollGuardMs || null,
      presence: Boolean(opts.presence),
      presenceMs: opts.presenceMs || null,
      onLimited: typeof opts.onLimited === 'function' ? opts.onLimited : null,
      onResumed: typeof opts.onResumed === 'function' ? opts.onResumed : null
    };

    this.clientId = this.opts.clientId || makeId('ws');
    this.name = this.opts.name || 'guest-' + this.clientId.slice(-4);
    // how long this server lets a poll hang, and what it calls itself. Both
    // arrive with /health, so a page never has to hardcode either.
    this.holdMs = POLL_WAIT_MS;
    this.serverName = null;
    this.defaultRoom = this.opts.room;

    this.socket = null;
    this.transport = null;
    this.connected = false;
    this.currentRoom = this.defaultRoom;
    this.seq = 0;
    // only ever true if the worker's /health says it speaks websockets. A
    // worker without a Durable Object never does, and a doomed attempt costs a
    // round trip plus a console error
    this._wsAllowed = false;
    this._fresh = true;
    this._lastPollOk = 0;
    this._reconnects = 0;
    this._pollAbort = null;
    this.limited = null;        // {kind, reason, message, retryAt, retryIn}
    this._limitTimer = null;
    this._limitEmitted = false;
    this._wasLimited = false;
    this._wantMembers = true;
    this._lastTouch = 0;
    this._probe = false;
    this.globals = {};
    this.members = [];
    this.rooms = Object.create(null);
    this.global = new Globals(this);

    this._queue = [];
    this._pending = Object.create(null);
    this._closing = false;
    this._retry = 0;
    this._lastPong = 0;
    this._pingTimer = null;
    this._pollTimer = null;
    this._connectPromise = null;
    this._connectResolve = null;
    this._connectReject = null;
  }
  Client.prototype = Object.create(Emitter.prototype);
  Client.prototype.constructor = Client;

  /* ----------------------------- connect ---------------------------- */

  Client.prototype.connect = function () {
    if (this.connected) return Promise.resolve(this);
    if (this._connectPromise) return this._connectPromise;

    var self = this;
    this._closing = false;
    this._connectPromise = new Promise(function (resolve, reject) {
      self._connectResolve = resolve;
      self._connectReject = reject;
    });

    if (this.opts.transport === 'poll') {
      this._startPolling();
    } else if (this.opts.transport === 'ws') {
      this._openWebSocket();
    } else {
      this._probeTransport();
    }

    return this._connectPromise;
  };

  /**
   * Ask the worker what it speaks before opening a socket. A worker with no
   * Durable Object only does HTTP polling, and a doomed WebSocket attempt
   * costs a round trip plus a scary console error.
   */
  Client.prototype._probeTransport = function () {
    var self = this;
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      self._startPolling();
    }, 3000);

    fetch(this._httpUrl('/health'), { cache: 'no-store' })
      .then(function (response) { return response.json(); })
      .then(function (data) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        self.emit('health', data);
        var hold = clampHold(data && data.holdMs);
        if (hold) self.holdMs = hold;
        if (data && data.server) self.serverName = String(data.server);

        if (data && data.originAllowed === false) {
          self._failConnect(new Error(describeRefusal({
            error: 'origin_not_allowed',
            origin: data.originSeen,
            allowedOrigins: data.allowedOrigins
          }, 403)));
          return;
        }

        var transports = (data && data.transports) || [];
        if (transports.indexOf('ws') !== -1) {
          self._wsAllowed = true;
          self._openWebSocket();
        } else {
          self._startPolling();
        }
      })
      .catch(function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        self._startPolling();
      });
  };

  Client.prototype._openWebSocket = function () {
    var self = this;
    var socket;

    try {
      socket = new WebSocket(this._wsUrl());
    } catch (err) {
      this._debug('WebSocket constructor failed', err);
      if (this.opts.pollFallback) return this._startPolling();
      return this._failConnect(err);
    }

    this.socket = socket;
    var opened = false;

    socket.onopen = function () {
      opened = true;
      self.transport = 'ws';
      self.emit('socket', { state: 'open', transport: 'ws' });
      self._startPing();
    };

    socket.onmessage = function (event) {
      self._onData(event.data);
    };

    socket.onclose = function (event) {
      self.socket = null;
      self._stopPing();
      var wasConnected = self.connected;
      self.connected = false;

      for (var roomKey in self.rooms) {
        if (self.rooms[roomKey]) self.rooms[roomKey].joined = false;
      }

      if (self._closing) return;

      if (!opened && !wasConnected && self.opts.pollFallback && self._retry === 0) {
        self._debug('websocket handshake failed, switching to polling');
        return self._startPolling();
      }

      self.emit('disconnect', {
        code: event.code,
        reason: event.reason,
        transport: self.transport
      });

      if (self.opts.reconnect !== false) self._scheduleReconnect();
    };

    socket.onerror = function () {
      /* onclose always follows */
    };
  };

  Client.prototype.close = function (code) {
    if (this._limitTimer) {
      clearTimeout(this._limitTimer);
      this._limitTimer = null;
    }
    this.limited = null;
    this._closing = true;
    this._stopPing();
    this._stopPolling();
    if (this.socket) {
      try {
        this.socket.close(code || 1000, 'client closed');
      } catch (err) {
        /* ignore */
      }
    }
    this.socket = null;
    this.connected = false;
    this.emit('close', {});
    return this;
  };

  /* ---------------------------- transports -------------------------- */

  Client.prototype._wsUrl = function () {
    var base = this.url.replace(/^http/i, 'ws');
    var params = ['client=' + encode(this.clientId), 'name=' + encode(this.name)];
    if (this.defaultRoom) params.push('room=' + encode(this.defaultRoom));
    return base + '/ws?' + params.join('&');
  };

  Client.prototype._httpUrl = function (path) {
    return this.url + path;
  };

  Client.prototype._startPolling = function () {
    if (this.transport === 'poll') return;
    this._wantMembers = true;
    this.transport = 'poll';
    this.emit('transport', 'poll');
    this._stopPolling();
    this._pollLoop();
  };

  Client.prototype._stopPolling = function () {
    if (this._pollTimer) {
      clearTimeout(this._pollTimer);
      this._pollTimer = null;
    }
  };

  Client.prototype._pollLoop = function () {
    var self = this;
    if (this._closing) return;
    this._pollOnce(function (delay) {
      if (self._closing || delay < 0) return;
      self._pollTimer = setTimeout(function () { self._pollLoop(); }, delay);
    });
  };

  Client.prototype._pollOnce = function (done) {
    var self = this;
    var finish = typeof done === 'function' ? done : function () {};
    var settled = false;

    var controller = null;
    try {
      if (typeof AbortController !== 'undefined') controller = new AbortController();
    } catch (err) {
      controller = null;
    }

    // if the response never arrives, kill the request so the loop can retry.
    // without this a half open connection freezes the client for good
    var guardMs = this.opts.pollGuardMs || (this.holdMs + POLL_GUARD_MS);
    var guard = setTimeout(function () {
      if (settled) return;
      self._debug('poll held too long, retrying');
      // cancel it to free the connection, but do not wait for the cancel to
      // take effect: a request that never settles would otherwise stall the
      // loop for as long as the tab stays open
      try {
        if (controller) controller.abort();
      } catch (err) {
        /* ignore */
      }
      settle(POLL_GAP_MS);
    }, guardMs);

    var settle = function (delay) {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      if (self._pollAbort === controller) self._pollAbort = null;
      finish(delay);
    };

    var params = [
      'since=' + this.seq,
      'client=' + encode(this.clientId),
      'name=' + encode(this.name)
    ];
    if (this.currentRoom) params.push('room=' + encode(this.currentRoom));
    // the first call returns at once; afterwards the worker holds it open
    var holdOpen = this.connected && !this._probe;
    this._probe = false;
    params.push('wait=' + (holdOpen ? this.holdMs : 0));

    // the member list costs a read of the presence table, so ask for it when it
    // matters (a fresh connection) instead of on every poll. the heartbeat is
    // its own thing and is off unless the page asked for it: at a hundred
    // players, a write every twenty seconds each is the whole budget.
    var touchEvery = this.opts.presenceMs || PRESENCE_TOUCH_MS;
    var touch = this.opts.presence && Date.now() - this._lastTouch > touchEvery;
    if (touch) {
      params.push('touch=1');
      this._lastTouch = Date.now();
    }
    if (this._wantMembers || touch) {
      params.push('members=1');
      this._wantMembers = false;
    }

    var init = { cache: 'no-store' };
    if (controller) init.signal = controller.signal;

    fetch(this._httpUrl('/poll') + '?' + params.join('&'), init)
      .then(function (response) {
        var status = response.status;
        return response.json()
          .catch(function () { return null; })
          .then(function (data) { return { status: status, data: data }; });
      })
      .then(function (result) {
        if (settled) return;   // the guard already gave up on this one
        var data = result.data;

        // a limit is not a failure: it is a wait with a known end, and the page
        // gets to draw whatever it likes around it
        if (data && data.error === 'limited') {
          self._onLimited(data);
          settle(-1);
          return;
        }

        if (data && data.ok === true && self._wasLimited) {
          self._wasLimited = false;
          self._limitEmitted = false;
          self.limited = null;
          api.lastLimit = null;
          self._debug('limit lifted');
          // a limit that happened before the page could listen also has to be
          // able to lift before the page could listen, so this is a callback too
          if (typeof self.opts.onResumed === 'function') {
            try { self.opts.onResumed({}); } catch (err) { /* the page's problem */ }
          }
          self.emit('resumed', {});
        }

        if (!data || data.ok !== true) {
          var refusal = new Error(describeRefusal(data, result.status));
          if (result.status >= 400 && result.status < 500) {
            // a 4xx will not fix itself, so stop retrying and say why
            self._stopPolling();
            self._failConnect(refusal);
            settle(-1);
            return;
          }
          // a 5xx might be a blip, but a worker that keeps failing will never
          // connect, so give up and report it instead of retrying in silence
          self._serverErrors = (self._serverErrors || 0) + 1;
          if (self._serverErrors >= 3) {
            self._stopPolling();
            self._failConnect(refusal);
            settle(-1);
            return;
          }
          throw refusal;
        }

        self._retry = 0;
        self._serverErrors = 0;
        self._lastPollOk = Date.now();
        if (data.you && data.you.clientId) self.clientId = data.you.clientId;
        var holdFromPoll = clampHold(data.holdMs);
        if (holdFromPoll) self.holdMs = holdFromPoll;
        if (data.server) self.serverName = String(data.server);

        var events = data.events || [];
        events.forEach(function (event) {
          // _handleEvent moves the cursor to this event and no further
          self._handleEvent(event);
        });

        // a brand new client took a short tail and now stands at the head.
        // every later poll only moves the cursor to the last event it actually
        // received, which is what stops events being skipped when a backlog is
        // larger than one page
        if (self._fresh && typeof data.seq === 'number' && data.seq > self.seq) {
          self.seq = data.seq;
        }
        if (events.length) self._fresh = false;

        if (data.dropped) {
          self._debug('the log was pruned past this client, some events are gone');
          self.emit('gap', { since: self.seq });
        }

        if (data.globals) self.globals = data.globals;

        if (data.members) {
          self.members = data.members;
          if (self.currentRoom) {
            var current = self._ensureRoom(self.currentRoom);
            current.members = data.members;
            for (var m = 0; m < data.members.length; m += 1) {
              if (data.members[m].clientId === self.clientId) current.joined = true;
            }
            current.emit('presence', data.members);
          }
        }

        (data.rooms || []).forEach(function (entry) {
          self._ensureRoom(entry.name);
        });

        if (!self.connected) {
          self.connected = true;
          self.emit('connect', { transport: 'poll', clientId: self.clientId });
          self.emit('globals', self.globals);
          self._flush();
          self._resolveConnect();
          if (self.defaultRoom) {
            var roomName = self.defaultRoom;
            self.defaultRoom = null;
            self.connectRoom(roomName).catch(function () {});
          }
        }

        self.emit('poll', data);
        // a full page means there is more waiting: come straight back
        settle(data.more ? 0 : POLL_GAP_MS);
      })
      .catch(function (err) {
        if (settled) return;
        self._debug('poll failed', err);
        if (!self.connected) {
          self._retry += 1;
          if (self._retry > 3) {
            self._failConnect(err);
            settle(-1);
            return;
          }
        }
        var delay = Math.min(1000 * Math.pow(2, self._retry), 15000);
        settle(delay);
      });
  };

  /**
   * The worker is at a limit: an allowance spent for the day, or a burst it
   * refuses for now. Both arrive with a reason and a time to try again, so the
   * page can write a full message of its own and the client can wait instead of
   * hammering a door that is already closed.
   */
  Client.prototype._onLimited = function (data) {
    var self = this;
    var retryIn = typeof data.retryIn === 'number' && data.retryIn > 0 ? data.retryIn : 30;
    var retryAt = typeof data.retryAt === 'number' && data.retryAt > 0
      ? data.retryAt
      : Date.now() + retryIn * 1000;

    var info = {
      kind: data.kind || 'quota',
      reason: data.reason || null,
      message: data.message || 'the worker is at its limit',
      retryAt: retryAt,
      retryIn: Math.max(1, Math.round((retryAt - Date.now()) / 1000)),
      version: data.version || null
    };

    this.limited = info;
    this._wasLimited = true;
    this._stopPolling();

    // the page may have handed in a handler before connecting, which is the only
    // way it can hear about a limit that happens during the first poll
    api.lastLimit = info;
    if (typeof this.opts.onLimited === 'function') {
      try { this.opts.onLimited(info); } catch (err) { /* the page's problem */ }
    }

    if (!this._limitEmitted) {
      this._limitEmitted = true;
      this._debug('limited: ' + info.message);
      this.emit('limited', info);
    }

    // a connect that lands on a limit has to settle, or the page waits forever
    if (!this.connected && this._connectReject) {
      this._failConnect(new Error('the worker is at its limit: ' + info.message));
    }

    if (this._limitTimer) clearTimeout(this._limitTimer);
    var waitMs = Math.min(Math.max(info.retryIn * 1000, 2000), LIMIT_MAX_WAIT_MS);
    this._limitTimer = setTimeout(function () {
      self._limitTimer = null;
      self.clearLimit();
    }, waitMs);

    return info;
  };

  /** Stop waiting and try again now. Also the button a page can offer. */
  Client.prototype.clearLimit = function () {
    if (this._limitTimer) {
      clearTimeout(this._limitTimer);
      this._limitTimer = null;
    }
    var wasLimited = Boolean(this.limited);
    this.limited = null;
    this._limitEmitted = false;
    this._probe = true;
    if (this._closing) return wasLimited;
    this._stopPolling();
    this._pollLoop();
    return wasLimited;
  };

  Client.prototype._post = function (message) {
    var self = this;
    var body = {
      t: message.t,
      client: this.clientId,
      name: this.name
    };
    if (message.room) body.room = message.room;
    if (message.name) body.name = message.name;
    if (message.nonce) body.nonce = message.nonce;
    if (Object.prototype.hasOwnProperty.call(message, 'value')) body.value = message.value;
    if (Object.prototype.hasOwnProperty.call(message, 'text')) body.text = message.text;

    fetch(this._httpUrl('/send'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store'
    })
      .then(function (response) {
        return response.json();
      })
      .then(function (data) {
        if (!data) return;
        if (data.error === 'limited') {
          self._onLimited(data);
          self.emit('send:failed', {
            t: message.t, room: message.room || null, text: message.text || null, limited: true
          });
          return;
        }
        if (data.joined) {
          var acked = self._ensureRoom(data.joined);
          acked.joined = true;
          self._resolvePending('join:' + data.joined, null, acked);
        }
        if (data.left) {
          var left = self._ensureRoom(data.left);
          left.joined = false;
          if (self.currentRoom === data.left) self.currentRoom = null;
          self._resolvePending('leave:' + data.left, null, left);
        }
      })
      .catch(function (err) {
        self._debug('send failed', err);
        // nothing was added locally, so say it out loud rather than let the
        // message vanish without a trace
        self.emit('send:failed', { t: message.t, room: message.room || null, text: message.text || null });
      });
  };

  /* ------------------------------ send ------------------------------ */

  Client.prototype._send = function (message) {
    if (this.transport === 'ws' && this.socket && this.socket.readyState === 1) {
      try {
        this.socket.send(JSON.stringify(message));
        return true;
      } catch (err) {
        this._debug('socket send failed', err);
      }
    }
    if (this.transport === 'poll' && this.connected) {
      this._post(message);
      return true;
    }
    this._queue.push(message);
    if (!this._connectPromise && !this.connected) this.connect();
    return false;
  };

  Client.prototype._flush = function () {
    var queued = this._queue.splice(0, this._queue.length);
    for (var i = 0; i < queued.length; i += 1) this._send(queued[i]);
  };

  /* ------------------------------ rooms ----------------------------- */

  Client.prototype._ensureRoom = function (name) {
    var key = String(name == null ? '' : name);
    if (!this.rooms[key]) this.rooms[key] = new Room(this, key);
    return this.rooms[key];
  };

  Client.prototype.room = function (name) {
    return this._ensureRoom(name);
  };

  Client.prototype.newRoom = function (name) {
    var room = this._ensureRoom(name);
    var self = this;
    this.connect().then(function () {
      self._send({ t: 'create', room: room.name });
    });
    return room;
  };

  Client.prototype.connectRoom = function (name) {
    var room = this._ensureRoom(name);
    if (this.connected && room.joined) return Promise.resolve(room);

    var self = this;
    return this.connect().then(function () {
      return new Promise(function (resolve, reject) {
        var key = 'join:' + room.name;
        var timer = setTimeout(function () {
          delete self._pending[key];
          reject(new Error('wirestring: timed out joining room "' + room.name + '"'));
        }, REQUEST_TIMEOUT_MS);

        self._pending[key] = {
          resolve: function () {
            clearTimeout(timer);
            resolve(room);
          },
          reject: reject
        };

        self.currentRoom = room.name;
        self._send({ t: 'join', room: room.name });
      });
    });
  };

  Client.prototype.leaveRoom = function (name) {
    var room = this._ensureRoom(name);
    if (!this.connected) {
      room.joined = false;
      return Promise.resolve(room);
    }
    var self = this;
    return new Promise(function (resolve) {
      var key = 'leave:' + room.name;
      var timer = setTimeout(function () {
        delete self._pending[key];
        resolve(room);
      }, REQUEST_TIMEOUT_MS);

      room.joined = false;
      if (self.currentRoom === room.name) self.currentRoom = null;

      self._pending[key] = {
        resolve: function () {
          clearTimeout(timer);
          resolve(room);
        },
        reject: resolve
      };

      self._send({ t: 'leave', room: room.name });
    });
  };

  /** Send to the current room, or to an explicit room name. */
  Client.prototype.send = function (text, roomName) {
    return this.sendTo(roomName || this.currentRoom || 'lobby', text);
  };

  Client.prototype.sendTo = function (roomName, text) {
    var room = this._ensureRoom(roomName);
    var body = String(text == null ? '' : text);
    if (!body.trim()) return this;

    // Deliberately no local copy. The worker sends the message back to
    // everyone including the sender, so there is exactly one thing that puts a
    // line on the board and nothing to deduplicate against.
    this._send({ t: 'chat', room: room.name, text: body });
    return this;
  };

  Client.prototype.members = function (roomName) {
    if (!roomName) return this.members;
    return this._ensureRoom(roomName).members;
  };

  Client.prototype._resolvePending = function (key, err, value) {
    var entry = this._pending[key];
    if (!entry) return;
    delete this._pending[key];
    if (err) entry.reject(err);
    else entry.resolve(value);
  };

  /* ---------------------------- incoming ---------------------------- */

  Client.prototype._onData = function (raw) {
    var data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      return;
    }
    if (!data || typeof data !== 'object') return;
    if (data.type === 'welcome') return this._applyWelcome(data);
    this._handleEvent(data);
  };

  Client.prototype._applyWelcome = function (data) {
    if (data.clientId) this.clientId = data.clientId;
    if (data.name) this.name = data.name;
    this.globals = data.globals || {};
    this.members = data.members || [];

    var self = this;
    (data.rooms || []).forEach(function (entry) {
      self._ensureRoom(entry.name);
    });

    if (data.room) {
      var current = this._ensureRoom(data.room);
      current.joined = true;
      current.members = this.members;
      this.currentRoom = data.room;
      this.defaultRoom = null;
    }

    this.connected = true;
    this._retry = 0;
    this.emit('connect', { transport: this.transport, clientId: this.clientId });
    this.emit('globals', this.globals);

    if (Array.isArray(data.history)) {
      data.history.forEach(function (event) {
        self._handleEvent(event);
      });
    }

    this._flush();
    this._resolveConnect();

    // a reconnect comes back with no room, so rejoin the one we were in
    if (!data.room && this.currentRoom) {
      var restoreRoom = this._ensureRoom(this.currentRoom);
      if (!restoreRoom.joined) this._send({ t: 'join', room: restoreRoom.name });
    }

    if (this.defaultRoom) {
      var roomName = this.defaultRoom;
      this.defaultRoom = null;
      this.connectRoom(roomName).catch(function () {});
    }
  };

  Client.prototype._handleEvent = function (event) {
    if (!event || typeof event !== 'object') return;
    if (typeof event.seq === 'number' && event.seq > this.seq) this.seq = event.seq;

    switch (event.type) {
      case 'global': {
        this.globals[event.name] = event.value;
        this.emit('global', event);
        this.emit('global:' + event.name, event.value, event);
        this.global.emit('change', {
          name: event.name,
          value: event.value,
          created: Boolean(event.created),
          from: event.from
        });
        this.global.emit('change:' + event.name, event.value);
        break;
      }
      case 'global:delete': {
        delete this.globals[event.name];
        this.emit('global:delete', event);
        this.global.emit('change', { name: event.name, value: undefined, deleted: true });
        this.global.emit('change:' + event.name, undefined);
        break;
      }
      case 'globals': {
        this.globals = event.globals || {};
        this.emit('globals', this.globals);
        break;
      }
      case 'chat': {
        var chatRoom = this._ensureRoom(event.room);
        // joining hands over the room history, and the log replay can carry the
        // same messages again. seq is the identity, so a message is shown once
        // no matter which path reaches us first
        if (typeof event.seq === 'number') {
          if (chatRoom.lastSeq && event.seq <= chatRoom.lastSeq) break;
          chatRoom.lastSeq = event.seq;
        }
        chatRoom.history.push(event);
        if (chatRoom.history.length > 100) chatRoom.history.shift();
        chatRoom.emit('message', event);
        this.emit('chat', event);
        break;
      }
      case 'presence': {
        var members = event.members || [];
        if (event.room) {
          var presenceRoom = this._ensureRoom(event.room);
          presenceRoom.members = members;
          presenceRoom.emit('presence', members);
        }
        this.members = members;
        this.emit('presence', event);
        break;
      }
      case 'system': {
        if (event.room) this._ensureRoom(event.room).emit('system', event);
        this.emit('system', event);
        break;
      }
      case 'joined': {
        var joinedRoom = this._ensureRoom(event.room);
        joinedRoom.joined = true;
        joinedRoom.members = event.members || joinedRoom.members;
        this.currentRoom = event.room;
        this.emit('joined', event);
        this._resolvePending('join:' + event.room, null, joinedRoom);
        break;
      }
      case 'left': {
        var leftRoom = this._ensureRoom(event.room);
        leftRoom.joined = false;
        this.emit('left', event);
        this._resolvePending('leave:' + event.room, null, leftRoom);
        break;
      }
      case 'rooms': {
        var self = this;
        (event.rooms || []).forEach(function (entry) {
          self._ensureRoom(entry.name);
        });
        this.emit('rooms', event.rooms);
        break;
      }
      case 'pong': {
        this._lastPong = Date.now();
        break;
      }
      case 'error': {
        this.emit('error', event);
        break;
      }
      default: {
        this.emit('event', event);
      }
    }
  };

  /* --------------------------- housekeeping -------------------------- */

  Client.prototype._startPing = function () {
    var self = this;
    this._stopPing();
    this._lastPong = Date.now();
    this._pingTimer = setInterval(function () {
      if (!self.socket || self.socket.readyState !== 1) return;
      if (Date.now() - self._lastPong > PING_MS * 2.5) {
        self._debug('ping timeout');
        try {
          self.socket.close(4000, 'ping timeout');
        } catch (err) {
          /* ignore */
        }
        return;
      }
      try {
        self.socket.send(JSON.stringify({ t: 'ping' }));
      } catch (err) {
        /* ignore */
      }
    }, PING_MS);
  };

  Client.prototype._stopPing = function () {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  };

  Client.prototype._scheduleReconnect = function () {
    var self = this;
    var delay = Math.min(1000 * Math.pow(2, this._retry), 15000);
    this._retry += 1;
    this.emit('reconnecting', { attempt: this._retry, delay: delay });

    setTimeout(function () {
      if (self._closing || self.connected) return;
      self._reconnects += 1;
      if (self._wsAllowed) return self._openWebSocket();
      if (self.transport === 'poll') return self._pollLoop();
      self._startPolling();
    }, delay);
  };

  Client.prototype._resolveConnect = function () {
    if (!this._connectResolve) return;
    var resolve = this._connectResolve;
    this._connectResolve = null;
    this._connectReject = null;
    resolve(this);
  };

  Client.prototype._failConnect = function (err) {
    this._connectPromise = null;
    if (this._connectReject) {
      var reject = this._connectReject;
      this._connectReject = null;
      this._connectResolve = null;
      reject(err);
    }
    this.emit('error', {
      type: 'error',
      message: 'connect_failed',
      detail: String((err && err.message) || err)
    });
  };

  Client.prototype._debug = function () {
    if (!this.opts.debug) return;
    var args = Array.prototype.slice.call(arguments);
    args.unshift('[wirestring]');
    console.log.apply(console, args);
  };

  /* ------------------------------------------------------------------ *
   * public facade
   * ------------------------------------------------------------------ */

  var api = {
    version: VERSION,
    Client: Client,
    Room: Room,

    /**
     * The default server: the first worker you connected. Every module level
     * function uses it unless you pass a different one.
     */
    client: null,
    lastLimit: null,
    servers_: [],
    _turn: 0,

    /**
     * Connect to a worker. What comes back is that server's handle: its own
     * rooms, its own globals, its own poll loop. Connect as many as you like.
     *
     *   var home = await wirestring.connectWorker('https://a.workers.dev');
     *   var alt  = await wirestring.connectWorker('https://b.workers.dev');
     *   alt.global.setGlobal('round', 2);
     *
     * Connecting the same worker twice replaces the first connection rather than
     * running two poll loops that both deliver every message.
     */
    connectWorker: function (workerUrl, options) {
      var url = normalizeWorkerUrl(workerUrl);
      var previous = api.server(url);
      if (previous) forget(previous);

      var client = new Client(url, options);
      client.url = url;
      client.label = (options && options.label) || url.replace(/^https?:\/\//, '');
      api.servers_.push(client);
      if (!api.client) api.client = client;
      // a server that never came up must not sit in the list pretending to be
      // usable: pickServer would hand out a dead worker for the next game
      return client.connect().catch(function (err) {
        forget(client);
        throw err;
      });
    },

    /**
     * Connect several workers at once. Failures are reported, not thrown, so one
     * account that is out of allowance cannot stop the others from coming up.
     *
     *   var pool = await wirestring.connectServers([a, b, c]);
     *   pool.servers   // the ones that answered
     *   pool.failed    // [{ url, message }]
     */
    connectServers: function (workerUrls, options) {
      var urls = workerUrls || [];
      return Promise.all(urls.map(function (url) {
        return api.connectWorker(url, options).then(function (server) {
          return { ok: true, server: server };
        }, function (err) {
          return { ok: false, url: url, message: String((err && err.message) || err) };
        });
      })).then(function (results) {
        var servers = [];
        var failed = [];
        results.forEach(function (result) {
          if (result.ok) servers.push(result.server);
          else failed.push({ url: result.url, message: result.message });
        });
        return { servers: servers, failed: failed };
      });
    },

    /**
     * A server by handle, by label, by the name the worker calls itself, or by
     * URL. No argument gives the default server (the first one that connected).
     */
    server: function (ref) {
      if (ref && typeof ref === 'object' && typeof ref.close === 'function') return ref;
      if (ref === undefined || ref === null || ref === '') return api.client;

      var text = String(ref).trim();
      var i;
      // a label is whatever the page called it, so try that before assuming URL
      for (i = 0; i < api.servers_.length; i += 1) {
        var candidate = api.servers_[i];
        if (candidate.label && candidate.label.toLowerCase() === text.toLowerCase()) return candidate;
        if (candidate.serverName && candidate.serverName.toLowerCase() === text.toLowerCase()) return candidate;
      }

      var url;
      try {
        url = normalizeWorkerUrl(text);
      } catch (err) {
        return null;
      }
      for (i = 0; i < api.servers_.length; i += 1) {
        if (api.servers_[i].url === url) return api.servers_[i];
      }
      return null;
    },

    /** Every server you connected, in the order you connected them. */
    servers: function () {
      return api.servers_.slice();
    },

    /**
     * The servers that are up and not currently at a limit. This is the list a
     * page should offer for a new game.
     */
    healthy: function (list) {
      var pool = api.servers_;
      if (list && list.length) {
        pool = [];
        list.forEach(function (ref) {
          var found = api.server(ref);
          if (found) pool.push(found);
        });
      }
      return pool.filter(function (server) {
        return server.connected && !server.limited;
      });
    },

    /**
     * Pick a server to put a new game on: round robin over the ones that are not
     * currently at a limit. Returns null when they all are.
     *
     *   var host = wirestring.pickServer();
     *   host.global.newGlobal('game:1', table);
     */
    pickServer: function (list) {
      var pool = [];
      if (list && list.length) {
        list.forEach(function (ref) {
          var found = api.server(ref);
          if (found) pool.push(found);
        });
      } else {
        pool = api.servers_.slice();
      }
      // connected and not limited: a server still dialling in is not a home for
      // somebody's game, and one at its daily wall will refuse the first move
      var usable = pool.filter(function (server) {
        return server.connected && !server.limited;
      });
      if (!usable.length) return null;
      api._turn = (api._turn + 1) % usable.length;
      return usable[api._turn];
    },

    on: function (event, fn, server) {
      resolveClient(server).on(event, fn);
      return api;
    },

    off: function (event, fn, server) {
      resolveClient(server).off(event, fn);
      return api;
    },

    newRoom: function (name, server) {
      return resolveClient(server).newRoom(name);
    },

    connectRoom: function (name, server) {
      return resolveClient(server).connectRoom(name);
    },

    leaveRoom: function (name, server) {
      return resolveClient(server).leaveRoom(name);
    },

    room: function (name, server) {
      return resolveClient(server).room(name);
    },

    rooms: function (server) {
      var client = resolveClient(server);
      var out = [];
      for (var key in client.rooms) {
        if (Object.prototype.hasOwnProperty.call(client.rooms, key)) out.push(client.rooms[key]);
      }
      return out;
    },

    send: function (text, roomName, server) {
      var client = resolveClient(server);
      return client.sendTo(roomName || client.currentRoom || 'lobby', text);
    },

    /**
     * True globals, per server. The last argument is which server to talk to, so
     * two accounts can hold two different worlds at the same time.
     */
    global: {
      newGlobal: function (name, value, server) {
        return resolveClient(server).global.newGlobal(name, value);
      },
      getGlobal: function (name, server) {
        return resolveClient(server).global.getGlobal(name);
      },
      setGlobal: function (name, value, server) {
        return resolveClient(server).global.setGlobal(name, value);
      },
      deleteGlobal: function (name, server) {
        return resolveClient(server).global.deleteGlobal(name);
      },
      has: function (name, server) {
        return resolveClient(server).global.has(name);
      },
      all: function (server) {
        return resolveClient(server).global.all();
      },
      onChange: function (name, fn, server) {
        return resolveClient(server).global.onChange(name, fn);
      },
      refresh: function (server) {
        return resolveClient(server).global.refresh();
      }
    },

    /** Legacy alias kept so older snippets keep working. */
    createGlobalVariable: function (name, value, server) {
      return api.global.newGlobal(name, value, server);
    },

    isConnected: function (server) {
      var client = api.server(server);
      return Boolean(client && client.connected);
    },

    transport: function (server) {
      var client = api.server(server);
      return client ? client.transport : null;
    },

    /**
     * Everything you need to tell "the network is bad" apart from "this page is
     * running a stale copy". Check version first: if it is not what you put in
     * the repo, the browser is serving a cached file.
     */
    diagnostics: function (server) {
      var c = api.server(server);
      if (!c) return { version: VERSION, connected: false, transport: null, servers: [] };
      return {
        version: VERSION,
        url: c.url,
        connected: c.connected,
        transport: c.transport,
        wsAllowed: c._wsAllowed,
        clientId: c.clientId,
        name: c.name,
        room: c.currentRoom || null,
        seq: c.seq,
        limited: c.limited ? c.limited.kind : null,
        reconnects: c._reconnects,
        msSinceLastPoll: c._lastPollOk ? Date.now() - c._lastPollOk : null,
        serverName: c.serverName || null,
        label: c.label || null,
        holdMs: c.holdMs,
        servers: api.servers_.map(function (s) {
          return {
            url: s.url,
            label: s.label || null,
            serverName: s.serverName || null,
            connected: s.connected,
            limited: s.limited ? s.limited.kind : null
          };
        })
      };
    },

    /** Close one server, or all of them when given nothing. */
    disconnect: function (server) {
      if (server) {
        var one = api.server(server);
        if (one) forget(one);
        return;
      }
      api.servers_.slice().forEach(forget);
      api.client = null;
    }
  };

  /** Drop a server: stop its polling and take it out of the list. */
  function forget(client) {
    try { client.close(); } catch (err) { /* already gone */ }
    var at = api.servers_.indexOf(client);
    if (at !== -1) api.servers_.splice(at, 1);
    if (api.client === client) api.client = api.servers_[0] || null;
  }

  function resolveClient(ref) {
    var client = api.server(ref);
    if (client) return client;
    if (ref) throw new Error('wirestring: no server for "' + String(ref) + '"');
    throw new Error(
      'wirestring: call wirestring.connectWorker("https://your-worker.workers.dev") first'
    );
  }

  root.Wirestring = api;
  root.wirestring = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);

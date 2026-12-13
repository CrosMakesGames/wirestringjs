# wirestring

Quick setup
1. Create a worker
2. Paste in the contents of 'worker.js'
3. Create a D1SQLLite database, name it whatever.
4. Go to the worker's setting and add a binding
5. Variable name: **WIRESTRING_DB**
6. D1 Database: select the one you made on step 3
7. Runtime variable and secrets, create a variable
8. Key: **ALLOWED_ORIGINS**
9. Value: Your site's domain. You dont need to make a variable if you want wildcard management (fine for small games, definitely not for chatrooms or account management systems)
10. Make the frontend and link the worker's url. Then your done.


***
Realtime rooms and shared variables for static pages, on one Cloudflare Worker
or on many. No build step, no dependencies, no server of your own.

Two files:

| File | Goes where |
| --- | --- |
| `wirestring.js` | your page, from a `<script>` tag |
| `worker.js` | Cloudflare, pasted into a Worker bound to a D1 database |

Every deployment of `worker.js` is one **server**. A page can connect to as many
servers as you can deploy, and every function takes the server it should talk to.

---

## Setup: one server

Everything below is the Cloudflare dashboard. No CLI, no account setup.

1. **Create the Worker.** Workers & Pages, Create, Worker. Name it, Deploy.
2. **Create the database.** Storage & Databases, D1 SQL Database, Create.
   Name it anything, for example `wirestring`.
3. **Bind it.** Back in the Worker: Settings, Bindings, Add, D1 database.
   Variable name `WIRESTRING_DB`, database the one from step 2.
4. **Allow your page.** Settings, Variables and Secrets, Add, Text.
   `ALLOWED_ORIGINS = https://your-site.github.io`
   Use `*` while experimenting, then lock it down.
5. **Paste the worker.** Edit code, select everything, paste all of `worker.js`,
   Deploy.
6. **Check it.** Open `https://your-worker.workers.dev/health`.
   You want `"databaseBound": true`.

Then in your page:

```html
<script src="https://cdn.jsdelivr.net/gh/crosmakesgames/wirestringjs@main/wirestring.js"></script>
<script>
  (async () => {
    const server = await wirestring.connectWorker('https://your-worker.workers.dev', {
      name: 'crosby'
    });
    const room = await wirestring.connectRoom('lobby', server);
    room.on('message', (m) => console.log(m.name, m.text));
    room.send('hello world');
  })();
</script>
```

Tables are created on the first request. Nothing else to run.

## Setup: many servers

The free plan gives each Cloudflare **account** 100,000 Worker requests and
100,000 D1 rows written per day. Those limits are per account, not per worker, so
ten workers on one account share one allowance. Capacity only stacks when the
servers live on **different accounts**.

So: repeat steps 1 to 6 on another account, give each new worker a `SERVER_NAME`
that says where it is, and connect them all in the page.

```js
// one at a time, when you want a short label for each
const eu = await wirestring.connectWorker('https://game-eu.workers.dev', { name: 'crosby', label: 'eu' });
const us = await wirestring.connectWorker('https://game-us.workers.dev', { name: 'crosby', label: 'us' });
```

```js
// or all at once, when the worker name is label enough
const pool = await wirestring.connectServers([
  'https://game-eu.workers.dev',
  'https://game-us.workers.dev',
  'https://game-au.workers.dev'
], { name: 'crosby' });

pool.servers;  // the ones that answered, in order
pool.failed;   // [{ url, message }] for the ones that did not
```

One server being down or out of allowance never stops the others from coming up.
`connectServers` reports failures instead of throwing.

A game then belongs to one server for its whole life, and every call says which:

```js
const host = wirestring.pickServer();          // round robin over healthy servers
const table = { game: 'pool', seats: 2 };

host.global.newGlobal('table:42', table);      // lives on that server only
wirestring.global.getGlobal('table:42', host); // the table, on that server
wirestring.global.getGlobal('table:42', 'us'); // undefined, it is not there
```

Store the server URL with the game (in your URL, in localStorage, anywhere) so a
reload rejoins the same one. `wirestring.pickServer()` skips servers that are
disconnected or currently at a limit, and returns `null` when none are usable.

---

# Documentation

## Connecting

### `wirestring.connectWorker(url, options)` → `Promise<Client>`

Connects to one worker and resolves with that server's handle. Connecting the
same URL twice replaces the first connection rather than running two poll loops.

| option | default | meaning |
| --- | --- | --- |
| `name` | `guest-xxxx` | the name other players see |
| `label` | the host name | what you call this server, usable as `server` anywhere |
| `room` | none | join this room as soon as it connects |
| `presence` | `false` | keep the online member list alive. Costs a row write per heartbeat |
| `transport` | `auto` | `auto`, `poll`, or `ws` |
| `pollFallback` | `true` | fall back to polling when WebSockets fail |
| `reconnect` | `true` | reconnect after a dropped connection |
| `debug` | `false` | log what the client is doing |
| `onLimited` | none | called with `{kind, reason, message, retryAt, retryIn}` |
| `onResumed` | none | called when a limit has passed and the client retries |

### `wirestring.connectServers(urls, options)` → `Promise<{servers, failed}>`

Connects several workers at once. The same options are used for each. Failures
come back in `failed` with a readable message.

### `wirestring.server(ref)`

Finds a connected server by handle, label, worker name, or URL. No argument gives
the default server, which is the first one that connected. Returns `null` if
nothing matches.

### `wirestring.servers()` and `wirestring.healthy()`

Every server you connected, in order, and the subset that is connected and not at
a limit. Offer `healthy()` in a server picker.

### `wirestring.pickServer(list?)`

Round robin over the usable servers. Pass an array of handles, labels or URLs to
choose from a subset. Returns `null` when nothing is usable.

### `wirestring.disconnect(server?)`

Closes one server, or all of them when given nothing. A disconnected server is
removed from the list.

## The server argument

Every function below takes the server as its **last** argument: a handle from
`connectWorker`, a label, or a URL. Leave it out and the default server is used.

```js
wirestring.send('hello', 'lobby', 'eu');
wirestring.connectRoom('lobby', server);
wirestring.global.getGlobal('round', 'us');
```

## Rooms

| call | does |
| --- | --- |
| `wirestring.room(name, server)` | the room object, without joining |
| `wirestring.connectRoom(name, server)` | joins, resolves with the room |
| `wirestring.leaveRoom(name, server)` | leaves |
| `wirestring.newRoom(name, server)` | creates it if it does not exist |
| `wirestring.rooms(server)` | every room this client has touched |
| `wirestring.send(text, room, server)` | send a message to a room |

A `Room` has `send(text)`, `leave()`, `members`, `memberNames()`,
`history`, `joined`, and `getGlobal(name)`.

```js
room.on('message', (m) => {
  m.text;  // what was said
  m.name;  // who said it
  m.from;  // that player's client id
  m.seq;   // position in the log, use it to drop duplicates
  m.at;    // ms timestamp
});
room.on('presence', (members) => {});
room.on('system', (event) => {});
```

## Shared variables

These are real shared variables: write on one page, every page on that server
sees the new value, and the value survives a reload because it lives in D1. Each
server keeps its own set, so `round` on one server has nothing to do with `round`
on another.

| call | does |
| --- | --- |
| `global.newGlobal(name, value, server)` | create it. An existing name keeps its value |
| `global.getGlobal(name, server)` | the current value, from the local cache |
| `global.setGlobal(name, value, server)` | write it, everyone is told |
| `global.deleteGlobal(name, server)` | remove it |
| `global.has(name, server)` | whether it exists |
| `global.all(server)` | every variable as a plain object |
| `global.onChange(name, fn, server)` | watch one variable, or all of them |
| `global.refresh(server)` | ask the worker for the current set |

```js
wirestring.global.newGlobal('table:42', { turn: 'white', board: [] }, host);
wirestring.global.onChange('table:42', (table) => draw(table), host);
wirestring.global.setGlobal('table:42', nextTable, host);
```

`getGlobal` reads the local copy, which is kept up to date by the event stream. A
value written by another player arrives as an event within about a second.

## Client handle

`connectWorker` resolves with this, and it is the same object you pass as
`server`. Useful directly when a page only ever talks to one worker.

```js
server.label;        // what you called it
server.serverName;   // what the worker calls itself (SERVER_NAME)
server.url;
server.clientId;
server.name;
server.connected;
server.limited;      // null, or {kind, reason, retryAt, retryIn}
server.holdMs;       // how long its polls hang, from /health

server.connectRoom(name);
server.leaveRoom(name);
server.room(name);
server.send(text, roomName);
server.sendTo(roomName, text);
server.global.setGlobal(name, value);
server.clearLimit();  // stop waiting for the allowance to reset, retry now
server.close();
```

## Events

On a client handle, or on `wirestring` for the default server
(`wirestring.on('connect', fn, server)`).

| event | when |
| --- | --- |
| `connect` | the first poll landed, you are live |
| `disconnect` | the connection dropped |
| `reconnecting` | a retry is scheduled, with `{attempt, delay}` |
| `transport` | `'poll'` or `'ws'`, once chosen |
| `message` / `chat` | a room message (also on the room) |
| `global` | any shared variable changed |
| `global:name` | one variable changed, with its value |
| `presence` | the member list changed |
| `system` | someone joined or left |
| `limited` | the server is at its limit |
| `send:failed` | a message never reached the worker |
| `gap` | events were pruned past your cursor |
| `health` | the `/health` reply, at connect time |

## Errors and limits

When a server runs out of its daily allowance it answers `503` with
`error: 'limited'`, `kind: 'quota'`, a `reason` (`row_writes`, `row_reads`, or
`storage`) and `retryAt`. A burst of traffic answers `429` with
`kind: 'rate_limit'`. The client stops polling, marks `server.limited`, emits
`limited`, and retries on its own when the wait is over. In a page with several
servers, `healthy()` and `pickServer()` skip that server until it clears.

Other refusals say exactly what to fix: `origin_not_allowed` (add the origin to
`ALLOWED_ORIGINS`), `missing_origin` (add `null` for `file://` pages),
`missing_database_binding` (the D1 binding is missing or misnamed).

`wirestring.diagnostics(server)` returns the version, transport, client id, room,
cursor, and the state of every server. Check `version` first when a page behaves
like it is running an old copy.

## Worker settings

| variable | default | meaning |
| --- | --- | --- |
| `WIRESTRING_DB` | required | the D1 binding |
| `ALLOWED_ORIGINS` | `*` | comma separated origins, `*` for any |
| `SERVER_NAME` | `server-1` | this server's name, shown in `/health` and on the handle |
| `POLL_HOLD_MS` | `20000` | how long a poll may hang, 1000 to 30000 |
| `EVENT_KEEP` | `0` | events to keep in the log, `0` keeps all |

`POLL_HOLD_MS` is the capacity dial. A held poll returns the moment something
happens (checks run every 250ms for the first 1.5s, then every 1.5s), so a longer
hold costs nothing in latency, it only means fewer requests per player per
minute. See the table below.

`EVENT_KEEP` keeps the log from growing forever. Every deleted row is a row
written, so a bounded log costs about a third of the write budget. Leave it at 0
until storage, not writes, is your problem.

Endpoints, if you want to curl them: `GET /health` (`?deep=1` to probe every
database call), `GET /poll`, `POST /send`.

---

# How many games per day

A turn is one move by one player: one `POST /send`, which writes the state row
and one event row, and the event row also touches the room index. Cloudflare
counts three rows written for that. Polls are the bigger cost, because every
connected player keeps one held request in flight.

Assumptions, all of them adjustable:

- Workers Free plan, one account: 100,000 requests/day, 100,000 rows written/day,
  5,000,000 rows read/day. Limits reset at 00:00 UTC.
- `POLL_HOLD_MS` at the default 20000, so a connected player costs 3 requests per
  minute.
- Both players stay connected for the whole game and nothing else runs on the
  account.
- Game lengths: chess 30 min, checkers 15 min, 8-ball 8 min, tic-tac-toe 2 min.

Reads never bind: a move reads about two rows, and a fresh connection reads at
most a hundred. That limit exists to catch a query that scans a table, which is
why the worker checks its schema with one row instead of seven statements.

| Game | Moves per game | Requests per game | Rows written per game | Games/day by requests | Games/day by writes | Plan for (70% of the limit) |
| --- | --- | --- | --- | --- | --- | --- |
| Chess | 80 | 260 | 240 | 380 | 410 | **270** |
| Checkers | 40 | 130 | 120 | 770 | 830 | **540** |
| 8-ball pool | 20 | 70 | 60 | 1,470 | 1,660 | **1,030** |
| Tic-tac-toe | 8 | 20 | 24 | 5,000 | 4,160 | **2,900** |

That is **per server**, meaning per Cloudflare account. Three servers on three
accounts give three times those numbers. Three servers on one account still give
those numbers once, because the allowance is shared.

Two things move the numbers a lot:

- **The hold time.** At `POLL_HOLD_MS = 30000` a player costs 2 requests a minute
  instead of 3, which is roughly a third more games on long games.
- **Idle players.** Somebody sitting in a lobby for an hour costs about 180
  requests without playing at all. Close the connection when a player leaves the
  table, and do not keep a poll loop open on a menu screen.

Storage is the last thing to worry about: a turn writes a few hundred bytes, so
a 500 MB database (the free per-database limit) holds well over a million turns.

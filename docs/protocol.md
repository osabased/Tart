# Tart bridge protocol

Everything the Studio plugin needs to do.

## The shape of it

```
  Claude  <--- MCP over stdio --->  Tart server  <--- WebSocket --->  Studio plugin
                                  (node, on your PC)                   (your Luau)
```

The server listens on `ws://127.0.0.1:8792`. Your plugin dials in — the server never
reaches out, so it doesn't care whether Studio is open.

**Your plugin owns the tools.** You write them in Luau with their own names, descriptions
and schemas, hand the list to the server when you connect, and Claude can call them. The
server adds a few of its own (`tart_status`, `query`, `define`, `libs`, `open`, `close`, `save`, `sync`, `publish`, `key`) and never needs
editing to add yours.

But for the `part` and `peer` frames below, every message both ways is one JSON object, [JSON-RPC 2.0](https://www.jsonrpc.org/specification)
shaped: `{jsonrpc, id, method, params}` going out, `{jsonrpc, id, result}` or
`{jsonrpc, id, error}` coming back.

## What the plugin has to do

1. Get the token in (once, by hand — see below).
2. Open a WebSocket to `ws://127.0.0.1:8792`.
3. Send `session/hello` with the token, protocol version, your place identity, and your tools.
4. Wait for `tool/call` messages and reply to each with the matching `id`.
5. Reconnect with backoff when the socket drops.

That's the whole job. The rest — progress, re-registering — is
optional and can wait until the basics work.

## Getting the token in

The server writes a random token to `%USERPROFILE%\.tart\token` and reuses it forever.
Anything that connects with it can drive your place, so the socket won't talk without it.

**A Studio plugin can't read files**, so the token has to get there by hand once:

```
cd server
npm run token
```

Paste that into the Token field of the plugin's panel, which keeps it with `plugin:SetSetting("token", …)`, so you only do
this once per machine.

## Opening the socket

```lua
local HttpService = game:GetService("HttpService")

local client = HttpService:CreateWebStreamClient(Enum.WebStreamClientType.WebSocket, {
	Url = "ws://127.0.0.1:8792",
})
```

Three things that matter here:

- The type has to be `WebSocket`. `Send()` is a **no-op** on `SSE` and `RawStream`, so the
  other two can't reply to a tool call at all.
- There's a [cap of four live stream clients](https://create.roblox.com/docs/reference/engine/classes/HttpService#CreateWebStreamClient),
  measured to be four for each DataModel, shared by every plugin in it.
  `Close()` the old one before you reconnect or you'll run out.
- Don't add an `Origin` header. The server refuses any but a `roblox.com` one, because a
  webpage can reach localhost and a plugin never sends it.

You get four events: `Opened(statusCode, headers)`, `MessageReceived(message)`,
`Error(statusCode, message)`, `Closed()`.

## 1. `session/hello` — the handshake

Must be your **first** message, within 5 seconds of connecting, or the socket closes.

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "session/hello",
  "params": {
    "token": "…the token you pasted…",
    "protocolVersion": 6,
    "sessionId": "b1e7…",
    "placeId": "1234567890",
    "placeName": "My Game",
    "tools": []
  }
}
```

The server replies:

```json
{ "jsonrpc": "2.0", "id": 1, "result": { "ok": true, "protocolVersion": 6, "maxMessageBytes": 67108864 } }
```

`maxMessageBytes` is the largest message this server takes. Past 8 MB it must be sent in pieces. Send the pieces in order, each as its own
frame: `part <name> <index> <count> <text>`, with a `name` of up to 32 letters and digits that no other unfinished message
uses, and `index` counting from 1. The texts joined are the message. The server sends messages past 4 MB the same way.

**`protocolVersion` is required and must be `6`.** The plugin and the server ship together, so any other version is
refused at the handshake, with an error that names both and says to update both from the same clone. An edit window's
connection stays open after that error, for `updates/check` and the `update-apply` methods only (section 10). The server
refuses anything else it sends. What this takes stays the same across versions; `server/src/protocol.ts` lists it.

**`sessionId` identifies this Studio window**, and it's what the server keys sessions on.
Generate one when your plugin loads and reuse it for every reconnect in that window:

```lua
local sessionId = HttpService:GenerateGUID(false)
```

Don't persist it with `plugin:SetSetting` — two Studio windows would share it and fight.
Keeping it per window is what lets you open the same place twice and have both show up.

Reconnecting with a `sessionId` that's already connected **replaces** the old session and
closes its socket with `4000`, so a plugin reload can't leave a zombie holding your tool
names.

`placeId` and `placeName` are for display and caching — how tools are named and grouped for
Claude. `placeId` must be a non-empty string; `tostring(game.PlaceId)` works, but an unsaved
place has a `PlaceId` of `0`. Tart derives an id from the file name for a local file, and falls back to a
GUID stored in `plugin:GetSetting` for a place that has neither.

## 2. Tool definitions

One entry per tool, in `hello` and in `tools/changed`:

```json
{
  "name": "insert_part",
  "description": "Inserts an anchored part at a world position.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "position": { "type": "array", "items": { "type": "number" }, "description": "x, y, z" }
    },
    "required": ["position"]
  },
  "outputSchema": {
    "type": "object",
    "properties": { "path": { "type": "string" } }
  },
  "tags": { "destructive": false, "idempotent": true },
  "timeoutMs": 60000
}
```

| Field | Rules |
|---|---|
| `name` | `[A-Za-z0-9_-]`, 1–64 chars, unique within your place |
| `description` | Non-empty. Claude reads this to decide when to use the tool — write it for a person |
| `inputSchema` | A JSON Schema object. Forwarded to Claude untouched |
| `outputSchema` | Optional JSON Schema for structured results. See `structuredContent` below |
| `example` | Optional. One line of usage that `tart.help` shows |
| `tags` | Optional. What the tool does to the place — see the next section |
| `timeoutMs` | Optional. Overrides the 30s default for this one tool |

Check the arguments yourself, and return an error result when they're wrong. Only calls from `execute` are held against the
schema first, and only at the top level: names, required ones, kinds, enums and most limits (`findArgumentProblem`).

A malformed entry rejects the **whole** registration, so nothing half-registers. Tart's plugin therefore checks each one
first (`Bridge/Registry.luau`): a bad tool is left out and named in Studio's Output.

In Luau that is the `Definition` table of a module in `src/plugin/Tools`, beside `Run(arguments, call)`, which returns the
`result` below.

## Tags — telling Claude what a tool does

All optional, all default to unset. They become MCP annotations, which clients use to decide
what to run freely and what to confirm first. Worth setting on anything that writes.

| Tag | Meaning |
|---|---|
| `title` | A friendlier display name than the tool's id |
| `readOnly` | The tool changes nothing. Safe to call whenever |
| `destructive` | It can destroy or overwrite existing work |
| `idempotent` | Running it twice with the same arguments is the same as running it once |
| `external` | It reaches outside the place — HTTP, the Creator Store, the filesystem |
| `internal` | Other tools can call it, and Claude never sees it |

```lua
tags = { title = "Insert Part", destructive = false, idempotent = true }
```

A misspelled tag is an error rather than being ignored, since a silently-dropped
`readonly` would be worse than a loud failure.

### `idempotent` also buys you retry safety

Tag a tool `idempotent` and the server adds a `retryKey` string argument to the schema
Claude sees, and remembers what each key returned for five minutes. A retry with the same `retryKey` and the same
arguments gets the first result back and **your tool doesn't run again**. Your Luau has nothing to do for it.

Only a call that got its reply is remembered. One that timed out or lost its session runs again.

## 3. `tool/call` — the server asks you to run something

```json
{ "jsonrpc": "2.0", "id": "9f2c41aa-7", "method": "tool/call",
  "params": { "name": "insert_part", "arguments": { "position": [0, 5, 0] }, "remainingMs": 899000 } }
```

`remainingMs` is how long the caller can still wait for it, whatever progress it reports. Don't start a call,
or a further step of one, once that has passed.

Reply with the **same `id`**:

```json
{ "jsonrpc": "2.0", "id": "9f2c41aa-7",
  "result": { "content": [{ "type": "text", "text": "Inserted Part at 0, 5, 0" }] } }
```

For a failure Claude should read and can react to — bad arguments, nothing selected, no
such instance — same shape with `isError`:

```json
{ "jsonrpc": "2.0", "id": "9f2c41aa-7",
  "result": { "content": [{ "type": "text", "text": "position needs 3 numbers" }], "isError": true } }
```

`isError: true` is almost always what you want. Claude sees the text and can correct itself.
A JSON-RPC `error` object works too but reads as a hard fault.

Only text blocks are kept. Pictures are made by the server, see section 11.

**Shorthand while prototyping:** any `result` that isn't a `{content: [...]}` object gets
wrapped in a text block for you, so `result = "done"` is fine.

Structured data goes in `structuredContent` alongside the text, and has to when the tool declared an `outputSchema`:

```json
{ "jsonrpc": "2.0", "id": "9f2c41aa-7", "result": {
    "content": [{ "type": "text", "text": "Inserted Part at 0, 5, 0" }],
    "structuredContent": { "path": "Workspace.Part" } } }
```

Always send the text block too — some clients ignore structured output entirely. If you send
only `structuredContent`, the server fills the text in for you with its JSON.

`id` is a string that names one call for good: no connection or server process hands the same one out again. Calls can overlap, so match on the `id`, and don't assume replies go out in
the order the calls came in. If a call takes longer than its timeout the server gives up on it; a late reply is
discarded, not misrouted.

### When the connection drops during a call

Only the plugin knows whether a call ran, so it remembers the last 50 by `id`, and is
asked. The server holds a dropped DataModel's open calls for 3.5 s (`bridge/calls.ts`). If it is back by then, each is
sent again with the same `id` and `"again"`; if not, they fail as calls that may or may not have run:

| The plugin | answers with |
|---|---|
| finished it | the answer it gave; one over 64 KB isn't kept, so then with the fact that it ran |
| is running it | nothing yet: the answer comes when it's done, over whatever connection is open |
| never got it | what running it now gives |
| can't tell | that it may or may not have run |

Ids are `<process>-<number>`, numbered as calls are made. With `"again": "here"` this is the DataModel the call was sent
to, so an unknown id above the newest one forgotten from its process never got here. With `"again": true` the server isn't
sure of that, so only an id above the newest one that arrived from its process counts as new.

A call the server never sent is simply sent.

The bridge can go away as well. A session that shares it names each call itself (`asked: { id, again }` in `proxy/call`),
so it can ask through the next bridge, which waits up to 15 seconds for the window.

## 4. `tool/progress` — say you're still working

A tool that takes a while should report progress: **each message restarts that call's timeout**, so a long job
doesn't need a huge `timeoutMs`.

Send it as a notification (no `id` of its own) while the call is still running, with `id`
set to the **tool/call id** you're working on:

```json
{ "jsonrpc": "2.0", "method": "tool/progress",
  "params": { "id": "9f2c41aa-7", "progress": 3, "total": 10, "message": "welding parts" } }
```

`total` and `message` are optional. Progress for a call that already finished or timed out
is ignored.

A call can't be kept alive for ever: past `remainingMs` from its start it ends, progress or not.

### `tool/cancel` — the caller has stopped waiting

```json
{ "jsonrpc": "2.0", "method": "tool/cancel", "params": { "id": "9f2c41aa-7" } }
```

A notification, sent when the caller cancels or the call times out, before the caller hears of it. Don't start
the call if it hasn't begun: answer it without running it. Tart's plugin stops the code a tool runs with every thread it
started, and still runs what that code registered with `tart.OnEnd`; a loop that never yields can't hear it. Reply once
it has ended, even so. If it isn't running, send `tool/ended` with the same `params` instead. Until either comes, the
server counts it as running, and repeats the cancel after a reconnect in case it was lost.

## 5. `tools/changed` — re-register

Send this any time after the handshake to replace your **entire** tool list. It's a full
replacement, not a merge, and needs no reconnect.

```json
{ "jsonrpc": "2.0", "id": 7, "method": "tools/changed", "params": { "tools": [ /* full list */ ] } }
```

Omit `id` if you don't want a reply. Tart's own plugin never sends this: it collects its tools anew for each hello.

## 6. `role` and `test/*` — one plugin, several DataModels

The plugin doesn't only run in the edit DataModel. Studio loads it into a playtest's server and
into each test client too, so one Studio window opens several sessions on this bridge — the same
code, detecting its own role:

```lua
local role = if RunService:IsEdit() then "plugin" elseif RunService:IsServer() then "server" else "client"
```

A playtest session (a *peer*) sends that as `role`. The edit session leaves it out and defaults to
`"plugin"`. A test that is one DataModel wearing both hats sends `role: "server"` with
`alsoClient: true` and stands in as client 1 as well.

Only the edit session's tool list is advertised — a peer knows the same tools, and listing them
again would offer everything twice. What a peer gets instead is routing: a `tool/call` whose
arguments carry `"context": "server"` or `"client"` goes to that DataModel rather than to the edit
session, and `player` says which client, by its number or its player's name. `context: "plugin"`, or no context at all, stays
with the edit session. Only `capture_view` without one goes to a client while a playtest has any, or with `devices`.

### The playtest

The server keeps each playtest as one object with an id, a start time, its peers and, once
it's over, why it ended (`bridge/playtest.ts`). Everything about a playtest is a question to it.

A window can have several (`bridge/playtests.ts`). Studio links the next one's server while the last one's game still
shuts down, which a slow `BindToClose` can stretch to seconds, and it can run a solo and a multiplayer test at once.
Calls and questions are about the *current* one: Tart's own before a person's, then the latest, and one that is closing
only when there is no other. That is where a call starts, and it doesn't change under it: once a call has started a
playtest or looked at the open one, the plugin sends its id as `test` with every `test/*` and `tool/invoke` it still makes, and a
playtest's own DataModel always means the one it is in. Naming one that is over reaches nothing, never the next one,
unless the call itself restarted it through a tool: the result of that tool then has the new one's id as `test`.
Stopping "the current one" at the end of a timeline could otherwise end a person's game. The edit session drives it:

| method | params | result |
|---|---|---|
| `test/refresh` | `remainingMs` | nothing, once a window that Tart opened holds the scripts as its files are now, see section 12, or an error when they can't be built. Asked before anyone reads a script for the test, by the call that starts it, whose reply then says what changed. Takes `tool/cancel` as `test/start` does |
| `test/start` | `players`, `variables?`: errors are to come with their variables, `remainingMs?`: what is left of the call's own time | `id`, or an error describing the one Studio would refuse it for. A person's that is still closing after a few seconds isn't one: Studio is asked. With two or more players the answer comes once no other Studio is starting on the machine, see below |
| `test/ended` | `id`, `reason?` | `ok`. The call that started that test has returned, whether or not it is the current one |
| `test/status` | — | `running`: its age and clients as text, and how many other playtests are open. Absent when there isn't one. `id`: which one that is |
| `test/await` | `clients`: how many, `named?`: which numbers | `connected`, `reason` when they aren't, and `player`, the client that a call naming none reaches. The playtest knows how long its DataModels may take |
| `test/ready` | `remainingMs`: what is left of the call's own time | nothing once the game can be played: the agent's own `.tart/ready.*.luau` says so for its side, `Playtest/Ready.luau` for a side without one. `problem` when a file of theirs failed or never came true; a game that only stays busy is no problem. The call it is part of is told every 5 s, as for `test/start`. Takes `tool/cancel` as `tool/invoke` does |
| `test/breakMode` | nothing | `mode`: `never` or `other`, what the person has Studio do on errors, and nothing when that can't be told. An error's variables are only read for `never` |
| `test/borrow` | `name`, `was` | nothing. A test is about to change that setting of the person's, which was `was`. While it is noted, the next window that connects is asked to put it back |
| `test/return` | `name` | nothing. It is put back, which is noted until Studio has saved it, 3 s later |
| `test/stop` | — | once the current one is over: `problem` when it couldn't be ended. Others stay open |

Whatever starts a playtest goes through `Session.Launch` in the plugin, which asks these in order: `refresh`, `start`,
`breakMode` if errors are to come with their variables, `await` for all its clients, and `ready`, unless its caller
passed `ready: false`. The server remembers which call `test/start` came from. The reply to that call, and to no other,
says how the start went, in words where there is something to tell and, if it has `structuredContent`, there as `ready`:
`seconds`, `by` (the files that said so) and `unsettled` (what kept the game busy to the end), and as `files`, what
`refresh` did: `updated` (how many), `not` (what the window hasn't got) and `unknown` (why nobody can tell).
`playtest`'s `start` also gives `open`, after a failure too, `players`, `noVariables`, which is why errors come without
theirs, and `restarted` when it took a running test's place.

With `scripts`, `Playtest/Swap.luau` writes the changed Source once `test/start` has answered, so never while the test
waits for its turn or beside another that starts, and takes it back as soon as Studio links the test. Such a `start`
replaces a running test, where one without `scripts` is refused, and what the call leaves out (players, lag, device,
variables) is as it was in that one. `run` ends with its own test, so beside a running one it is refused instead: the
start it makes says so with `_run`.

A playtest's own DataModels send one of these, `test/errors`, as a notification: `total`, how many errors the game's
scripts have thrown since the DataModel started, and `list`, up to 20 texts with `count`, `at` when the text doesn't say
where, and `locals`. It goes out as errors happen and before the DataModel ends the test, never for a game without
errors. The server adds one line on them to replies of `playtest` and `run_timeline`, and to one of `run_luau` in the game when
there are more than the last one told of, leaving out what a reply has shown (`bridge/game-errors.ts`).

A playtest is over when the last of its DataModels is gone. One that Tart started also waits for `test/ended`, because
Studio won't start another before then. From the moment its server is gone it is *closing*: a new DataModel is no longer
guessed to be part of it, and when it is the current one, `test/*` other than `test/ended` first waits up to 5 s for the
rest to go. So a `test/stop` that succeeds has left nothing of that test behind.

The server and each client of a test with two or more players are Studios of their own, and those start one at a time (section
12). So `test/start` waits for its turn, telling the call it is part of every 5 s what it waits for, which starts that call's
timeout over but not its deadline. The turn lasts until each of them has connected once, the test is over, or 90 s have
passed. `test/start` takes `tool/cancel`, and the plugin then still waits for the answer: the turn may have been given
already, and it gives it back with `test/ended`.

### How a playtest DataModel gets here

Studio links every playtest DataModel to the window that spawned it, over
[`PluginConnectionService`](https://create.roblox.com/docs/reference/engine/classes/PluginConnectionService). That link
says which window the DataModel belongs to and when it's gone, but not which playtest. Over its own socket, the edit session passes on what crosses it, unread
(`bridge/peer-frames.ts`, and `Bridge/PeerFrames.luau` in the plugin):

| frame | direction | meaning |
|---|---|---|
| `peer <number> +` | to the server | Studio linked a DataModel. Its plugin may not be running yet |
| `peer <number> ready <test> [<client>]` | to the server | its plugin is running, the id of the playtest it is part of, and which client of that one it is, if it is one |
| `peer <number> socket <url>` | to the plugin | where the DataModel may open a socket of its own. It works once, until the DataModel says `stay` |
| `peer <number> moved` | both | the last frame from that side over the link: the rest goes over the DataModel's own socket |
| `peer <number> stay` | to the server | the DataModel gave up on that address and stays on the link |
| `peer <number> <frame>` | both | one frame of that DataModel's own conversation, JSON or a `part …` |
| `peer <number> -` | both | the DataModel is gone, or the server is done with it |

`number` is the window's own count, never reused. Each one is a connection of its own to everything above
(`bridge/links.ts`), and belongs to its window because it came through it. Its hello needs only `sessionId`, `role`,
`alsoClient?` and `uptime?`: the token, place and tools are the window's.

The DataModel names its playtest itself, because neither the link nor the order of links tells two overlapping ones
apart. Tart passes `{ tart = <id> }` as the test's start arguments, which the test's server reads with
`StudioTestService:GetTestArgs()`. For a test that a person started, the test's server makes up a GUID. It puts the id
on `TestService` as the attribute `TartTest`, which every client has from its first frame, and keeps it in `CoreGui` for
when its plugin reloads. `CoreGui` is the copy it trusts: a place file saved from inside a test can hold the attribute
of an old one.

Until `ready` the server only guesses: it counts the DataModel with the current playtest, or with a new one when that is over
or closing, so that waiting calls know something is coming. `ready` moves it if the guess was wrong.

A client's number is its own for the whole test, and each playtest counts its own. The window gives it, because the window outlives every connection and
the server: the number Studio gave its player, or, when another client has had that one, one above the highest ever used.
It goes with `ready`. The reply to the hello passes it on as `player`.
The window's own hello has every number given, by playtest id (`players`, `{ "<test>": [1, 2] }`), so a server that is new
can still tell a client that left from one that never was. It is there whenever
DataModels are linked, and empty while none has named its playtest, which Luau sends as `[]`. A call for a number reaches that client or nobody: it waits while the client may still
come, then says that it left and which ones are open. A call that names none reaches the lowest open number.

The conversation starts over the link, hello included, and moves to the DataModel's own socket once that is open. A hello
before `ready` is refused, and so is a socket whose first frame isn't `carry`. The move
saves the edit window's frame: 6–10 ms there and back instead of 13–14. The address stands in for a token, since only
that link ever carries it. The DataModel sends `moved` over the link and `carry` as the socket's first frame, the server
answers `moved` over the link, and what comes over the socket before the other side's `moved` waits, so nothing overtakes.
When Studio refuses the socket the DataModel stays on the link. When it drops, the DataModel says hello again over the
link and stays there. Its session keeps its calls and its
place in the playtest meanwhile, because those end with the link and not with the socket.

Between the two plugins, the edit session sends `up <greeting>` when it has a server and `down` when it doesn't. The
test side answers `up <greeting> <test>` before its hello, so anything it sent to an earlier connection is told apart and
dropped. A client adds ` <own> <studio>`: the number it already has, for a window whose plugin was reloaded, and the one
Studio gave its player, each 0 when there is none.

When the edit session disconnects its DataModels stay linked, and they all say hello again once it's back.
An edit session that reconnects mid-test sends the `testId` it was given and the `players` above, then each `peer <number> +`,
then `test/linked`. Until that one, a DataModel that hasn't been named may still be coming, so calls for it wait.

A Studio without the service can't be reached in a playtest, and the plugin says so.

## 7. `tool/invoke` and `ctx/*` — tools calling tools, and shared state

Both of these exist because a timeline's contexts are separate DataModels. This server is the only
thing they all reach.

**`tool/invoke`** lets a running tool call another one, in any context:

```json
{
  "jsonrpc": "2.0",
  "id": 9,
  "method": "tool/invoke",
  "params": { "name": "get_tree", "arguments": { "root": "Workspace.Arena", "context": "plugin" }, "depth": 0, "remainingMs": 8200 }
}
```

`remainingMs` is what's left of the calling tool's own time. The server also
takes `tool/cancel { "id": 9 }` from the plugin, a notification naming the request, when that tool was cancelled or ran
out of time: it then cancels the tool it called.

The server resolves the name against the **edit** session's tools (a peer's calls through its window), routes on `arguments.context` exactly as an MCP call would, and replies with
`{ "ok": true, "result": <tool result> }`. `test` is the playtest it is for (see
"The playtest"), and the tool called gets it as `__test`, beside `__depth`. `depth` counts how deep the chain is, from 0; at 4 it's
refused as a loop. `fromGame: true` marks a call that code in the running game's VM made. The game's own scripts run in
that VM, so such a call may only read (tools tagged `readOnly`) or run code in a game's VM. A call whose caller's connection drops is cancelled too. Internal tools — anything tagged
`internal` — are reachable here and never advertised to the MCP client.

**`ctx/*`** is the timeline's shared context, held per edit session:

| method | params | result |
|---|---|---|
| `ctx/set` | `key`, `value`, `from`, `was` | `seq` |
| `ctx/note` | `text` | `ok` |
| `ctx/meet` | `who`, `of` | `ok`, once `of` contexts have sent it |
| `ctx/clear` | — | `ok` |
| `ctx/snapshot` | — | `values`, `writes`, `notes` |

A write is broadcast to every session of the window, whichever playtest it is in, but its writer, whose reply carries its `seq` instead. `seq` only grows,
and says which of two writes is newer, because a writer can hear another's while its own is on the way. Values cross as JSON. The plugin sends `ctx/set` before its event's reply on the same connection, and
`ctx/note` as a notification, so neither holds an event up. The server records writes in arrival order. A
`ctx/clear` is broadcast to every session, whoever asked for it.

`was` comes with a table that code changed in place, as `table.insert(ctx.log, x)` does: what the table was when that
DataModel last had it from the server or sent it. The server puts the change together with what others did to the table since
(`bridge/merge.ts`): both sides' new items and fields stay, and where both changed the same thing the later one wins and a note
says so. When that makes it another value than the writer has, the writer gets the broadcast too, and a reply without `seq`.

`ctx/meet` ends a timeline of several contexts that was given no `duration`: each sends it when its own events have
returned, and goes on for a second after the answer, so it still hears what another context's last event set off.
`run_timeline` sends it for a context whose part failed to run. A `ctx/clear` answers whoever is still waiting.

Luau table access cannot yield. Field reads use the local copy, which includes the calling
peer's own writes immediately. Use `ctx:Await` for a cross-peer dependency; it wakes on the broadcast.
A session that connects late is sent the same broadcasts it missed. The final assertion
reads `ctx/snapshot` after every context returns.

## 8. `source/drift` — the plugin asking the server

Studio can read its own scripts but not the disk; the
server can do both halves of the comparison, so the plugin sends what it has and gets back only the
disagreements.

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "source/drift",
  "params": {
    "root": ["ReplicatedStorage"],
    "scripts": [
      { "path": ["ReplicatedStorage", "Shared", "Hello"], "className": "ModuleScript", "hash": 1709500481 }
    ]
  }
}
```

`path` and `root` are lists of names, because a name can hold a dot. `root` is what the plugin looked
under, empty for the whole place, so files that belong elsewhere aren't reported missing.

`hash` is FNV-1a 32-bit over the source as the script editor has it, with CRLF normalised to LF and trailing whitespace stripped.
The server hashes the file the same way, so the two only differ when the content really does.

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "result": {
    "ok": true,
    "projectPath": "D:\\MyGame\\default.project.json",
    "drift": [
      { "path": "ReplicatedStorage.Shared.Hello", "file": "…/src/shared/Hello.luau", "problem": "differs" }
    ],
    "skipped": 3
  }
}
```

`problem` is `differs`, `not on disk` (a script in a folder that Rojo syncs, without a file there), or
`not in studio` (a file that never synced). `skipped` counts the scripts that weren't compared: those Rojo doesn't manage or was
told to leave alone, and those it makes of a data file or a model, which have no text of their own. `notes`, when there are any, is a list of sentences for the
reply: a project file that couldn't be read, or one with `syncRules`, which aren't taken into account. Refused
with `-32600` when the chat whose call this is part of has no `default.project.json` — start it from the project
folder, or point `TART_PROJECT` at one. A request the plugin
makes while it runs a call names that call's id as `call`, beside `method`: that is how the server knows whose it is.

## 9. `source/write` and `ledger/*` — the plugin asking the server to keep something

`source/write` writes a script's file on disk — the one Rojo syncs it from — so an applied fix lands
in the repo. Refused when the chat has no Rojo project, as above, or Rojo has no file for that path
(a Studio-only script is Studio's business).

```json
{ "jsonrpc": "2.0", "id": 9, "method": "source/write",
  "params": { "path": ["ServerScriptService", "Combat"], "className": "ModuleScript", "source": "..." } }
```

The reply is `{ "file": "<absolute path>", "previous": "<what the file held before>" }`, so the
caller can put it back. With `base`, it is refused unless the file still holds that text, or `source` already: edits were made to Studio's copy,
and would take back whatever only the file has. Putting it back has the applied text as `base` for the same reason, and
`isRestore`, which only changes the words of the refusal.

`ledger/read` and `ledger/write` keep a per-place JSON record under
`~/.tart/optimization/<placeId>.json` for the optimization pass — one object per script path.
`ledger/write` takes `{ "key": "<script path>", "entry": { ... } }` and merges the fields in
(stamping `updatedAt`); an absent `entry` deletes the key. Both reply with `{ placeId, entries }`,
and a write adds `existed`: whether the key was there before.

## 10. `updates/*` — updates, by consent

After it accepts an edit session's hello, the server sends `updates/state`, a notification of what could be updated. The
plugin asks for the same at any time with `updates/check`, whose reply has the same fields. Nothing is written until a person
clicks a button. Then the plugin names what it was shown:

| method | params | result |
|---|---|---|
| `server/update-apply` | `commit` | `note`: where the server's checkout is now, and what restarts |
| `plugin/update-apply` | `sha256` | `destination`: where the plugin was written |
| `rojo/update-apply` | `sha256` | `destination`: Rojo's plugin, with Tart's door in it (section 12) |

Each is refused with `-32602` when nothing is pending, when that isn't what is on offer any more, or when the request
didn't come from an edit session. [`plugin-updates.md`](plugin-updates.md) has the fields of the state and what each update does.

## 11. Work the server does for the plugin

The plugin has no filesystem and no Open Cloud access, so the server writes files, draws pictures and uploads.

**A result is only data.** It may hold anything a snippet, a script or the game returned, so the server never looks
for work in it, whatever it is named.

### A tool's `job`

A tool in `src/plugin/Tools` hands over work as the second value of its `Run`. It travels beside `result`:

```json
{
  "jsonrpc": "2.0",
  "id": "9f2c41aa-8",
  "result": { "content": [{ "type": "text", "text": "exported 2 roots" }] },
  "job": { "name": "map", "ext": "rbxm", "data": "..." }
}
```

What is done with it depends on the tool the server called, not on the message (`TOOL_JOBS` in
`server/src/postprocess.ts`). A job from any other tool is ignored. The server adds a line saying what happened (also as `note` in
structured data), and
the picture if there is one.

Pictures of the 3D view go another way, since Studio gives a plugin no pixels: `CaptureService` writes each as a PNG in a
folder of its own. The moment one is there the plugin posts `picture` (see `post/process`) with `asked` and `written`, when
it was asked for and on disk in Unix milliseconds, and maybe `name` and `at`, the seconds on its label. The server takes the
file's bytes at once, because a playtest that starts, in any window, empties that folder. The reply's `outcome` is what went wrong, or empty.
`picture_notes` adds lines about them (`notes`).

A picture belongs to the agent's own call, which the server knows from the request's `call`: a call that a tool makes
with `tool/invoke` counts for the one it came from, however deep. When that call answers, or fails without having been
stopped, the server adds a sheet of all its pictures, whatever tool it was, or several when one couldn't show them
legibly (`stitchContactSheets`). So neither a tool nor the plugin has anything to pass on for it, and every client of a
timeline adds to the same sheet. `capture_view`'s job is only the layout of its own.

A result's `notice` is what wasn't done as asked. The text has it too; the server adds it to the reply of a script that
returned something else.

A file's name has the number of the Studio process that wrote it. The server asks Windows which process is at the other end of
the DataModel's own connection, so pictures that several Studios take at one moment aren't mixed up. A client that Studio
refused a socket has only its window's link, which doesn't tell: its picture is taken when just one process wrote one then,
and is refused with the reason otherwise.

`screenshot_ui` and `mount_story` leave a GUI as `nodes`, a flat list of elements that the server draws.

### `post/process`

Luau asks for the rest with a request of its own, such as `tart.Render`:

```json
{ "jsonrpc": "2.0", "id": 7, "method": "post/process",
  "params": { "kind": "png", "name": "health-bar", "width": 256, "height": 256, "ops": [] } }
```

The reply is `{ "outcome": "[wrote the image to ...]" }`. The kinds are `REQUESTS` in the same file. Names can't hold
a path. Any DataModel may ask, but only the edit session may upload.

### `echo`

`{ "method": "echo" }` has no params and gets an empty reply at once. The plugin asks for one after a snippet has run,
because Studio takes in a message only once the lines printed before it are delivered.

### The API key

`tart.key()` has the person type it into a page that the client's process serves to their browser (`server/src/key-page.ts`), so no chat ever holds it. An
`upload_image` call of an MCP client can set it too. The server doesn't pass it to Studio, and nothing on the plugin's connection can carry it.

Windows encrypts it for the person's account (DPAPI), and a Mac has it in the Keychain, where the file only names it. That keeps it from
other accounts and from whoever gets a copy of the file, but not from programs the person runs: those can ask for it as Tart does.

## 12. Windows that Tart opens

`open` and `close` are the server's own tools (`studio/opened.ts`). The client's process resolves the path and builds a Rojo
project, since only it has the agent's folder and `PATH`. The bridge does the rest, one start at a time on the whole
machine (`studio/starts.ts`), in the same queue as playtests with several players: Studios that start together can sign the
person out.

Closing ends a process, and the person's own windows are processes of the same program. So `opened-windows.json` in the
state folder keeps the process id *and start time* of each window Tart opened, and a window is ended only if all of these agree:

- the socket this session came over belongs to that process, by Windows' own list of connections
- the process with that id started when Tart started it
- its title and Studio's `.lock` file still name the file it was opened with

Studio can't be asked whether there is something to save: it says yes to every place a plugin has been in. Instead the
plugin notes what others did (`Exec/Hands.luau`): steps in the undo history that neither it nor Studio made, and text typed in a script.
The server asks for that with `peer`, action `others did`. A yes, or no answer, keeps the window open unless the agent passes `discard`.

`tart.sync` serves a Rojo or Rogen project (`server/src/studio/serving.ts`) and has Rojo's plugin connect to it, through `peer`, action
`rojo`, which passes `to` on to the `BindableFunction` that `src/rojo/Door.luau` leaves in CoreGui. `server/src/studio/syncing.ts` decides
which window, and whether a place knows the project; the door itself refuses to delete anything without a yes. A chat's process tells the
bridge its project as it attaches (`sync` with `unasked`), and the bridge connects windows that know it, now and when they open later. Tart
ends only servers that it started, once their windows are closed and no other Studio is connected.

A test in a window that Tart opened never plays old files unawares. Before `test/start` the plugin asks `test/refresh`:
the bridge builds the project again (0.5 s for a real game) and compares the build with the one the window was opened
with (`studio/place-changes.ts`, 0.1 s). Scripts and folders that changed go to the plugin with `peer`, action `update`,
which touches one only while it holds what Tart may have left there. Properties of anything else aren't brought over:
many can't be set by a plugin, and references between instances would break. The reply names those, and what somebody
changed in the window. A project that can't be built starts no test.

`open` does the same for a window that is out of date. When that isn't enough, or with `discard`, it swaps that window for a new one.
The old one has to pass everything above, and `open` fails if it doesn't. One that is up to date stays, also with `discard`.

A window stays when the chat that asked for it ends, and `tart_status` says so. Tart doesn't close it by itself, because it
can't know that nobody wants it: a chat may be picked up again by a new process, what the agent made there is unsaved, and
the person may have asked for the window just to look at it.

`publish` never reaches the bridge or a window. The client's process runs `rojo upload` itself (`server/src/publish.ts`), since only it has
the agent's folder, `PATH` and key. It always passes a key, because without one Rojo signs in as whoever uses Studio on that computer.
An upload that was cut off is never sent again: the place may be live already.

## 13. What only Studio's own server can do

A plugin can neither save a local file, nor record video, nor keep a window without the focus at its full frame rate. Studio
comes with an MCP server that does all three, so the bridge starts that one (`studio/studio-server.ts`) for `save`, for
`playtest` with `record` and for what times frames, and ends it when it's done. No agent sees its
50 tools. It knows windows by place id or file name only, so when two could be meant, Tart does nothing and says so.

- **A save goes through the record of opened windows** (`whileSaving` in `studio/opened.ts`): what Tart saved isn't an outdated
  file to the next `open`, and a file that somebody changed on disk meanwhile isn't overwritten.
- **A video is gone once its playtest has ended**, so `Playtest.stop` collects it first, whatever asked for the stop, and the next reply of
  `playtest` or `run_timeline` gives it (`studio/recording.ts`). It is then copied to
  `videos` in the state folder, because Studio empties its own folder when the next playtest starts.
- **Studio ends a recording after 30 s** and reports it as complete. The reply says that the end may be missing.
- **Studio can stop writing the file early**, and still report the full length as complete. So `seconds` is what the file
  itself says (`studio/mp4.ts`), and the reply says when that is shorter.
- **Studio draws a window without the focus at a quarter of its rate**, 15 fps of 60, which spoils whatever times frames. Any
  call to its own server lifts that for 30 s, or, when a playtest is open or starts meanwhile, until about 30 s after that ends.
  Nothing ends it sooner: not closing the connection, and a plugin may not read or set `FramerateCap`. So only `profile_scripts`
  and a `run_timeline` whose code names `Profile` or `LibMP` ask for it (`studio/full-rate.ts`), once per playtest. A call that
  starts one has it lifted meanwhile: `test/await` answers once it is. In a playtest that is open already they wait 0.3 to 4 s
  for it, as Studio looks for the server every 5 s. With several players each side is a Studio with a limit of its own, which
  ends as soon as that Studio is connected, so Tart waits until the server lists them all. They say when it can't be had, at
  once if Studio's settings have the server off. Measured in Studio 0.752, whose log has each change as `Pushing` and
  `Popping throttle render state`.

## Luau gotchas

**Every schema needs `type = "object"` at its root.** MCP requires it. The server checks at
registration and refuses the whole list with a message naming the tool, because a bad schema
that slips through breaks the tool list for *every* tool, not just the bad one.

```lua
-- refused: tools[0].inputSchema needs type: "object" at its root (MCP requires it)
inputSchema = { properties = { text = { type = "string" } } }

-- fine, for a tool that takes no arguments
inputSchema = { type = "object" }
```

**Empty tables encode as `[]`, not `{}`.** `HttpService:JSONEncode({})` gives you an array,
which isn't a valid schema. The server unpicks the places this actually happens: a
wholly empty `inputSchema` becomes `{ type = "object" }`, and an empty `properties`, `outputSchema` or `tags` is
dropped.

It can't fix a *nested* empty table, though, so don't write `properties = { opts = {} }` —
give every nested schema a `type` too.

**Guard your handler.** An error thrown inside `MessageReceived` kills that callback, not the
socket, and the server sits waiting until the call times out. `pcall` your tool and turn a
failure into an `isError` result.

## Reply reference

| Code | Meaning |
|---|---|
| `-32600` | Not possible now, or not allowed from there, such as a second `session/hello`, or `test/start` beside a running playtest |
| `-32601` | Unknown method |
| `-32602` | Bad params — malformed tool definition, bad arguments |
| `-32603` | It was tried and failed, such as a `tool/invoke` that got no answer |
| `-32000` | Unauthorized — bad token |
| `-32001` | A DataModel took too long to answer, such as while `test/ready` waited for it |
| `-32002` | A DataModel's connection closed before it answered |
| `-32003` | The playtest's edit window isn't connected |
| `-32004` | Unsupported `protocolVersion` |

| Close code | Meaning | Retry? |
|---|---|---|
| `1001` | The bridge was asked to stop. Only the connection that sent `bridge/stop` sees it; others just drop | Yes |
| `1008` | Bad token, bad handshake, a session of another version, or non-JSON | **No** — fix it first |
| `1009` | A single frame went over 8 MB | No — send it in parts |
| `4000` | Superseded by a newer connection for the same `sessionId` | No, that's the new one's job |
| anything else | Server stopped, network blip | Yes, with backoff |

## Reconnecting

**You can't read any of those close codes.** `WebStreamClient.Closed` fires with no arguments at
all, so the table above describes what the server sent, not what your plugin can see. Only
`Error(statusCode, message)` carries anything, and that's for failures while connecting.

A bad token, version or tool list is also refused with an error reply to your `session/hello`, before the close. So go by
that reply:

- **Refused by a reply** — a configuration problem. Stop, say why, and make the user act. Retrying won't start working.
  Only after `-32004` stay connected and offer the updates, and dial again if that connection closes: an update of the
  server restarts it.
- **Closed without one** — the server stopped, restarted or isn't there yet. Retry every few seconds, and don't give up.

## What Claude sees

`TART_MODE` decides. Whichever it is, your side always sends and receives the bare name.

- `code`, the default: one tool, `execute`, whose scripts call yours as `tart.<tool>()`.
- `hybrid`: `execute`, and `run_luau`, `query` and `playtest` beside it.
- `classic`: every tool under its own name.

In `code` and `hybrid` Claude names a window by its handle (`My_Game_a3f1`), which comes
from the `sessionId`, so it means the same window whatever else is open. For 3.5 seconds after a window's
socket drops, calls meant for it wait for the same `sessionId` to say hello again.

In `classic`, tool names pass through bare — `insert_part` — while one place is connected. With two or more, they
get namespaced by sanitized place name (`My_Game__insert_part`), plus a 4-char suffix when
two of them would collide — either two places sharing a name, or the same place open in two
Studio windows (`My_Game_a3f1__insert_part`).

A place's tools leave that list while it is closed. With `TART_LIST_OFFLINE=1` the server caches each place's last list in
`%USERPROFILE%\.tart\tools.json` and keeps listing those; a call to one is an error that says to
open the place. That's off by default because a remembered place counts toward the naming, so every tool is renamed as
soon as the server has ever seen a second one.

## Libraries that come with a call

A call to `run_luau` or `timeline_part` can carry `_libs` (`{ Name = { hash, source } }`) and `_libsDeleted` (a list of
names). Store them before doing anything else, and put `libsSynced = true` at the top level of the result, next to
`content`, even when the call then fails. Until a reply says so they are sent again. `define` sends the one it was given
to `run_luau` as `_defineLib` (`{ name, hash, source }`), which loads it at once and answers with its `exports`.

## Driving your plugin without Claude

`npm run probe`, in `server/`, starts the server and gives you a prompt that does what Claude would —
`list` to see what registered, `call <tool> <json>` to run one. Set these first:

- `TART_MODE=classic`, or `execute` is all there is to call.
- `TART_NO_DAEMON=1`, and a free `TART_PORT` that the plugin's panel has too. The bridge then runs in the probe's own server and
  prints its log here, so a rejected handshake or a bad tool definition shows up immediately with its reason.

```
tart> call insert_part {"position": [0, 5, 0]}
  progress 1/3 finding space
  Inserted Part at 0, 5, 0
  ok in 412ms
```

Use it to get your plugin working before wiring Claude up at all. `npm run inspect` is the
same thing with the official MCP Inspector GUI.

## Testing without Studio

[`server/scripts/fake-plugin.mjs`](../server/scripts/fake-plugin.mjs) is a small Node client for the basics: connect,
handshake, register a few tools, answer calls and report progress. Give both terminals the same free `TART_PORT`, or it
connects to the bridge your agents use, and the first `TART_NO_DAEMON=1`, or that leaves a bridge running.

```
cd server
npm start                  # terminal 1
npm run fake-plugin        # terminal 2 — prints every message both ways
```

Watching its `->` / `<-` log is the fastest way to see the exact conversation your
plugin needs to reproduce. For the rest, `server/scripts/test-studio-sim.mjs` runs the real plugin and server against a
simulated Studio: `mise run test:sim`.

---
name: tart-debugging
description: Debug Roblox runtime state and review server-side remote handlers with Tart. Use for live module state, traffic observation, security audits, and timing a function under load.
---

# Debugging the running game

Laggy, and the cause isn't known: call `profile_scripts {}` while it lags. It names the cause, worst first. Memory that keeps growing: `profile_scripts { memory = 10 }` names the scripts that leak. [tart-optimization](../tart-optimization/SKILL.md) covers what to do next.

Live debugging needs a playtest: `playtest { action = "start" }` keeps one open between calls. `playtest { action = "run" }` with `server`, `client` and `check` code, and a `run_timeline` with server or client events, start and stop their own.

## A module's real state

In a playtest, `run_luau` runs in the game's own VM, so `require` returns the module the game's scripts hold, with its live state:

```lua
-- run_luau { context = "server" }
local Effects = require(game.ReplicatedStorage.Modules.Effects)
return { active = Effects.Active, count = #Effects.Queue }
```

`vm = "plugin"` is for what only Studio may do. A `require` there makes a fresh copy, which looks newly started and hides what the game built up. From that VM, `tart.Game.Require(path, field?)` and `tart.Game.Run(source)` reach the live module. Both return `ok, text, data`.

## What the player sees

Words, buttons and prompts: `return Screen()` in a client is far cheaper than a picture. [Playing the game](../tart-timeline/SKILL.md#playing-the-game) says how to read it, and how to walk, look and use things as the player.

How it looks: during a playtest, `capture_view {}` is the player's exact view, HUD included. With `target`, `angles` or `cameras` the HUD is hidden. `devices = { "phone", "tablet" }` shows one view on each of those. For UI alone, use `screenshot_ui`.

To see a moment, picture it from the code that knows when it is. `run_luau` in a client:

```lua
repeat task.wait() until rub.progress >= 0.3
tart.Shot("30%")      -- the first frame that draws this state; goes on without waiting
tart.Film(1.5, 12)    -- 12 pictures over the next 1.5 seconds; returns at once, and the call waits for it
```

All pictures of the call, up to 24, come back on one sheet, each with its label and the real time since the start. They also come when the code fails, so shoot before an assertion. The same works in `playtest`'s client code and in every client event of `run_timeline`; a server has no view. Studio takes one picture every three drawn frames: 20 a second with its window in front, about 5 behind another window. The sheet says when a film got fewer than you asked for or a shot came late. On a busy computer an odd shot shows the frame after its own, which nothing tells.

For the user to watch, or for sound: `playtest` with `record = true` gives an `.mp4` of up to 30 s, in `data.video.path`. You can't see a video, so use `Film` to check something yourself.

## Remote traffic

```lua
tart.Remotes.WatchAll(game.ReplicatedStorage.Remotes)
-- later event
ctx.traffic = tart.Remotes.Report()
```

- **RemoteEvent** calls are heard by a second listener. Roblox holds a remote's messages until something connects, so start watching after the game has connected its own handlers, or the watch takes those first messages. `Report()` names the remotes where that may have happened.
- **RemoteFunction** has one callback, so its calls are only seen in a playtest you start from edit with `tart.Remotes.Playtest(players?, { ready = false }?)`, where `ready` is as in `playtest`. It stops a playtest that is already running, and names the handlers it can't watch. `Report()` in that playtest lists the calls.
- `WatchAll` also catches remotes made later. `Watch(remote)` does one, `Calls()` gives the raw list, `Clear()` empties it.
- Watch server-side to see what clients send, client-side to see what the server pushes.
- To attack your own handlers with that traffic, set `ctx.shapes = tart.Remotes.Shapes()` in a server event, then `ctx.attack = tart.Exploit.FromTraffic(ctx:Await("shapes"))` in a client event: it replays each remote with broken arguments and lists what the server accepted. `served` means a RemoteFunction returned a value for them. `accepted` is only a lead, since a RemoteEvent answers nothing, so read the server's state to see what it did.
- To test rate limits, `tart.Exploit.Spam(remote, args, { times = 1000 })` in a client event sends one call over and over.

## Reviewing remote handlers

For security audits or changing a server-side handler:

1. Find `OnServerEvent` and `OnServerInvoke` in the project and its remote router. Read each handler and follow its validators and services. Studio-only source: `search_scripts` with `query: "OnServerEvent|OnServerInvoke"` gives small scripts whole and matching lines of others; read those by name in `scripts`. `search_scripts { drift = true }` lists scripts that differ from the files Rojo syncs.
2. Check what the server verifies before changing state: permission and ownership, input type and bounds, server-owned currency or progression, rate limits on costly or state-changing actions. Trace shared validation once and check each caller reaches it before the effect.
3. Report handler and location, the missing or misplaced rule, affected state and the fix. Say what was outside the review. Verify fixes with the project's handler or validator tests: allowed requests pass, rejected ones leave state unchanged.

Platform guidance: [client-server boundary](https://create.roblox.com/docs/scripting/security/client-server-boundary).

## Timing a function under load

```lua
local report = tart.Bench.Run(function()
    Combat.ResolveHit(dummyA, dummyB)
end, { times = 2000, perFrame = 50, warmup = 20 })
ctx.hit = tart.Bench.Summarise(report)
```

- Other options: `seconds` and `args`. `perFrame` yields between batches like real load.
- **Read `p99Ms`, not `meanMs`**; a p99 forty times the median is the hitch.
- Bench says how long, not where the time goes or what else ran. `profile_scripts` with `observe` and `autoSections` does.

## Bugs that are hard to reproduce

- Only on slow connections: `playtest { action = "start", lag = 330 }` adds that many ms to every round trip.
- Only on some devices: add `device = "phone"` to that call.
- Only with exact timing: if [r-engine](https://github.com/Anime-Vanguards/r-engine) is installed, write the repro as a failing playtest there, then confirm the fix here against the real engine.

## Output and errors

`get_logs { context = "server" }` reads the live server's output. Without `context` you get the edit session's, which has none of the game's errors. The game's output ends with its playtest: `logs = true` on `playtest`'s `stop` or `run` returns both sides' first. Timelines fold each context's output into their notes.

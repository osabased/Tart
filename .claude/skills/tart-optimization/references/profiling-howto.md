# Profiling how-to: `profile_scripts`, `sections` and LibMP

Decisions about targets, rollout and rollback are in [candidate workflow](candidate-workflow.md).

### Building fake data

`setup` is a Luau body that runs once and `return`s the function to hammer. It runs in the
**game VM** by default, so `require(game.ServerScriptService.Combat)` gives you the same live module
the game's own scripts hold.

Ways to get realistic arguments, most to least realistic:

1. **Capture real ones.** Server-side `tart.Remotes.WatchAll(game.ReplicatedStorage.Remotes)`,
   play for a few seconds (or drive input from a client timeline event), then
   `tart.Remotes.Shapes()` gives a real argument set per remote in `args`. Copy those into `setup`.
   RemoteFunctions need the playtest started with `tart.Remotes.Playtest()` (tart-debugging).
2. **Use what's in the world.** In Play Solo there's a player and a character:
   `local char = game.Players:GetPlayers()[1].Character`. Rigs in `ServerStorage` can be
   `:Clone()`d into Workspace inside `setup` (they live in the playtest only; nothing is saved).
3. **Build tables shaped like the real state.** Read the live module first with
   `run_luau { context = "server" }` to see the real shape, then construct one.
4. **Vary per call.** The function you return receives the call index: `return function(i) ... end`
   — use it to pick a different entity, different position, or rotate through a pool, so a cache
   inside the function doesn't turn your benchmark into a cache-hit benchmark.

```lua
-- a setup body that hammers a hit-resolve against a pool of dummies
local Combat = require(game.ServerScriptService.Combat)
local pool = {}
for i = 1, 8 do
    local rig = game.ServerStorage.Rigs.Dummy:Clone()
    rig:PivotTo(CFrame.new(i * 6, 5, 0))
    rig.Parent = workspace
    pool[i] = rig
end
local attacker = game.Players:GetPlayers()[1].Character
return function(i)
    Combat.ResolveHit(attacker, pool[(i % #pool) + 1], "Sword")
end
```

Things that will bite:

- **Side effects accumulate.** 500 `ResolveHit`s might kill every dummy on call 3 and then
  early-return for the other 497 — then you've profiled the early return. Reset in the function
  (`humanoid.Health = 100`) or pick data that doesn't saturate.
- **Yielding functions.** The profiler scope ends at a yield (`task.wait`, `:WaitForChild`,
  `InvokeClient`). Use `tart.Bench.Run` for wall time on those, and profile the non-yielding
  sub-functions instead.
- **`vm = "plugin"`** gives a fresh module copy with none of the game's state. Only for pure
  functions.

### Hammering a block that is not a function

Most of the cost in a god-script is not in a function you can name. It is the **body of a per-tick
handler**, the **inside of a `for` over entities**, a section that closes over twenty upvalues and
early-returns the moment anything is nil. Three routes, best first.

**1. `sections` on the live code.** Name the lines in
the script Studio is showing; the real block runs with the real state at the real cadence, and you
get its runs, total, average, max and worst frame. Limits: the block has to occur naturally often
enough, you cannot choose its rate, and part of a loop's body can't be timed, only the whole loop.

**2. `autoSections` — when you want every function of a script side by side.** Exact calls with sampled
time, anonymous functions included.

**3. Extract-and-hammer — when neither can reach it.** Copy the block into a `setup` body and hammer
that. It is a *reproduction*, not the real thing, and the procedure below keeps it honest.

#### Extract-and-hammer, step by step

**Step 1 — list the closure's inputs.** Every identifier the block reads that it does not declare
itself is an upvalue, and most of them are handles you can get in `setup`:

| upvalue | how to bind it |
|---|---|
| the entity (`Character`, `Humanoid`, `Player`, a rig) | take a **live one** from the world — not a fresh dummy. The whole point is its real size and shape |
| a required module | `require` it; in the game VM you get the live module with the game's own state |
| a service or an asset folder | index it directly |
| a config table or constant list | read it off the live script's module if it is reachable; otherwise copy it verbatim from the source, which is fine because it is data, not logic |
| a flag or timer local (`lastbeat`, `HoldM1`, `Gripping`) | declare it in `setup` and set the value that drives the branch you care about |
| a value that must change per call | use the call index — `return function(i) ... end` — or you benchmark a cache hit |

**Step 2 — make it not error, and only as much as you have to.** A copied block errors because
something it expected is missing. Fix the cause, not the symptom:

- **a missing child** the block reads → create it on the throwaway entity with the name it looks for.
  `Instance.new("Folder")` named `"Stun"` costs nothing and unlocks the whole branch.
- **a missing asset** → any instance of the right class with plausible properties.
- **a remote or an effect** → leave it. It is part of the cost you are measuring.
- **something you must not repeat 600 times** → **stub it** with a local no-op: a DataStore write, a
  `Player:LoadCharacterAsync()`, a `:Destroy()` of the thing the next iteration reads, a teleport, a
  purchase. Stubbing is correct here — and it biases the number *down*, so say so.
- **an early `return` that skips the expensive half** → drive the branch deliberately and **count
  it** (Step 3).
- **a `pcall` around the interesting part** → a copied block that throws is silently a cheap
  benchmark. Temporarily replace it with a direct call in the copy so the error surfaces.

**Step 3 — prove it ran the code you think it did.** Put `_G.ran = (_G.ran or 0) + 1` INSIDE
the branch you care about. Afterwards `run_luau { context = "server", code = "return _G.ran" }` should
give the calls the tool reports, plus the warmup's 5, or the fraction you expect. If it is nil, you
profiled the early return. Change the setup, not the block.

**Step 4 — fire it at the real rate, with entity-sized data.** See [Sizing the load](#sizing-the-load). If the block is a **loop body**,
the loop is the *multiplier*, so hammer the body and then multiply:

    per-call us x iterations per tick x rate x entities = ms/s

Or wrap the body in a `for` inside the returned function and measure the whole loop, which also
catches per-iteration allocation. Either way, watch the **hoisting trap**: if the original hoisted
something outside the loop (a lookup, a table, a position), your copy pays for it on every iteration
and will read as more expensive than the real code. Hoist it in the copy too, or say you did not.

**Step 5 — long blocks: plant them, do not paste them.** A `setup` string that is hundreds of lines
is fragile. In a `run_timeline` server event, plant the extracted block as a ModuleScript with
`tart.Make`, as [the Step 10 timeline](#the-step-10-timeline--plant-hammer-compare-prove-in-one-call) does. Then
`require` it from a three-line `setup` and call `tart.Profile.Hammer` there.

**Step 6 — say what was faked.** A copied block is a reproduction, so the report needs a short table:

| what | real / stubbed / faked | which way it biases |
|---|---|---|
| the entity | real, live character with 538 descendants | — |
| `Collector:AddItem` | stubbed to a no-op | **under**-reads: the real call schedules a destruction |
| the branch | driven by setting `ShiverStacks = 1` | matches the real trigger |
| the cache | warm from the first call | **under**-reads: cold calls do real work |
| `FireAllClients` | left in | **under**-reads with fewer clients than the real game: it sends once to each |

### Sizing the load

**The call rate decides whether the result means anything.** A body the game fires 10x/s has to be
hammered at 10x/s. `calls: 600, seconds: 2` is 300/s, and at 300/s you are measuring a load the game
never produces: caches stay warm, the collector works 30 times as hard, and a 40 us body reads
as 12 ms/s while really costing 0.4 ms/s. Size `calls` so `calls / seconds` is the
real cadence — 5–20/s for anything a beat, a tick, a remote or a player drives — and size the data
like the real thing (the whole 550-descendant character, the real model, real captured argument
shapes). Then convert every result the same way:

    per-call us x calls/s x live instances = ms/s

and rank the offenders by that ms/s. Per-call microseconds on their own do not tell you what to fix;
the ranked ms/s list does. Write that list down before you write any candidate.

The capture holds up to `frameLimit` frames, max 256, and fewer when busy frames fill its buffers. At 60 fps 128 frames is ~2.1s, 256 is ~4.3s.
Anything earlier is evicted and you'll be reading the tail of your load. So:

- `seconds` ≤ frames / 60. Default 2s with 128 frames is the right pairing. (The 60 is a
  playtest's frame rate; the edit DataModel runs far faster, which is why a capture taken there
  covers less wall time than you'd expect. Studio's window needn't have the focus: `profile_scripts` and
  a `run_timeline` that profiles lift its background limit, a quarter of the full rate, and say so when they can't. What you time in
  `run_luau` may be under that limit. Studio stays at the full rate until the playtest ends, so stop it when you're done.)
- `calls / (seconds * 60)` is calls per frame; the tool computes it unless you set `perFrame`. For
  the "one call a frame, what does it cost" number, set `perFrame = 1` and lower `calls`.

### Capturing without costing frames

A capture is work the game pays for, in the frame it happens. Get it wrong and the hitch you
measure is your own, or players feel your profiling. `profile_scripts` and `Profile.*` already
size and clean up their captures; these rules are for LibMP code you write yourself (a
`run_luau` snippet, a timeline event, a capturer left in the game). The numbers in
brackets are the working examples in [examples/](examples/).

- **The snapshot is one synchronous copy.** `CaptureToBufferSync()` copies the whole ring in one
  call, so the frame that calls it pays for every frame in the ring. Set the frame limit to what
  you'll read, before capturing: 16 for a periodic in-game check (`08`, `09`), 64 for a window
  you'll ship out (`10`), 128-256 only for a one-off deep dump where one hitch is fine. Changing
  the limit clears counter history, so set it once, up front.
- **Capture off between windows.** Recording costs every frame it's on. Keep the profiler on and
  `EnableCapture(false)`; for a window, `EnableCapture(true)`, `RunService.Heartbeat:Wait()` once
  per frame you want, `EnableCapture(false)`, then snapshot (`10`). Leave capture running only
  when you need frames from *before* the trigger (a spike you can't predict), and then keep the
  ring at 16 (`08`).
- **Never walk a capture in one frame.** A full iterator pass over 128 frames is a hitch of its
  own, from `server`, `client` and `plugin` alike, since they share the process. Open a session
  from the snapshot buffer, step the iterator a fixed number of times per `Heartbeat` (`09` does
  150), and don't take the next snapshot until the walk is done. From `run_luau`, open from a
  snapshot, never `OpenFromLiveData`.
- **In Studio, walk it after the playtest stops.** `CaptureToSlotSync(1)` stores the capture in
  slot 1 (of 4) without making a Luau buffer, and slots survive Play → Edit. Capture during the
  test, stop it, then `Session.OpenFromSlot(1)` in Edit mode, where nothing is running to hitch.
  `ResetSlot(1)` once the session is disposed.
- **Heavy analysis goes offline.** Write the buffer out as `.gprx` and walk it in Lute with the
  same API (`10` posts it to a Lute endpoint; `diff-captures.luau` compares two). Only the
  numbers come back into the game. `buffer.tostring` on a big dump allocates the whole thing
  again as a string, so keep the frame limit small, and pass
  `{ ContainerFormat = LibMP.Enums.ContainerFormat.Compressed }` to `CaptureToBufferSync` for
  anything you send over the network.
- **More than 256 frames is a stream, not a bigger ring.**
  `LibMP.Experimental.V1.StartMemoryStream(slot)` records for minutes into a slot; `StopStream()`,
  then open the slot on the next frame. The capture comes back in segments (the "long-capture
  segments" example in [libmp-guide.md](libmp-guide.md)). On a live client, `SetMemTargetMB` lowers
  the profiler's memory use at the cost of history.
- **Slots, compression, streams and `SetMemTargetMB` are LibMP 1.1** (the 2026-10-08 release,
  bundled here). If `LibMP.Control.CaptureToSlotSync` is nil, the place has an older module: use
  the buffer path, and offer to swap the module for `LibMP.luau` from this skill (that's a change
  to the place, so ask).
- **Let it settle first.** `09` and `10` wait 5-10 s before the first capture, so join and load
  spikes don't fill the ring and get read as the steady state.
- **Clean up on every path**, including the early return when `OpenFromBuffer` fails: `:Dispose()` the
  iterators, then the session, and turn capture off. `LibMP.GetMemUsed()` climbing means a leak.

### Sections — what they can and can't do

A section is timed between two breakpoints that never stop: one on `fromLine`, one on the next line
of code after `toLine`. Several sections can nest or sit side by side. Rules:

- Cover **whole statements**. A range that starts or ends inside a block is refused, with the reason.
- For a whole body, cover everything up to its final `return`. Without one, cover it all: the function's `end` ends
  the range.
- Inside a loop a breakpoint is hit once and not on every pass, so cover the whole loop. For the cost per
  pass, divide by the count, or move the body into a function and use `autoSections`.
- A run that returns early, errors or yields inside the range has no time. It's counted apart, so
  "40 runs, ...; 200 more returned" means the numbers describe 40 calls out of 240.
- Every hit costs a little, so a function called thousands of times a frame runs slower while it's
  counted. Compare its sampled time with a run without `autoSections` before quoting it.
- The user's own breakpoint on one of those lines is replaced, and the reply names it. Tell them, since Tart
  can't put it back.

### Reading the report

```
== Combat.ResolveHit ==
600 calls in 2.01s, ~11.2 KB allocated per call
your sections, timed from breakpoint to breakpoint:
  ResolveHit.partScan: 600 runs, total 1602.11ms, avg 2.670ms, max 9.10ms, worst frame 28.00ms
  ResolveHit.applyDamage: 600 runs, total 96.40ms, avg 0.161ms, max 0.90ms, worst frame 2.10ms
capture: 128 frames over 2140ms -- CPU frame mean 16.72ms, p95 24.10ms, max 41.30ms (frame 87, which Studio's MicroProfiler calls 12345)
Luau heap: 41.2 MB -> 47.9 MB (+6.7)

your labels, with what they call, in ms: total (runs, average, longest), most in one frame
  ::Combat.ResolveHit: 1810.20 (600, 3.017, 9.80), 31.10 in frame 87

top 15 scopes by self time, all CPU threads, in ms: self (with what they call, runs, longest)
  1790.30 (1810.20, 600, 9.80) ::Combat.ResolveHit [Script]
  402.10 (640.00, 128, 8.20) Physics/stepWorld [Physics]
  210.55 (2030.00, 1930, 12.00) $Script [Script]
  180.00 (...) Lua/GC [Lua]
  ...

slowest frames and what filled them, self time in ms
  frame 87: 41.30 -- ::Combat.ResolveHit 31.00, Physics/stepWorld 6.10, Lua/GC 3.20, ...
```

How to read it:

- **Self time** is what a scope spent *not* in a child scope. Inclusive is self + children. Rank by
  self; a parent with big inclusive and small self is just a container. Your function label's
  inclusive is the whole call; the sections above it tell you which part.
- **Worst frame** is the number a player feels. 3ms average with a 31ms worst frame is a hitch,
  not a steady cost — look at what else is in that frame (the "slowest frames" list) before
  blaming the function: GC, physics, a replication burst, all land in the same frame.
- **Your labels** are the targets' own, plus any `debug.profilebegin` names you passed in `labels`. They
  usually come back as `::label`, and the report matches either form. When you search a session yourself,
  use a mask that finds both, like `FindTimerId("*Combat.ResolveHit", true)`.
- **`Sleep` [Runtime] at the top of the self-time list** is worker threads
  waiting for work, summed over all of them. It's normal even when the main thread is overloaded, so it doesn't show
  headroom. Ignore it, and judge the load by frame time and the next rows.
- **`$Script`** is every un-labelled Luau scope. The sampled functions listed under the scopes say
  which ones it was. Without LibMP in the place, that list and your sections are all you get.
- **`Lua/GC` / `Luau/GC`** climbing with a rising heap delta means the function allocates tables, strings or
  instances per call. The fix is in the allocation, not in the GC.
- **Frame ids**: `frame N` is the index in the capture. The longest frame also has the number that
  Studio's MicroProfiler shows for it. Use both when you tell the user.
- **Physics/Render/Network groups** in the top list that have nothing to do with your load are
  the baseline cost of the place. Don't chase them in a script pass; `profile_scripts {}` says
  whether they're too high and names the parts or remotes behind them.
- `runs` counts closed scope instances; scopes still open at a frame boundary count their time in that
  frame but not as a run.
- `errored` in the load line means you profiled the error path. Fix `setup` and rerun.

### Digging deeper

The last capture stays in memory in the VM that took it, until the playtest ends, so leave `stop` out of
the `profile_scripts` call. After `profile_scripts`, read it with
`run_luau { context = "server", vm = "plugin" }`. After `Hammer` or `Observe` in a timeline event, leave
`vm` out.

```lua
local session = tart.Profile.Session()          -- LibMP session over the last capture
local lib = tart.Profile.LibMP()                -- the LibMP module itself
local report = tart.Profile.Analyze(tart.Profile.LastBuffer, { labels = { "X" }, top = 40 })
return tart.Profile.Summarise(report)
```

Useful LibMP snippets against that session (everything on `session` is `:` calls; constructors are `.`):

```lua
-- the scope tree of one frame, one thread, indented -- what actually ran in the spike
local frameId = 87
local tickToMs = session:FetchGlobalDesc().TickToMsCpu
local iter = session:CreateLogIterator()
iter:Configure({ SkipGpuThreads = true, SkipEvents = true, EmitThreadFrameEnd = true })
local state = iter:GetState()
local lines = {}
iter:RewindTo(frameId, frameId)
while iter:Step() do
    if state:IsExit() and not state:ThreadStackIsUnderflowed() and not state:ThreadStackWasOverflowed() then
        local depth = state:ThreadStackDepth()
        local el = iter:GetCurrentThreadStackElement(depth)
        local ms = (state:Timestamp() - el:EnterTimestampFrameLocal()) * tickToMs
        if ms > 0.2 then
            local name = session:FetchTimerDesc(state:TimerId()).TimerName
            local thread = session:FetchThreadDesc(state:ThreadId()).ThreadName
            table.insert(lines, string.rep("  ", depth) .. string.format("%.2fms %s [%s]", ms, name, thread))
        end
    end
end
iter:Dispose()
session:Dispose()
return table.concat(lines, "\n")
```

```lua
-- every counter under Luau, last value -- memory by category
local out = {}
local cIter = session:CreateCounterIterator()
local cState = cIter:GetState()
cIter:Configure({ RootCounterIds = { session:FindCounterId("**/Luau") } })
while cIter:Step() do
    local id = cState:CounterId()
    local sample = session:FetchLastCounterSample(id)
    table.insert(out, string.rep("  ", cState:RelativeLevel()) .. session:FetchCounterDesc(id).CounterName
        .. " = " .. (sample and string.format("%.2f", sample.Value) or "-"))
end
cIter:Dispose()
session:Dispose()
return table.concat(out, "\n")
```

```lua
-- per-frame time of one timer across the capture, to see whether it's steady or spiky
local timerId = session:FindTimerId("*Combat.ResolveHit", true)
local tickToMs = session:FetchGlobalDesc().TickToMsCpu
local perFrame = {}
local iter = session:CreateLogIterator()
iter:Configure({ SkipGpuThreads = true, SkipEvents = true, EmitThreadFrameEnd = true, TimerIds = { timerId } })
local state = iter:GetState()
iter:RewindTo(session:GetFrameIdMin(), session:GetFrameIdMax())
while iter:Step() do
    if state:IsExit() and not state:ThreadStackIsUnderflowed() then
        local el = iter:GetCurrentThreadStackElement(state:ThreadStackDepth())
        local f = state:FrameId()
        perFrame[f] = (perFrame[f] or 0) + (state:Timestamp() - el:EnterTimestampFrameLocal()) * tickToMs
    end
end
iter:Dispose()
session:Dispose()
return perFrame
```

The methods are in [libmp-api.md](libmp-api.md). What catches people out:

- Dispose iterators first, then the session.
- The iterator takes about 15 µs an entry, some 7 s for a 2 s capture, and `run_luau` stops after 10 s. Rewind to
  the frames you need, or pass `timeoutSeconds`, up to 60.
- Scopes cross frames: use `EnterTimestampFrameLocal` (clamped to the frame start) and handle
  `IsThreadFrameEnd` for scopes still open — that's what `Profile.Analyze` does.
- `Fetch*` returns plain tables (use these). `Get*` returns views invalidated by the next call —
  don't hold them.
- A `$Script` scope can carry its script's name as a scope label, which LibMP 1.1 reads (`Configure({
  TrackScopeLabels = true })`, `iter:GetCurrentScopeLabelCount()`, `:FetchCurrentScopeLabel(i)`).

Offline: the `.gprx` in `~/.tart/profiles/` (`tart.Profile.Observe` writes one only with `dump = true`) opens in Lute (github.com/luau-lang/lute) with
`require("./LibMP").Session.OpenFromFile(path)` and the same API. Use it when the capture is
bigger than you want to hold in Studio, or to compare two with [diff-captures.luau](examples/diff-captures.luau). `OpenFromFile`
also takes a MicroProfiler `.x.html` dump, so a capture the user saved from the MicroProfiler
menu works too.

### Cost that grows with uptime

`profile_scripts { memory = 10 }` names a script whose memory grows, so start there. Leaked connections and
loops can cost frame time while holding little memory. For those, run this at three points about a minute
apart; the slope in µs per second of uptime is the finding. Don't time `Heartbeat`'s own `dt`: the server waits out
each 60th of a second, so 5 ms more work a frame moved it by 1 ms, and `Stats.HeartbeatTime` by all 5.

```lua
-- context = "server"
local RS, Stats = game:GetService("RunService"), game:GetService("Stats")
local t, n = {}, 0
local c = RS.Heartbeat:Connect(function() t[#t+1] = Stats.HeartbeatTime; n += 1 end)
while n < 120 do RS.Heartbeat:Wait() end
c:Disconnect()
table.sort(t)
local sum = 0
for _, v in ipairs(t) do sum += v end
return string.format("uptime=%.1f mean=%.3f p50=%.3f p95=%.3f",
  workspace.DistributedGameTime, sum/#t*1000, t[60]*1000, t[114]*1000)
```

To price one leaked item, take the mean frame, create 10,000 of the item, take it again, remove them all, and
take it a third time. The third must return to the first, or you measured the GC and not the items.

### The Step 10 timeline — plant, hammer, compare, prove, in one call

```json
{
  "players": 1,
  "keepOpen": true,
  "events": [
    {
      "at": 0, "context": "server", "blocking": true, "label": "plant + hammer + compare + prove",
      "code": "local SS = game:GetService('ServerStorage')\n\n-- 1. the candidate, playtest-only\nlocal m = tart.Make('ModuleScript', { Name = 'Combat_Candidate', Source = [==[\n... the whole module with the fix applied ...\n]==] }, SS)\n\n-- 2. one setup body, both versions -- only the require differs\nlocal setup = [[\n  local pool = {}\n  for i = 1, 8 do\n    local rig = game.ServerStorage.Rigs.Dummy:Clone()\n    rig:PivotTo(CFrame.new(i * 6, 5, 0)); rig:SetAttribute('TartTest', true); rig.Parent = workspace; pool[i] = rig\n  end\n  local attacker = game.Players:GetPlayers()[1].Character\n  return function(i)\n    local target = pool[(i % #pool) + 1]\n    target.Humanoid.Health = 100\n    M.ResolveHit(attacker, target, 'Sword')\n  end\n]]\nlocal old = 'local M = require(game.ServerScriptService.Combat)\\n' .. setup\nlocal new = 'local M = require(game.ServerStorage.Combat_Candidate)\\n' .. setup\n\n-- 3. warm both, then the run that counts\ntart.Profile.Hammer({ { label = 'warm.old', setup = old, calls = 50, seconds = 0.5 }, { label = 'warm.new', setup = new, calls = 50, seconds = 0.5 } }, { dump = false, top = 1 })\nlocal text, failed, outcomes = tart.Profile.Hammer({\n  { label = 'ResolveHit.old', setup = old, calls = 600, seconds = 2 },\n  { label = 'ResolveHit.new', setup = new, calls = 600, seconds = 2 },\n}, { name = 'combat-compare', top = 12 })\nctx.report = text\nlocal delta = tart.Profile.Compare(outcomes['ResolveHit.old'], outcomes['ResolveHit.new'])\nctx.delta = { text = delta.text, better = delta.better, perCall = delta.perCall, worstFrame = delta.worstFrame, allocation = delta.allocation }\n\n-- 4. same inputs into both: returns, errors, state, broken-argument probes\nlocal Old = require(game.ServerScriptService.Combat)\nlocal New = require(SS.Combat_Candidate)\nlocal rig = SS.Rigs.Dummy:Clone(); rig.Parent = workspace\nlocal attacker = game.Players:GetPlayers()[1].Character\nlocal running = nil\nlocal function fresh(module)\n  return function(...)\n    running = module\n    rig.Humanoid.Health = 100\n    return module.ResolveHit(...)\n  end\nend\nlocal equiv = tart.Equiv.Check(fresh(Old), fresh(New), function(i)\n  return { attacker, rig, if i % 2 == 0 then 'Sword' else 'Axe' }\nend, { n = 200, state = function() return { health = rig.Humanoid.Health, combo = running.State.combo } end })\nrig:Destroy()\nctx.equiv = { passed = equiv.passed, text = equiv.text }\n\n-- 5. leave nothing behind: only what this run tagged, never by name\nfor _, rig in workspace:QueryDescendants('[$TartTest]') do rig:Destroy() end\nm:Destroy()"
    },
    {
      "at": 0.5, "context": "plugin", "label": "verify",
      "code": "local _, drift = tart.Tool('search_scripts', { drift = true, root = 'ServerScriptService.Combat' })\nlocal _, logs = tart.Tool('get_logs', { context = 'server', severity = 'error', sinceSeconds = 60 })\nctx.drift = drift\nctx.serverErrors = if logs:find('^no log lines') then 0 else 1"
    }
  ],
  "assertion": "ctx.delta.better and ctx.equiv.passed and ctx.serverErrors == 0 and ctx.drift:find('agree on all') ~= nil"
}
```

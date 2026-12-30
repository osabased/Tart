# Full-game performance sweep

Use this guide for broad discovery, startup analysis, and multi-client baselines. Steps 6–13 are in [candidate workflow](candidate-workflow.md).

## Step 0 — ask, then read the ledger

Ask before anything runs, because "optimize the game" and "the boss fight stutters" are different
passes. One AskUserQuestion call, all four at once:

1. **Where does it feel slow, and what's the target?** A place, a moment, a system, a player
   count — or "don't know, find it". The target (60 fps on a phone, server heartbeat ≥ 55,
   "this hitch gone") is when the pass stops.
2. **What should I drive?** The flows you can script (walk, fight, open the shop, fire remotes)
   vs the ones you'll play yourself while I capture.
3. **What's off limits, and how far can fixes reach?** Scripts not to touch, systems
   mid-rewrite, anything that talks to the outside world I shouldn't hammer. And whether
   structural rewrites are wanted when they're the big win — buffer-packed remotes, flattened
   grids, a data shape changed across files. Default is no: I propose those, I don't build them.
4. **How far on my own?** Stop after each report, or work the whole shortlist and only stop at
   a playtest with `scripts`.

"Don't know, find it" is a real answer: the pass starts with `profile_scripts {}`, then
**exploration** in Step 4. If they name a moment ("when a lot of enemies are alive"), that moment is
your load and everything else is context.

Then:

```
optimization_ledger { action = "read" }
```

Skip scripts marked `applied` or `rejected` unless the user asks; pick up `proposed` ones where
they stopped. An empty ledger is a fresh pass.

## Step 1 — base frames: the idle game, fully loaded

Before reading any code, capture a few seconds of a player standing still in the loaded game.
Everything in those frames runs whether anyone plays or not: per-frame loops, polling, idle NPC
AI, UI refreshes. It's the floor, and it tells the scan where to look first.

```json
{ "observe": { "seconds": 4 }, "top": 30, "name": "base" }
```

With no playtest open, `profile_scripts` starts one and waits until both sides have loaded and stopped
building. If this game needs longer (controllers that start late, a menu to get past), let a
`.tart/ready.client.luau` or `.tart/ready.server.luau` say when: `tart.help("ready")`.

Read it like any report ([Reading the report](profiling-howto.md#reading-the-report)). What you want
out of it: the base frame time and p95, every `Script_<Name>` / `::label` / `$Script` row in the
top 30, `Lua/GC` and heap.

**Slow joins.** The reply says how long the game took to be ready when that was over 2 s. If it is
over 5 s, or the user mentioned join lag, stop the test and capture the load itself, which the wait
above skips:

```json
{
  "ready": false,
  "events": [
    { "at": 0, "context": "client", "code": "ctx.ready = { tart.Load.Ready() }" },
    { "at": 0, "context": "server", "code": "ctx.load = tart.Profile.Observe(4, { top = 30, dump = true, name = 'load' })" }
  ]
}
```

`tart.Load.Ready` returns how it decided and the seconds from its call, here right after both sides connected. Without help that is a guess, `"settled"`:
the appearance has loaded and nothing was added to the character or PlayerGui for 1.5 s. For the
exact frame, ask the user to add a marker where setup ends, saying which file and line (it costs
nothing outside a capture), and pass `{ marker = true }`:

```lua
-- client: after every controller has started and the character is set up
Players.LocalPlayer:SetAttribute("TartClientReady", true)
debug.profilebegin("TartClientReady")
debug.profileend()
```

The server's twin is `TartServerReady` on the Player, at the end of its per-player setup; `marker`
waits for both. In the capture, `FindTimerId("*TartClientReady", true)` and the per-frame snippet in
[Digging deeper](profiling-howto.md#digging-deeper) find that frame: everything before it is load cost.

If base frames already blow the Step 0 target, that's the pass: the idle game is too expensive
before anyone plays.

## Step 2 — code analysis: one subagent reads every script

The scan runs in **one subagent**, not in this session: it reads every line of the game's own
code, and doing that here would fill your context with code that turns out to be fine. With the deep
read and the labeller that makes three agents at most, unless the user asks for more.

1. Write the map. It says who calls what; it doesn't decide what gets read.
   ```
   python <skill-dir>/scripts/hitmap.py "<repo>" <source folders> --out ~/.tart/optimization/<pass>/map.txt
   ```
2. Send the scan prompt from [scan.md](scan.md) with its slots filled. It runs in the
   background, so take the baseline (Step 4) while it does.

It comes back with coverage, a shortlist ranked by multiplier then tier, quick wins, callers, label
entry points, existing labels, copy counts, style notes, and what it checked and found fine. If COVERAGE is short of the
map's file count, send a second scan for just the missing files.

Then, in this session:

- Write its style notes to `~/.tart/optimization/<pass>/style.md`. Every candidate follows them
  (Step 9).
- Multiply findings in a cloned script by its COPIES count.
- Treat the shortlist as leads. The scan over-flags code that runs once and can misjudge a rate
  when the caller is several calls away; the base frames and Step 4's baseline settle which is
  which.
- Don't read the shortlisted scripts in full yet. The deep read does; you read one once it
  reaches the top of Step 5.

**An occasional spike tied to an event** ("sometimes a sound costs 4 ms") is usually something the
event triggers lazily, not the steady-state path: a decode, a first-time cache fill, instance
creation, a streaming request. List what the event can trigger before profiling the per-frame
code. Then time those items on the place's real data across the size range (largest, p90,
median), not one sample. The tail is the spike, and sizes can vary 50x.

### Label the game's hot code

The game's own code should carry `debug.profilebegin`/`debug.profileend` where frame time enters
it, so every capture — this pass, later passes, the user's own MicroProfiler — shows its systems
by name instead of one big `$Script`. `autoSections` only does that for one playtest; this goes in
the source and stays.

1. Take the scan's LABELS list: per-frame handlers, per-entity loops, remote handlers, generation
   loops that have no label yet. Entry points only, not every function — finer detail comes from
   Step 6 `sections` when an item needs it. If EXISTING LABELS shows a naming convention, use it;
   otherwise `<Module>.<function>`.
2. It touches many of the user's files without changing behaviour, so it's a Step 8 warning in
   short form: list the files and functions, say the labels only name the code for the profiler
   and cost about a function call each, and get a yes once for the whole list.
3. Send [the labeller prompt](scan.md#the-labeller--prompt-for-the-step-2-label-pass) to a subagent with
   the approved list. It edits the files on disk (Rojo syncs them) and returns one line per label.
4. Verify in one timeline: start a playtest, `get_logs { context = "server", severity = "error" }` and
   the same with `context = "client"` for compile errors,
   and a `tart.Profile.Observe` with every new label in `labels`. Each label should come back with `n > 0`; a
   missing one is an unbalanced pair or code that didn't run in the window. A script that fails
   to compile gets its labels taken back out straight away (git has the previous version).

From here every `Profile.Observe` and `Profile.Hammer` passes these in `labels`. `profile_scripts` has
no such option. If the Step 1 base frames were mostly `$Script`, take them again once now, and the
rank in Step 5 gets names.

## Step 3 — the deep read

Once the scan is back, one reviewer reads the worst scripts again: up to 5
from the shortlist, skipping files whose findings are all micro or run once. The prompt is
[The deep read](scan.md#the-deep-read--prompt-for-the-step-3-subagent). It confirms or dismisses each
scan finding and looks past them for anything the scan missed. Drop a finding it lists as DISMISSED
from the shortlist unless the base frames name it.

It's still a hypothesis: nothing has run the game. Step 5 ranks it against the baseline, Step 6
measures it, and nothing is applied on the deep read's say-so.

## Step 4 — the baseline, under real load

Take it while the scan runs. Under the load, `profile_scripts {}` names the physics, network, drawing,
interface and memory causes. This capture adds the frames:

```json
{ "observe": { "seconds": 4 }, "top": 30, "name": "baseline" }
```

Something has to be driving the game during those seconds, and by default **that's you**, not the
user. In order of preference:

1. **The moment the user named.** Build it: a timeline whose `server` event puts the game into
   that state (spawn the enemies, set the wave, give the player the item) and whose `client`
   events act it out (`input.WalkTo`, `input.Use`, `input.Click("Buy")`, `tart.Load.Wander`), with the
   `Observe` inside it. Reproducible, so the after-fix capture is the same load.
2. **Exploration, when nobody named anything.** Learn the game before profiling it, all in a
   couple of calls: `get_tree` on `ReplicatedStorage.Remotes` (or wherever the remotes are) and
   read the server handlers to see what players can trigger. Use `count_lines` and `lint_hotpaths`
   for per-frame work. A short `Remotes.WatchAll` during `Load.Wander` shows live argument shapes.
   Then **drive every flow you found**, one `Observe` each, in one timeline: walk the map with 4
   clients, fire each remote at its real rate with captured arguments, spawn whatever the server
   spawns (enemies, drops, rounds), trigger the round loop if there is one. The flow whose capture
   has the worst frames is the pass. Say which flows you drove and which you couldn't reach.
3. **The user plays.** Start the playtest, tell them exactly what to do for ten seconds, and call
   `observe` while they do. Best fidelity, but it's their time — use it for the things you
   genuinely can't script (a real fight, real UI habits), not as the default.
4. **Scripted players, generic.** One timeline: `players = 4` (or 8), a `client` event per player running
   `tart.Load.Wander(tart.input, { seconds = 6, seed = <player index>, remotes = { { remote = game.ReplicatedStorage.Remotes.Swing, args = {"Sword"}, perSecond = 2 } } })`,
   and a `server` event at 1s doing `ctx.baseline = tart.Profile.Observe(4, { top = 30 })`. Real
   movement, animation, replication and remote traffic, at the player count where per-player
   loops actually hurt.

Exploration is active: if reaching a state means calling the game's own module functions from a
`server` event (`Rounds.Start()`, `Spawner.Spawn("Boss", cf)`), do it: events run in the game's own
VM. Tell the user what you triggered, since a spawned boss in a test is still a spawned boss.

**When a real load isn't possible** — the state can't be reached from a timeline, it needs
something external (a DataStore full of real saves, a Discord bot, a live economy), or the user
can't play right now — fall back to hammering with the **most realistic fake data you can build**:
captured remote arguments (`Remotes.Shapes()`), rigs cloned from `ServerStorage`, tables shaped
like the live module's state, and call rates matching what the game does
(per-frame handler → `perFrame = 1`; a remote → how often a player fires it). Say in the report
that the numbers are synthetic and why.

Read the baseline [the same way](profiling-howto.md#reading-the-report). What you're looking for: user
labels or `$Script` in the top rows (script work), a `Lua/GC` row with a heap climbing (allocation),
and whether the worst frames are script-shaped or engine-shaped (`Physics/stepWorld`,
`Render`, `MegaReplicator`). If the top of the list is engine work your scripts don't drive,
say so now, with the parts or remotes `profile_scripts {}` named.

## Step 5 — rank: big wins first

Put the base frames, the scan shortlist, the deep-read findings and the baseline in one list, ordered
by what the game spends: self time and worst-frame share where the item shows up in a capture,
otherwise `per-call cost x calls/s x live instances = ms/s` at the real call rate ([Sizing
the load](profiling-howto.md#sizing-the-load)). Work it top down, by tier:

1. **Structural** — the wrong algorithm or the wrong cadence: per-frame work that should be an
   event, a tree walk or linear scan in a hot path, O(n²) pair checks, nested grid loops, a remote
   fired per frame or carrying fat tables, instance churn. This is where 5-50x wins live.
2. **Moderate** — hoisting, caching a lookup, batching instance writes, reusing a table.
3. **Micro** — anything under 2% of the worst frame or under 0.1 ms/s on its own: a local alias,
   `--!native` on a server script, a hoisted lookup, call-overhead shaving. These still count — twenty of them make
   a structural win — so don't drop them for being small. Group a script's micro items into one
   candidate, measured and applied together, in the developer's style. Drop one only when it
   would hurt readability (Step 9) or the group's combined win is within noise.

A scan or deep-read finding that shows in neither the base frames nor the baseline drops to "maybe"
however confident it is. One that does, at the top, is the next item. Once the Step 0 target is
met, ask before working the remaining micro groups; until then, keep going until what's left
measures within noise. Re-rank after every applied fix — removing the top item changes what's next.

Three things move an item up its tier: it grows with uptime; it unblocks others (a presence table for
state makes polls and guards cheap afterwards); or the engine already complains in the log (a track
cap, a memory ceiling, a DataStore budget), which is a bug today. The size of the edit is risk, never
merit. For what you leave alone, report the number: "measured at 0.24 ms/s per entity, below the
floor" is a finding, "looked fine" is not.

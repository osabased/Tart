# Measure and verify a performance candidate

Start here when a baseline or an explicit request has identified the target. Steps 0–5 are in [full-game sweep](full-game-sweep.md).

## Step 6 — zoom in: hammer it with LibMP

### Which function: `autoSections`

```json
{ "observe": { "seconds": 4 }, "autoSections": ["ServerScriptService.Combat"], "top": 30 }
```

Every function in `Combat` gets a row: exact calls (counted by breakpoints that never stop), time with
and without what it calls (sampled 10,000 times a second, which adds about a tenth), and time per call.
Functions that never ran are named too. Sampling can't
see one slow call among many: for a function's worst frame, cover its body with a `section`.

### How much and why: `targets` + `sections`

```json
{
  "targets": [
    { "label": "Combat.ResolveHit", "setup": "...", "calls": 600, "seconds": 2 }
  ],
  "sections": [
    { "script": "ServerScriptService.Combat", "fromLine": 88, "toLine": 104, "label": "ResolveHit.partScan" },
    { "script": "ServerScriptService.Combat", "fromLine": 110, "toLine": 131, "label": "ResolveHit.applyDamage" }
  ],
  "where": "server",
  "frameLimit": 128,
  "name": "combat-before"
}
```

Put every function from the script in the one call (up to 8 targets, each its own capture) with every
section you want, and `top = 40`.

Before writing a `setup` or `sections`, read [profiling-howto.md](profiling-howto.md) up to and including
"Reading the report". It says how to size `calls`: use the game's real call rate, not the 300/s above.

## Step 7 — who else depends on it

Before writing a candidate, find everything the change can reach. Grep the repo for the module's
requires, every call of the function, the remotes and signals it fires, and the attributes and
instances it writes; start from the scan's CALLERS and the deep read's `callers` but don't trust either to be complete. For
each consumer, note what it relies on:

- **Returns**: shape, order, and whether it keeps a returned table (a reused scratch table breaks it).
- **Side effects and their order**: events fired, properties set, instances created, replication.
- **Timing**: anything that assumes it ran this frame, yielded, or didn't.
- **Errors**: callers that `pcall` it and branch on the message.
- **The other side of the wire**: a remote payload change touches every handler on the other side.

That list becomes Equiv's `state` function and generator (Step 10) and the risk line in the report
(Step 11). A consumer you can't see (another place, a plugin, a saved data shape) is a risk you
name, not one you assume away. If the only safe fix changes a consumer, it goes through Step 8 with
this list.

## Step 8 — warn before anything large

A large change is explained to the user and agreed **before** you write it. Large is any of:
structural tier; more than one function or file; a changed data shape, remote payload, function
signature or module API; one system replaced by another (an event instead of a loop, a pool
instead of Clone/Destroy, a spatial hash, buffers, a flat grid); or more than ~40 changed lines.

Send this, then stop and wait:

```
**<Script> — <function>: proposed change (nothing written yet)**

What's wrong: exactly what the code does now, the lines, and what it costs, with the measured
numbers (e.g. "walks all 2,400 descendants of Map every Heartbeat to find doors, lines 40-58:
3.1 ms a frame, 19% of the worst frame").

What the new system does: how it works in plain words — what runs when, what it keeps, what it
replaces (e.g. "tags the doors once when the map loads and keeps them in a set that
CollectionService signals update; the Heartbeat reads the set").

What changes for the rest of the game: every caller and consumer from Step 7 and what it sees
differently, or "nothing".

Expected win and risk: the estimate, and what could break.

Files touched: the list.
```

A yes → Step 9. A no → ledger `status = "rejected"` with the reason, next item. Small local fixes
(moderate or micro tier, one function, no shape change) skip this step; they're still reported
and played before anything is applied (Steps 11-13).

## Step 9 — write the fix

Order of things to try, cheapest and safest first. Each one keeps behaviour identical when done
right; the note says what to watch.

1. **Do it on the event.** Move per-frame work to `:GetPropertyChangedSignal`, `.Changed`,
   `CollectionService` tag signals or `PlayerAdded`. Watch: things that relied on "eventually every
   frame" ordering. Throttling is the last resort: [when it is legitimate](antipatterns.md#cadence-changes-the-weakest-fix-and-when-they-are-legitimate).
2. **Hoist out of the loop.** Property reads (`part.CFrame`, `humanoid.Health`), service
   lookups, `GetDescendants`, `require`, `string.format` of constants, `Vector3.new` of constants.
   Watch: a property that the loop body itself mutates.
3. **Replace the tree walk.** `GetDescendants()` + `IsA` filter → `QueryDescendants("Class.Tag")`
   once, or `CollectionService:GetTagged` kept in a set updated by `GetInstanceAddedSignal`/
   `RemovedSignal`. Watch: instances added mid-frame.
4. **Replace the linear scan.** `table.find` / `for ... if v.Name ==` inside a hot path → a dict
   keyed by the thing you look up, built once and maintained. Watch: keys that change.
5. **Stop allocating.** Reuse a scratch table (`table.clear`), `table.create(n)` when the size is
   known, a `buffer` for dense numeric data, `table.concat` instead of growing a string with `..` in a loop.
   `Vector3` math doesn't allocate. Watch: a reused table escaping to a caller who keeps it.
6. **Batch instance writes.** One `PivotTo` instead of per-part `CFrame`, `BulkMoveTo` for many
   parts, set `Parent` last when building. Watch: code that reads a part's position between the writes.
7. **Cheaper primitives.** `WorldRoot:Raycast` with a tight `RaycastParams` and a filter list
   instead of a broad one; `GetPartBoundsInBox` with `OverlapParams.MaxParts`; `workspace:
   GetPartsInPart` avoided on complex meshes. Watch: results that differ at the edges.
8. **Spread it over frames with a time budget.** For work that arrives in lumps (a lazy load, a
   decode, a rebuild), run one coroutine resumed each `Heartbeat` that does steps until it has
   spent its budget (say 1 ms), then yields. A count budget ("2 loads per tick") isn't a frame
   budget when item costs vary. Watch: the largest single step that can't be split is your new
   worst frame, so the next lever is smaller items.
9. **Split it across Actors.** `Actor` + `task.desynchronize` for pure computation over many
   entities (pathing scores, LOS checks). The frame waits for every parallel phase to finish, so
   this only helps when the work is split across several Actors running at once. One job that
   can't be split costs the frame the same on an Actor as on the main thread; use 8 for that.
   Watch: writing properties, making or destroying instances, and any call
   the docs don't mark thread-safe need `task.synchronize`. Reads and queries such as `Raycast`, `FindFirstChild` and
   `part.CFrame` run in parallel. To check the join
   before building on it: an Actor that desynchronizes and busy-waits 25 ms per frame should push `Heartbeat` dt to
   25 ms. A wait that fits in the frame's idle time doesn't show.
10. **`--!native`**, or `@native` on one function, for numeric loops in server scripts (on clients it only works on Android).
   A breakpoint turns it off for its function, so `sections` and `autoSections` time the interpreted version. It doesn't help
   instance-heavy code. Watch: Studio on Windows ran the same loop no faster with it, in edit or in a
   playtest, so timing it there says nothing; report it as unmeasured, to be timed on a live server.
   `--!optimize 2` is what live games use by default, so adding it isn't a win; `--!optimize 1` left in a
   hot module is a loss.
11. **`pcall` in the wrong place.** Wrap the batch, not the element. Watch: an element that
    errors now aborts the batch — different behaviour, name it.

Keep the fix **local**: same file, same function, same signature, unless Step 8 got a yes for more.

Write the candidate as the **whole module with the fix applied** — you'll paste it into the
timeline below as a long string. If the function depends on the module's private upvalues, the
whole-module copy is what makes those exist. If it depends on *live* state the game filled at
startup, read it from the live module in `setup` and pass it in.

### Match the developer, keep it readable

Write the candidate the way `~/.tart/optimization/<pass>/style.md` (Step 2), or the file itself, says
this developer writes. A reviewer shouldn't be able to tell which lines are yours.

Skip a micro-optimization that makes the code hard to read — manual inlining, unrolled loops,
aliasing every global at the top, bit-packing ordinary state, cramming statements — unless it sits
in a measured hot loop and the win is real (≥ 10% of that function at the real call rate). If you
skip one, say so in the report with the number. An uglier fast version ships only when it really is
faster, with one line saying why.

### Leave a profiler label on what you changed

The candidate keeps a `debug.profilebegin`/`debug.profileend` pair around the hot section it
changed, so the Step 10 benchmark, the Step 13 re-observe and every later pass see it by name. Name
it `<Module>.<function>`, so numbers line up across passes; labels the game already has stay. The
rules for placing one are in [the labeller prompt](scan.md#the-labeller--prompt-for-the-step-2-label-pass).
A begin without its end takes in everything after it and Equiv won't catch that, so check that the
label shows up with `n > 0` and a believable time in the Step 10 report.

### Structural rewrites: buffers and flat arrays, on request

Both change a data shape, so they're proposed first and
built only when the user asks (Step 0, question 3, or a yes in Step 8):

- **Buffers for expensive network traffic.** A remote fired often with tables of numbers,
  Vector3s, enums or short strings → a `buffer` with a fixed layout (`buffer.writeu16`,
  `writef32`, …) packed on one side and read on the other. Smaller payloads and no table
  allocation per fire. Every handler found in Step 7 changes with it. Measure before and after
  with the `Network` scopes and the remote's KB/s ([network scopes](scopes/network.md)), not just script time.
- **Flattening nested loops.** Nested `for x … for z …` over `grid[x][z]` (world generation, chunk
  meshing, cellular automata, pathing grids) → one flat array indexed `(z - 1) * width + x`
  (`table.create(width * depth)`, or a `buffer` for numeric cells), neighbours by index offset, `x` in the inner loop,
  each cell's noise sampled once. Hold the rows in locals first (`local row = grid[x]`, and those either side for
  neighbours): that changes no data shape and measured faster than the flat array in interpreted Luau. An O(n²) all-pairs check → a spatial hash keyed by cell, so each
  entity only checks its neighbours. Watch: wrap-around at row edges, and every place that still
  indexes `grid[x][z]`.

When a top-ranked item has one of these, the report gives it as the structural option with its
expected win, next to the local fix you can make without asking.

## Step 10 — benchmark, compare, prove: one timeline

Planting, hammering old and new, comparing, proving equivalence and checking logs is **one
`run_timeline` call**. One server event (blocking) plants the candidate as `ServerStorage.<Name>_Candidate`, warms both
versions, runs `Profile.Hammer` on old and new with one shared `setup` body where only the
`require` differs, `Profile.Compare`s them, and runs `tart.Equiv.Check`. A
plugin event right after reads the server error log and whether Studio and the disk have the same version of
the script (`search_scripts { drift = true }`). The assertion wants all of it to pass. The
full payload to copy is [the Step 10 timeline](profiling-howto.md#the-step-10-timeline--plant-hammer-compare-prove-in-one-call).

Tag everything `setup` spawns (`rig:SetAttribute('TartTest', true)`) and clean up with
`QueryDescendants('[$TartTest]')`: a name match can delete the game's own instances.

The server event is `blocking`, so the plugin event's `at = 0.5` just means "after it".

- Playtest events run in the game's VM with `tart` in scope, so `tart.Equiv.Check` takes the modules the
  game itself requires. A plain `Source` write fails there, so make the candidate with `tart.Make`.
- `Equiv.Check` copies table arguments before each version sees them, but not Instances. The generator
  runs once per input, then old and new run in turn, so new sees what old did to a shared rig. Wrap each
  version in a function that resets the rig first. `state` is a snapshot taken after each call and diffed — put
  whatever the function is supposed to change in it. Probes (`arg 2: nil`, `arg 1: string instead
  of instance`, "no arguments") compare how both versions fail; a differing *error message* on a probe
  is a real finding — usually acceptable, always reported. It makes `passed` false; once you've judged it
  acceptable, rerun with `probes = false`.
- `Compare` reports ratios. `perCall 0.14` means the new version takes 14% of the time. `better`
  requires over 15% improvement in per-call time or worst frame, or over 25% in allocation.
  Regression limits are 5% for per-call time, 10% for worst frame, and 25% for allocation.
  A call that errored on either side makes it false too.
- The candidate goes in `ServerStorage` **inside the playtest**. Nothing is saved.
- Side-effect functions: `state` in `Equiv`, plus `tart.Remotes.WatchAll` before and
  `Remotes.Calls()` after each version if remotes are involved.
- **Reference is a saved output, not a fresh run** (a stored bake, a cached result): first
  recover the settings that produced it. Read them from the output, infer them (grid spacing from
  positions), or sweep one sample until it matches exactly. Only diff the whole output once one
  sample matches. Until then every difference is the settings, not the change. Suggest the
  producing code store its settings next to its output.
- **Two implementations of one spec disagree on a few cases** (a port, two backends): suspect the
  boundary rules each one takes from its own library defaults before blaming either. That's
  inclusive or exclusive range ends, start epsilons, tie-breaks. Make each one a named constant
  both sides use. Test data on a regular grid hits these "never happens" boundaries far more often
  than real data. Check the worst case element by element against an independent reference.

Numbers to weigh, in this order: worst frame, p95 frame time, per call, allocation per call, heap
growth. If `Compare` says "no meaningful change", it isn't worth the risk of any change. Say that.

## Step 11 — report

Written for the user, not for you. Plain words, no jargon they'd have to look up, the numbers
inline. Shape:

```
**ServerScriptService.Combat — ResolveHit**

What's slow: the part scan on lines 88–104 walks every descendant of the target rig on every hit
to find hitboxes. That's ~2.7ms a call, and with a few players swinging it was the biggest thing
in the worst frames (28ms of a 41ms frame).

Fix: tag hitbox parts once when a rig spawns (CollectionService "Hitbox") and read
GetTagged inside ResolveHit instead of GetDescendants + IsA. Same parts come back, same order
they're found in the rig. 14 lines change, all inside ResolveHit.

Numbers (600 calls, 2s, same fake data; baseline under real play had ResolveHit at 28ms of the
41ms worst frame):
  old  avg 3.02ms/call   worst frame 31.1ms   11.2 KB allocated per call
  new  avg 0.41ms/call   worst frame  6.8ms    0.4 KB allocated per call

Behaviour: Equiv.Check passed — identical returns and state over 200 inputs and 8 broken-argument
probes. One thing you should know: the old code warned "no hitboxes" via warn()
on every miss; the new code warns once per rig. Not a gameplay change, but it's a change.

Risk: rigs created without the tag won't register hits. Everything that creates a rig goes through
Spawner.Make, so tagging there covers it — but if there's a path I couldn't see, that's the hole.

Nothing is changed yet. I've started a playtest with the new version in — swing at a few dummies,
try a hit on a dead target, whatever you'd normally do. Hit Stop when you're done and the original
is back; tell me it's fine and I'll write it to Combat.luau.
```

Every report has those six parts: what's slow (with lines), the fix, before/after numbers, the
behaviour statement (including "identical" and every deviation however small), the risk, and the
offer. If you found a bug on the way — even one you didn't fix — it goes in a seventh line.

## Step 12 — let the user play the candidate

The Step 11 report goes out first. Then, in the same reply, start the playtest that runs the fix:

```json
{ "action": "start", "scripts": [ { "script": "ServerScriptService.Combat", "source": "...the whole module with the fix..." } ] }
```

Every script the fix touches goes in the one call, a small change as `edits = { { old = "...", new = "..." } }`
instead of `source`. Only the playtest runs the new version; the place
keeps the original. If a playtest is already up, it's restarted — say so.

Then **stop and wait**. Tell the user what to try: the specific flows that go through the
changed function, plus whatever the error-path check in Step 10 covered. Ask them to hit Stop (or
say so, and you call `playtest { action = "stop" }`) when they're done — that's the revert.

- **They say it's fine** → Step 13, `apply_fix`. Only now is anything changed.
- **They find a break** → the playtest gets stopped, the original is everywhere, and you have a
  bug report against the candidate. Fix it, back to Step 10, new playtest with `scripts`.

## Step 13 — apply, re-measure, keep or revert

Only after the user has played it and said yes.

```json
{
  "script": "ServerScriptService.Combat",
  "source": "...the whole module with the fix, or edits as in Step 12...",
  "check": "local Old = require(game.ServerStorage.__TART_Previous_Combat)\nlocal New = require(game.ServerScriptService.Combat)\n... same wrappers and generator as Step 10 ...\nlocal r = tart.Equiv.Check(old, new, gen, { n = 100 })\nreturn if r.passed then true else r.text"
}
```

If anything goes wrong, or the call is cancelled, the old file is written back and the reply starts with
`NOT applied:` and why. A file that somebody edited meanwhile stays as it is, and the reply says so. On success the playtest stays up running the applied code, so tell the user to
play it once more.

### Keep it only if the game feels it

Then re-observe the same flow under the same load as the Step 4 baseline — same timeline, same
player count, with the item's label in `labels` so its own row comes back. If the real-load
numbers don't show the win (worst frame and p95 within ~10%, and the item's ms/s not down by at
least a third), it doesn't earn its risk: write the previous source
back with `apply_fix` (the file as it was before the apply; git has it too) and tell the user. A
benchmark win the game doesn't feel isn't a win.

Either way, write the ledger with the real-load numbers:

```
optimization_ledger { action = "write", script = "ServerScriptService.Combat", entry = { status = "applied", summary = "tag hitboxes once, GetTagged in ResolveHit", worstFrameBefore = 31.1, worstFrameAfter = 6.8, perCallBefore = 3.02, perCallAfter = 0.41 } }
```

`status = "rejected"` and the reason for fixes that never got applied, or with both sets of numbers
for one the re-observe sent back; `"profiled"` with the numbers for scripts you measured
and found fine, so nobody profiles them again next week. Then back to Step 5: re-rank.

## Then

After the ledger write, one of three things, and say which:

- **Continue** to the next item on the re-ranked list on your own, if the intake answer was "work
  the list" — and to the next *flow* if the current one is clean: exploration isn't finished
  until every flow you found has a capture. Say which one and why. Group independent items into
  one call: one `profile_scripts` with both scripts' targets, one timeline whose `Hammer` call
  carries four targets.
- **Ask** where to go next when what's left measures within noise, the target is met, or the
  baseline says the cost is engine-side (physics, rendering, replication) and a script pass won't
  move it.
- **Pause** after every Step 8 proposal, every playtest with `scripts` and every `apply_fix`. Always. The
  checks are not a substitute for a human deciding on a large change or playing the game with the
  new code in.

## Searching in r-engine first

When a fix needs many measured tries (a hot pure-Luau function, remote calls, a leak) and
[r-engine](https://github.com/Anime-Vanguards/r-engine) is installed (`r-engine --version`), search there
([command reference](https://github.com/Anime-Vanguards/r-engine/blob/main/docs/cli.md)), then
bring the winner back here from Step 10. Its costs are an estimate, so the Studio number decides.

Content that exists only in Studio, such as a map, reaches r-engine as a file: call
`export_rbxm({ name = "Workspace", service = "Workspace" })`, then add
`--snapshot ~/.tart/files/Workspace.rbxm` to the r-engine command. Name the file after the service, or
r-engine warns and skips it.

## Keeping this skill current

This section is for work in the Tart repo. Elsewhere, tell the user what the skill missed.

When a pass turns up a pitfall this file doesn't cover, a mistake it should have stopped, or a
step the loop is missing, edit the skill before you move to the next script.

- Put it where it'll be read when it matters: the step it changes, the matching section of
  `profiling-howto.md`, or `gotchas.md` for "a wrong-looking result means X".
- Write what happened and what to do instead, with the number you measured. If an existing rule
  turned out wrong, fix or delete it instead of adding a second one beside it.
- Leave out what a tool's own message already says, and tell the user in one line what you added.

**LibMP itself:** track `main` of github.com/Roblox/libmp, not releases — main gets commits that
never get a release. `gh api repos/Roblox/libmp/commits?per_page=10` against the "Build timestamp"
header in `LibMP.luau`. On new commits, rebuild `LibMP.luau` from main (`src/README.md`), refresh
`libmp-api.md` / `libmp-guide.md` (from `docs/api-reference.md` and `docs/SKILL.md`), `scopes/` (from
`docs/ALL-SCOPES.md`) and `examples/` (from `examples/luau/`), then reread "Capturing without costing frames" and "Digging deeper" in the how-to against
what changed. Check `src/plugin/Lib/CaptureLog.luau` against it too: it reads the capture's bytes itself, and for a
format version it doesn't know every report falls back to LibMP's much slower iterator without saying so.

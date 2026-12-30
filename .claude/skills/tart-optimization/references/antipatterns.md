# The catalogue: how bad code is shaped, and what it costs

Read a hot script against this list *before* you profile it. If you can name the shape, you already
know roughly what it costs and what the fix is; the profiler is for the cases you cannot name.

A script with two or more of these is a rework candidate ([propose, then
build](candidate-workflow.md#step-8--warn-before-anything-large)). One of them, on a script that runs
per entity per tick, is usually the whole pass.

*Entity* means whatever the script is cloned into or loops over: a character, an NPC, a tool, a
room, a UI row.

---

## 1. The god-script: one file, twenty unrelated jobs

**Tell.** Thousands of lines that hold movement *and* combat *and* status effects *and* visuals *and*
sound *and* UI *and* economy writes. Sections that share nothing but a tick, or a function of 1,000+
lines behind one timer gate.

**Why it is terrible.** Every concern is welded to every other concern's cadence. The UI section
runs at the combat section's rate; the cosmetic section runs on the server because the combat
section is there. Nothing can be turned off, tested, moved to a client or given to another thread,
because it is all one closure over the same locals.

**Price it.** Count the *concerns* and the *copies*: 9 concerns cloned into 40 entities is 360
concern-instances. Then price each concern separately (entries 3–8) and sum.

**The fix.** Split by concern, not by line count: see [the recipe](#decoupling-a-god-script-the-recipe).

**Risk.** Local upvalues are the coupling. Everything a section reads from the enclosing scope
becomes a parameter of the new module or a handle it is given at construction.

---

## 2. One copy of a script per entity

**Tell.** `count_lines` lists the same script name under many parents. In a capture the
`Script_<Name>` scope has an `n` far above the frame count.

**Why it is terrible.** You pay N times for the script's *existence* before it does anything: N
copies of every connection, closure, table and module-level cache that would have been shared. Every
loop over peers inside it becomes N².

**Price it.** `N × (connections + per-tick body)`, and `N²` for a section that loops over peers.

**The fix.** One manager that iterates a table of entities. The entity carries data (or a handle);
the manager carries behaviour. Cache shared things once.

**Risk.** Anything that looked the entity script up by name (`entity.Brain`, `child.Script`)
breaks. Grep for those first and either keep a stub or fix the call sites.

---

## 3. State modelled as Instances

**Tell.** Flags, timers and counters that are `Folder`s, `ValueBase`s or `Accessory`s parented to the
entity and read back with `FindFirstChild("Stun")`, `FindFirstChild("Dead")`. The tell that seals it:
the same `FindFirstChild` name appears hundreds of times in one file.

**Why it is terrible.** Four costs at once. (a) Every flag is a real instance: allocation, tree
mutation, memory, a GC object. (b) It is **replicated to every client** when created and destroyed,
whether or not any client needs it. (c) Every read is a name lookup: measured across real places, a
table read is ~0.01 µs and `FindFirstChild` ~0.12 µs, so **~12×** (a flag that isn't there costs over 1 µs
under a parent with 500 children, as all of them are compared), and it is usually the single
most-executed operation in the file. (d) *Every tree walk in the game* gets more expensive.
Characters in the wild carry 500+ descendants, 100+ of them state and cosmetic instances.

**Price it.** `reads/s × 0.11 µs` for the lookups, plus `instances churned/s × (~3–13 µs)`, plus the
replication of each, plus the extra descendants in every tree walk. A maintained presence table
measured 14× cheaper than the equivalent `FindFirstChild` reads.

**The fix.** State in a table keyed by entity, owned by the manager (entry 2). Where something
outside the module must see it, publish at the boundary: one attribute, one signal or one
`CollectionService` tag, not one instance per flag. Keep durations as timestamps in the table.

**Risk.** The name is a contract with the rest of the codebase. Scope it to one manager first, prove
it there, and treat the rest as later slices.

---

## 4. Polling instead of listening

**Tell.** A tick body whose sections are all shaped `if Entity:FindFirstChild("X") then … end` or
`if value == Y then`. The giveaway: the thing being polled **already has a signal elsewhere in the
same file**. The slow version counts too: `while task.wait(1) do` for the life of the server around a
physics query, a scan or a DataStore read, for a condition that changes once an hour.

**Why it is terrible.** It turns a rare event into a permanent cost that scales with entities, and
nobody can tell from the code what actually triggers the effect.

**Price it.** `(guard cost + any work the guard lets through) × rate × entities`. A poll that
re-applies a visual every tick is priced by the visual, not the check. For DataStore and HTTP polls,
count the request budget instead of milliseconds.

**The fix.** Subscribe to the signal and do the work on the transition. If a condition has no signal,
create one at the place that mutates it (a `BindableEvent`, an attribute, one call into the manager).
Truly periodic work (a decay, a heartbeat) stays on a timer: put a cheap check, such as a timestamp
comparison, in front of the expensive part, and give the loop a lifetime.

**Risk.** Ordering. A poll runs in a fixed position in the tick; an event runs whenever it fires.
Name the change, and check nothing depended on "after the other section".

---

## 5. Re-deriving a constant per tick

**Tell.** `RaycastParams.new()`, `OverlapParams.new()`, `Random.new()` or `TweenInfo.new()` inside a
loop, `GetDescendants()`/`GetChildren()` every tick to find something that only changes on an event,
tables rebuilt per frame, `require()` inside a function.

**Why it is terrible.** Tree walks are the worst of these: a full descendant walk on a real character
measures **~9–14 µs** and rebuilds a list that was identical last tick. Repeated identical walks in
one tick body are the most common single waste in old Roblox code.

**Price it.** The primitive's measured cost × rate × entities. A 14 µs walk at 10 Hz across 12
entities is 1.7 ms/s from one line.

**The fix.** Hoist it out of the loop, or cache it with a **named** invalidation point (the event
that changes it). Replace "walk everything and filter" with a query that filters engine-side, or with
a maintained set.

**Risk.** A cache with no invalidation. Name the table for what it holds and the line where it is
cleared.

---

## 6. Cosmetic work on the server

**Tell.** Tweens, `Sound:Play`, particle `:Emit`, `Transparency`, camera shake, hit markers, damage
numbers, UI text, screen flashes, all in a server Script.

**Why it is terrible.** The server pays frame time to compute something only clients can see, and
then pays again to replicate every property step to every client.

**Price it.** Server self time for the section, plus each replicated property write × clients. A
per-tick tween on 10 parts is 10 writes × N clients × rate.

**The fix.** The server decides and sends the *facts* once (`FireAllClients("Hit", {position,
material})`); each client renders its own particles, sounds and tweens at frame rate.

**Risk.** Anything the server later *reads back* from the cosmetic (a part it checks, a flag it
sets) must stay authoritative. Split those deliberately.

---

## 7. Minting a resource per call

**Tell.** `Instance.new`, `:Clone()`, `TweenService:Create(...):Play()`, `LoadAnimation`,
`Random.new()` inside a function that runs per hit, per tick or per player action.

**Why it is terrible.** These allocate, and several of them **accumulate**. `LoadAnimation` per play
mints a new track every call (a measured 70 calls produced 70 distinct retained tracks), and an
Animator plays 64 at once, after which it *refuses to play new ones* and only logs it. Instance
churn means tree mutation, replication and GC.

**Price it.** `calls/s × per-call µs` for the CPU, plus the retained objects. The hard limit is
usually the real bug: it doesn't slow the game down, it breaks a feature.

**The fix.** Create once, reuse: a pool for projectiles and VFX, a cached handle per distinct
asset. Key caches by owner and clear the entry when the owner is destroyed. Weak keys don't do it for
instances: the entry can go while the instance lives, and one whose value refers to its owner never goes.

**Risk.** Reused objects carry state. Reset every property you rely on, and make sure nothing keeps
a reference to a pooled object after it is returned.

---

## 8. Unbounded loops, immortal threads, growing connection counts

**Tell.** `while task.wait() do` / `while true do` with **no** `break` and **no** lifetime
condition. Guards that are always true (`if entity then`: an upvalue stays truthy after
`Destroy()`; you want `entity.Parent`). `:Connect(` inside a tick body or a loop with no matching
`Disconnect`. Loops that `continue` past the only `task.wait()`.

**Why it is terrible.** These cost *forever, more*. Each is a coroutine the scheduler resumes for the
life of the server, holding its closure's references alive, and every use adds another. Servers die
of this at 40 minutes of uptime, which is why a short profile misses it.

**Price it.** [Cost that grows with uptime](profiling-howto.md#cost-that-grows-with-uptime) measures
it. State the consequence in uptime: "this eats a frame budget after N minutes".

**The fix.** Give every loop a lifetime (`while self.Parent do`), hoist the loop out of the per-item
case (one loop writing N things, not N loops writing one thing), and disconnect on the event that
ends what the connection was for.

**Risk.** Something may have relied on the loop outliving its object. That is usually the bug, but
name it.

---

## 9. The duplicated family

**Tell.** The same 20–60 line block repeated per weapon, skill, race, item or UI row, differing only
in constants and asset names.

**Why it is terrible.** Every copy is *also* on the hot path, so you fix the performance bug 60
times, and the 61st copy is the one you miss. Every copy has drifted slightly.

**Price it.** `copies × per-copy cost`. 60 copies of a 12 µs call at 3/s is 2.2 ms/s from one
mistake.

**The fix.** Data plus one implementation: the variants become a table of constants.

**Risk.** Drift. Diff two or three copies against each other before collapsing them. The differences
are either data (move to the table) or bugs (name them).

---

## 10. Guards re-typed at every site

**Tell.** `if Entity:FindFirstChild("Stun") then return end` and eleven friends, repeated at 40
call sites in slightly different orders.

**Why it is terrible.** Each guard is a lookup, and the list is a *rule* that now lives in 40
places. It is the main reason a hit path costs more than the hit does.

**Price it.** `sites × guards × lookup cost × rate`.

**The fix.** One predicate (a table of state names and one function that evaluates it) plus an early
return.

**Risk.** Spot the sites where the order actually differs; those are behavioural, not cosmetic.

---

## 11. Dead code and disabled features still in the file

**Tell.** Commented-out blocks of hundreds of lines, folders named `useless*`, `old*`, `backup*`,
unreachable code after a `return`, feature flags nobody remembers.

**Why it is terrible.** No runtime cost, but it misleads every measurement (a lint count over dead
code is not a finding) and every reader, most of all inside a hot loop.

**The fix.** Propose deleting it; version control has it.

**Risk.** Confirm it is actually unreachable first: read the control flow rather than counting
connections above an early `return`.

---

## 12. Nesting instead of early returns

**Tell.** Indentation that reaches 10–15 levels. A function whose closing `end`s are hundreds of
lines from their openings.

**Why it is terrible.** You cannot see where a block ends, which is how an unbalanced profiler scope
(entry 15) or a misplaced guard survives review.

**The fix.** In code you are already editing, invert the condition and return early.

---

## 13. Writing to replicated properties that did not change

**Tell.** `v.Enabled = true`, `v.Value = x`, `part.CFrame = …` executed every tick on every affected
instance, with no comparison against the current value.

**Why it is terrible.** Less than it looks. Writing the value a part already has (`Transparency`, `CFrame`)
measured no traffic and no changed event, so only the write and the work of computing the value are wasted. A value
that really changes is another matter: `Transparency` of 300 parts every frame sent 230 KB/s to one client.

**Price it.** `profile_scripts {}` names the server's changes that fill the network. By hand:
`writes/s × instances × (write cost + replication cost)`. The write is small (measured ~0.1 µs), and replication
counts only for values that change.

**The fix.** `if v.Enabled ~= true then v.Enabled = true end`. Where the whole loop exists only to
re-assert a constant, set it once at the place that creates the thing.

**Risk.** Something may depend on the periodic re-assert (a property that gets flipped elsewhere).
Check who else writes it; if someone does, fix *them*.

---

## 14. Per-entity events where one batch belongs

**Tell.** `FireAllClients`/`FireClient` inside a loop over entities or effect parts: one remote per
particle, per damage number. Several remotes that are really one event with a discriminant.

**Why it is terrible.** Each call is serialisation plus bandwidth, per client. A loop that fires 20
remotes per hit is 20 messages per hit per client.

**Price it.** `profile_scripts {}` names the remotes that fill the network. By hand: `calls × clients`
messages against one call carrying a table. For the same data it saves less than the message count suggests: 20 small fires a frame against one measured 18% less traffic and 43% less
server time.

**The fix.** Batch the tick's changes into one event with a list. Merge remotes that share a
handler into one with a discriminant.

**Risk.** Payload size. A batch that grows with entity count needs a cap or a diff.

---

## 15. The instrument that lies

**Tell.** `debug.profilebegin`/`profileend` pairs that do not sit at the same block depth. Any
`return`, `break` or error between a begin and its end. Labels that are *registered* but record
nothing. A label name that does not describe the range it covers ("Sun checking" that also wraps
everything else).

**Why it is terrible.** You will draw conclusions from it. A leaked scope stays open until
its thread yields or ends, so its label takes in everything after it. A label whose range changes with a
branch means two different things in two runs.

**The fix.** Keep every pair balanced at one depth and let the name describe exactly the range
([the rules](scan.md#the-labeller--prompt-for-the-step-2-label-pass)). When a label registers but
records nothing, suspect the nesting before you suspect the code. A profiler defect you fixed goes in
the report as a finding.

---

## 16. The load-time monolith

**Tell.** A `require`d module that builds tables, scans services, clones templates and connects
everything at load.

**Why it is terrible.** It is a join-time hitch and a memory floor for every server. It also hides
failures: an error at the top kills everything below it while anything above keeps running.

**Price it.** Load wall time × servers, plus the memory.

**The fix.** Build on first use, per entity on demand, not on require.

**Risk.** Initialisation order dependencies, the coupling entry 1 describes.

---

## Decoupling a god-script: the recipe

A decoupled concern can change *cadence*, *owner* (client, Actor) and *data shape* independently, and
those three are where the orders of magnitude live.

1. **List the concerns** by asking "what would break if I deleted this section?" Movement, combat
   resolution, status, targeting, visuals, audio, UI, economy, persistence.
2. **List the coupling**: every upvalue each concern reads. That list *is* the interface.
3. **Pick the concern with the highest priced win**, not the easiest one. Almost always status
   state (entry 3) or the per-tick re-derivation (entry 5), because they are read by everything.
4. **Extract it with the same cadence first.** One module, same rate, proven equivalent. This is the
   step that makes the rest safe.
5. **Then change its cadence, owner or data shape**, one at a time, on one entity type first, under
   the same scripted load, measuring after each.
6. **Leave the wiring file thin**: a table of requires and a table of subscriptions. If it still has a
   1,000-line function in it, you moved code without decoupling.

---

## Cadence changes: the weakest fix, and when they are legitimate

The order of preference, best first: **remove the work → do it on the event → do it once for the
batch instead of per entity → move it to another owner (client / Actor) → change the data shape →
throttle.** Throttling is last on purpose:

- It is legitimate when the *spec* only needs "eventually": a decay, a UI refresh, a proximity check
  whose tolerance is seconds. Say "this body needs to run at N Hz because X" and prove the latency is
  invisible.
- It is **not** a substitute for fixing the shape. A throttled poll is still there, still
  O(entities), still wrong at 3× the player count. It is also the fix most likely to be reverted by
  the user, because it *feels* laggier.
- It costs reaction latency, and the "eventually every frame" ordering that other code may have
  relied on. Name both in the report.

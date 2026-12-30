# Profiler and playtest gotchas

Open this reference when a result looks wrong.

- **Worst frame is nowhere near your label** → the spike is physics, GC, rendering or another
  script. Say so; don't optimize the thing you were asked about if it isn't the thing.
- **The game hitches every time you capture** → the snapshot or the walk landed in one frame. See
  [Capturing without costing frames](profiling-howto.md#capturing-without-costing-frames).
- **Observe shows nothing script-shaped** → nobody was playing during the window, or the load
  driver hadn't started yet. Put the `Observe` a second after the `Wander` events begin.
- **`autoSections` shows `?` for calls** → the row says why. A function on one line, or one that starts
  with a `while` or `repeat` loop, has no line that runs once per call; its time is still sampled.
- **Calls are 0 but there's time** → the function was already running when the window opened.
- **Equiv reports differing error messages on probes only** → the two versions fail the same
  inputs differently (`attempt to iterate over nil` vs `attempt to get length of nil`). Behaviour
  change on bad input; usually fine, always in the report. How to rerun without them:
  [Step 10](candidate-workflow.md#step-10--benchmark-compare-prove-one-timeline).
- **No labels in the report** → the function never ran (setup errored, check the load line), the
  label has a typo, the capture evicted it (load longer than frameLimit), or the scope was in a
  context you didn't capture (`where`). In Play Solo server and client share a process, so
  LibMP's scopes hold both sides whatever `where` is. Sampled functions and call counts are only `where`'s.
- **Labels exist but record nothing** → the code between them never ran. **A label far too long** → a
  `debug.profilebegin` without its `profileend` ([entry 15](antipatterns.md)). Grep for a begin and its
  matching end sitting at different indent levels.
- **`$Script` dominates** → un-labelled Luau. The list of sampled functions names it. Some LibMP
  builds also have a `Script_<ScriptName>` row per script. Read its `n` as well as its time: far more
  than one a frame means many clones of the script, so count the live copies before optimising the code in one.
- **Heap climbs every run and never drops** → a leak. `profile_scripts { memory = 10 }` names the
  script. Look for connections not disconnected, tables keyed by instances that are gone, `Clone()`
  without `Destroy()`. Profile the *cleanup* path too. Frame time that climbs with uptime:
  [how to measure it](profiling-howto.md#cost-that-grows-with-uptime).
- **LibMP won't load** → wrong version for this Studio build (`IsBackendReady()` false), or it was
  pasted into the script editor and Studio truncated it. Get the release file.
- **Playtest restart lost state** → `playtest` with `scripts` and `apply_fix` restart a running one. Warn the
  user first if they had something set up in it.
- **`sections` time the wrong lines** → Studio's copy isn't the one on disk, and line numbers count in
  Studio's. `search_scripts { drift = true }` lists the scripts that differ.
- **Small scopes but a long wall time** → the function yields, and a profiler scope ends at the yield.
  `tart.Bench.Run` gives wall time; profile the non-yielding pieces separately.
- **Numbers look impossibly small** → the function early-returned on your fake data. Check that
  `sections` inside it show runs.
- **`FindTimerId(x) or fallback` never falls back** → it returns `0` when it finds nothing, and `0` is
  truthy in Luau. Compare against `0`; IDs start at 1.
- **`::DevConsoleMaster`, `::Commit` (up to 15 ms), `Typesetter::shape` or `fillGuiVertices` in the
  top rows** → the Developer Console is open. Ask for it to be closed before capturing.

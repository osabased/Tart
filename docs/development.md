# Changing Tart

Once per clone: `rokit install`, `npm ci` and `mise trust`. After that:

```bash
mise run quick           # while you edit: what your change can break, against the last commit, or main when all is committed
mise run quick Links     # tests by name or file: plugin, server and simulator
mise run check           # before you commit: builds and tests what changed since it last passed
mise run -f check        # everything; add -c to go on after a failure
```

`quick` is a first look, not proof: it leaves out tests that start a whole server or Studio while quicker ones stand as
close to the change, and names them; `--all` adds them. It finds what a test uses from the paths written in the code
(`server/scripts/uses.mjs`), so write them as literals. When nothing names a changed file, it runs everything.

The full check is bound by the processor: much of it processes starting, and Windows' virus scanner reading what they
load. Another order, one shared runner or limit, and Node's compile cache made no difference that could be measured. What
did was a file whose tests wait one after another: the last file to finish holds up all of it, so give what must run alone
a file of its own.

## Rules

- Keep Tart to its job: what needs live Studio, in few steps and few tokens ([what it's for](../README.md#what-its-for)).
  When a separate tool can answer from files, point a guide at it and leave the feature out of Tart. Don't bundle r-engine,
  r-interface or r-object: they are GPL-2.0, and their commands change between releases.
- Keep development time minimal and iterations fast. Get each answer from the quickest thing that can give it: `quick`, then
  `check`, then one Studio check with `--only`, and the full Studio run once before a release. Test a new behaviour offline
  where the simulator can show it. When Studio does something the simulator doesn't, teach the simulator.
- A change that makes `quick`, `check` or `live` slower needs a reason in its commit. When a step is slow or has to be repeated
  by hand, fix the step. Never get faster by dropping a check that can still catch something.
- Tart's edge is speed and few tokens. No new tool, runtime dependency or up-front text without a measured gain;
  `test-upfront.mjs` holds the size down.
- When real calls show agents working around a built-in, name it in `server/src/codemode/tips.ts`. Try the pattern on those
  calls first: a wrong tip costs more than a missed one.
- After changing a tool's `Definition`, run `lune run server/scripts/snapshot-tools write`: the server lists tools from
  that snapshot.
- A test may not wait for real time to pass. Use the virtual clock in `tests/`, or make the wait a setting and shorten it.
- Work on several things at once in worktrees under `.local/wt/`. They find the repo's own `node_modules`, so they need
  no install: `git worktree add .local/wt/<name> -b <name>`, then `mise run build` there.

## Pull requests

Every pull request carries benchmarks in its description, and a check on GitHub fails without them:

- **Speed, always.** `mise run bench-pr` measures your build against the commit you left `main` at and prints the table
  to paste. It is free and takes about a minute, without Studio. The same code twice came within 5%.
- **Real agents, when they see or do something different:** tools, replies, tips, skills. Run the tasks your change affects
  [with real agents](#with-real-agents), once on `main` and once on your branch, with `--products this`, and paste both
  reports. It costs money and needs Studio, so when agents can't notice the change, write `Not needed: ` and why.

## In Studio

Most changes need no Studio. For what only Studio can answer:

```bash
mise run live -- --only undo    # one phase or check; --list names them
mise run live                   # what your change can break: the checks whose last pass no longer holds
mise run live -- --full         # also those that still hold, before a release; --all adds the slow, rare ones
mise run live -- --compare      # the same jobs on Tart, the original and Roblox's own server
```

A pass holds until Studio's version or something the check used changes. The server counts whole for every check, and so
does code the checks share. The plugin counts by the tools a check called, so a change to the bridge brings back nearly every
check. The checks marked `asksStudio` pass over both. `--list` says which would run and why.

It builds, opens a test place in Studio windows of its own, and leaves nothing behind, also after Ctrl+C. Your own windows and
plugins stay as they are. `--keep` leaves the windows open, which saves the next run opening them. `--trace` writes down every
message between Studio and the server. On a Mac it says what to install and open.

The phases are shared out over up to three windows, as many as save time and there is memory for; `--windows 1` runs one after
another, for when a check fails only beside others. Each window has its own place file, server and home folder. All Studio
windows share the plugins folder, the saved break on errors and the one file multiplayer tests start from, so a phase that
changes one of the last two is marked `alone` in `checks.mjs` and never runs beside another such phase.

Studios that start together can sign you out: a start trades in the sign-in when that is 14 minutes old, two at once trade in
the same one, and Roblox then ends it. So whatever starts a Studio process goes through `oneStart` in
`server/src/studio/starts.ts`, which holds across every Tart process on the machine: a fixture window, `tart.open`, and a
playtest with two or more players, for which the bridge takes the turn itself. A turn lasts until all of it has connected,
which is after Studio has signed in. Play Solo runs in the window's own process (`solo-process`) and takes none. A
multiplayer test that a check starts past Tart, with `StudioTestService` itself, is in nobody's queue, so start it through
`playtest`.

A built server is picked up by itself: the background process restarts once no call or playtest is running. Open chats keep the old
one until a new session. After a change to `sandbox-worker.ts` or what it imports, one whose sandbox isn't running yet can't
run scripts any more and says that it needs a new session. Copy `Tart.rbxmx` to Studio's plugins folder. Restart Studio then, unless its
setting `ReloadLocalPluginsOnChange` is on.

## With real agents

What a real agent pays and gets right is measured apart, and costs money: about $0.60 a round of the twenty tasks of
FOUR-WAY.md for Tart, $5.20 for all four products. The twenty in `tasks-played.mjs`, which play the running game, cost
about $1.40 a round for Tart. Without `--tasks` all forty run. It stops at `--limit` dollars, 10 unless you say otherwise.

```bash
node server/scripts/agent-bench/run.mjs --tasks live-round,click-order --products this,original --repeats 3 --out DIR
node server/scripts/agent-bench/run.mjs --report DIR    # the tables, from results that exist
```

The README's table comes from it. When you measure again, change the README and
[FOUR-WAY.md](../server/scripts/agent-bench/FOUR-WAY.md) together. That page has what to install first and the command for
its twenty tasks. Copy the records into `server/scripts/agent-bench/records/` with `publish.mjs` beside it, which leaves out
what is about your computer and account.

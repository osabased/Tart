# Implementation guide template

Include the decisions and APIs that an implementation brief depends on. Use the parts of this template that apply to the task.

```markdown
## Implementation guide

### Approach
1. <the steps in order, each one a thing the subagent does, naming the function or field it lands in>
2. ...

### Where it fits
- parent module: <path>, the hooks it calls (`Step`, `Activate`, `OnHit`...) and their exact signatures
- types it uses: <exported type names and the file they come from, pasted>
- defaults table: <pasted, or the fields to add>

### Example code
<a real, complete-enough piece written to the project's coding style. Without one: every param, return,
local and module table typed, exported types for data shapes, defaults table, named locals one
step per line, stacked one-line guards (continue in loops), lookup/dispatch tables, startedAt +
duration timers, children as data + hooks, Parent set last, tabs, semicolons in data tables,
backtick strings, `function X.Method(self: any, ...)`, and comments only for a why the code can't show.
Write the hard part, not a trivial part. The subagent copies the shape, so it has to pass
the project's own rules itself.>

### Roblox APIs
For every API the code needs that isn't already used in the repo, or was added or changed since 2024:

| API | signature | use it like | gotcha |
|---|---|---|---|
| `Instance:QueryDescendants(selector)` | `(string) -> {Instance}` | `model:QueryDescendants("BasePart")` | query the smallest root you can; a class name also matches its subclasses |

- check each one in the Roblox docs (create.roblox.com/docs), or a Roblox skill if you have one. Never from memory alone
- name the deprecated thing it replaces, so the subagent doesn't reach for it

### Lifecycle cases
For every timer, trigger, handler and piece of per-player state, what happens when:

| case | what the code does |
|---|---|
| the player is dead or respawning at the moment it fires | <e.g. timer stays set, the loop retries next step> |
| the player respawns mid-phase | <where they go, by role and phase> |
| the player leaves mid-phase (each role) | <state cleared; does the round/feature end?> |
| the thing is already true when it starts (already inside, already holding, already at 0) | <e.g. sweep GetPartsInPart when the trigger turns on> |
| it's called twice, or Stop runs before Start | <safe no-op> |

- Steps whose order matters say why in one line, so the subagent doesn't reorder them.
- When the guide picks an engine mechanism (Touched, CharacterAdded, attributes, tweens), the Roblox APIs table names what it misses.

### Don't
- <the mistakes a model makes on this kind of task, as wrong-vs-right code>
```

Optional: [check-style.sh](../scripts/check-style.sh) greps Luau files for that default style (`bash check-style.sh <files>`). Use it on the example and the worker's files only when the project follows that style, or after editing its two rule lists to match.

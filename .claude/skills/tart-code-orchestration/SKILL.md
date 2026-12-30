---
name: tart-code-orchestration
description: Coordinate authorized agents on Roblox code, Studio checks, and UI review with Tart. Use when delegation is requested and the work benefits from separate scoped briefs or independent review.
---

# Coordinate Tart work

The coordinating agent owns the design, shared contracts, verification, and decisions about what ships. Use the project's own guidance for provider choice, permissions, and approvals. Assign another agent when the work can stand alone.

## Scope a brief

- Give the agent the goal, the files or Studio session it owns, the required behavior, the relevant project rules, and scoped verification. Include needed paths and schemas because the agent may begin without the conversation.
- For implementation that needs a design decision, define the approach, interfaces, lifecycle cases, and engine APIs before handing it off. When the brief needs a worked code example, engine API notes or a table of lifecycle cases, fill in the [implementation guide](references/implementation-guide.md).
- Keep changes to a shared contract with the coordinator. Have workers report a blocker when their brief needs an interface or decision it lacks.
- Keep `tart.publish` with the coordinator: it replaces the live place, so it needs the user's yes and the finished, reviewed files.
- For UI work, specify the story, exact states and sizes, captures, and fix list. Keep the final visual decision with the coordinator. When the look is matched to a reference, follow [tart-visual-loop](../tart-visual-loop/SKILL.md).

## Batch known work

Before calling a tool, group work whose inputs are already known. Use one call when the tool accepts a list. Send independent reads together where the client supports it. Wait when a result determines the next input or when actions share mutable Studio state.

Put this rule in briefs that include tool use. Use one `run_timeline` for the scheduled actions and checks in a playtest and one `profile_scripts` request for known targets. Finish an audit before replacing the story it reads. A Studio window holds one playtest and one mounted story, so put a single agent in charge of each window. On Windows an agent can get a window of its own with `tart.open(file)`. Give each a file of its own, since asking for one that is open gives the same window. Agents that share one connection to Tart then have several windows between them, so have each call its own by handle: `tart.place(name)`.

## Close the loop

Have the worker report its changes, checks and outcomes, and anything still unclear. Review the diff against the requested behavior and project rules, verify it through the normal entry point, and give focused correction instructions if needed. Check each claimed result in the relevant tool output or artifact before using it in the final report.

A compact brief can use this shape:

```markdown
## Goal
User-visible result and acceptance criteria.

## Scope
Owned files or Studio session, shared contracts, and relevant project rules.

## Approach
The decisions already made and the tool batches the agent can run independently.

## Verify
Scoped checks, expected output, and what to report if blocked.
```

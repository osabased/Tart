# Updates need a click in Studio

Nothing updates on its own, not the server and not the plugin: otherwise one compromised commit
would run on every machine using Tart, with nobody looking.

Updates need Tart to be [installed from a clone](../README.md#setup).

## The Updates section in the panel

Always visible, under the auth token. One row for the server, one for the plugin, each with its
own **Update** button that's only live when there's something to apply. A third row, with **Add**, is there
only while Rojo's plugin needs Tart's script. **Check** asks the server again at any time. The server also
pushes the state on every connect, from a `git fetch` at most ten minutes old, and the plugin prints a line
to Output when the server or the plugin has an update, so you see it without opening the panel.

The state is `updates/state { server, plugin, rojo, running, head, git, gitProblem }` (pushed) and the reply to
`updates/check` (on demand):

- **server** — `{ from, to, commits }` when the server's git checkout is behind upstream. The
  server runs `git fetch` to find out; nothing is merged. Clicking Update sends
  `server/update-apply { commit }` with the commit it was shown; the server fetches again and refuses
  if upstream moved since, or if the checkout has local edits or commits. It runs `npm ci` (which builds
  the server and the plugin) in a git worktree under `.git/tart-update`, and only when that has worked
  does it rename the results into place and `git merge --ff-only <commit>`. The merge is last, so an
  update that fails or is cut off anywhere before it is still on offer; a failed swap is undone. A
  second click during an update waits for the same one.
- **plugin** — `{ sha256, destination, fresh, bytes }` when the `Tart.rbxmx` bundled next to the
  server differs from the installed one. Clicking Update sends `plugin/update-apply { sha256 }`;
  the server re-reads the bundled file, refuses if the sha no longer matches, and otherwise
  writes it (temp file + rename). Studio loads a changed local plugin when it starts, or at once if its setting `ReloadLocalPluginsOnChange` is on.
- **rojo** — `{ sha256, destination }` while Rojo's plugin lacks the current
  [`src/rojo/Door.luau`](../src/rojo/Door.luau). Rojo's plugin can't be reached from outside, so `tart.sync` needs
  this script put ahead of Rojo's own start script; nothing else in the file changes. Clicking Add sends
  `rojo/update-apply { sha256 }`. Rojo's updates write its plugin anew, so the sha a person approved is kept, and
  `tart.sync` puts that very script back by itself. Another version of it is offered again.
- **running / head** — the commit this server process started from vs. what its checkout is at
  now. They count as the same while the running build still matches the source. After an update the shared bridge restarts itself onto the new build once no call or playtest
  is running, but a chat that is already open keeps the old one until you start a new session, or stops running scripts and says why. While
  the two differ the panel says so. Applying the server update also refreshes the plugin row, since the new
  checkout usually brings a new build. If the update changes the protocol version, the restarted bridge
  refuses the old plugin for everything but updates: the panel says `refused`, and its Update buttons still work.
- **git** — false when the server isn't a git checkout, git can't be found or `TART_GIT` is `off`. `gitProblem` says
  which, and the server's row shows it.

Only an authenticated edit session can send any `update-apply`, and only for the exact commit
or sha it was offered. A proxy process, a playtest peer or a bare socket can't.

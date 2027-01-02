<p align="center">
  <img src="assets/logo.png" alt="A frosted strawberry Pop-Tart" width="220" />
</p>

<h1 align="center">Tart</h1>

<p align="center">
  Lets a coding agent work in Roblox Studio, in few steps and few tokens.
</p>

Tart connects Claude Code, or any other MCP client that runs local servers, to the place you have open in Studio. The agent can read and change the place, run Luau, start playtests with several players, take pictures and find slow code.

It does all of that through one tool, `execute`, which runs a short script. A whole job fits in one call:

```js
return await tart.playtest({
  action: "run",
  server: `
    local player = game.Players:GetPlayers()[1]
    local character = player.Character or player.CharacterAdded:Wait()
    character:WaitForChild("Humanoid").WalkSpeed = 32
    return character.Humanoid.WalkSpeed`,
  client: `
    task.wait(0.5)
    return game.Players.LocalPlayer.Character.Humanoid.WalkSpeed`,
})
```

```text
{"server":{"value":32},"client":{"value":32}}
```

That started a playtest, set a speed on the server, checked that it reached the player and closed the test. The agent only reads the last line.

## What it's for

Tart is for work that needs **live Studio**: reading and editing the open place, playtests, what the player really sees, real lag, and exporting maps and UI to files.

When the project's files or an exported file can give the answer, these tools are quicker and don't need Studio. They are separate installs, and Tart works without them:

| To check | Use |
|---|---|
| Game code: repeatable tests, several players, comparing two versions | [r-engine](https://github.com/Anime-Vanguards/r-engine) |
| How UI looks and fits a screen | [r-interface](https://github.com/Anime-Vanguards/r-interface) |
| How a model looks, and what it costs to draw | [r-object](https://github.com/Anime-Vanguards/r-object) |

They imitate Roblox, so confirm the final result in Studio with Tart.

## What you get

- **Little to read up front.** The tool list and instructions stay under 3,400 characters, and a test fails if they grow past that. An agent looks up the rest when it needs it, with `tart.help("playtest")`.
- **Short answers.** Similar rows share one header, repeated log lines are printed once, and a very long reply becomes an overview. The whole of it stays available through `tart.out(id)`.
- **The game's real state.** In a playtest, `run_luau` runs beside the game's own scripts, so `require` returns the module the game is using and not a fresh copy.
- **An agent that can play.** It walks, looks, clicks and holds prompts with the player's real keys and mouse, and reads the screen as text or pictures.
- **Playtests that end.** A test counts as stopped only once its window has closed. Errors the game threw are in the reply, asked for or not.
- **Undo.** Each edit an agent makes with `run_luau` is one step in Studio's undo history. That history doesn't cover script text, so `tart.Undo()` puts back what `tart.Edit` changed.
- **A steady connection.** A small background process on `127.0.0.1:8792` holds the link to Studio, so restarting your agent or opening a second one doesn't drop it.

## Setup

You need **Node 22.13 or newer**, **git** and **Rojo 7.8.1 or newer** on your `PATH`. With Rokit, run `rokit install` in the cloned folder before `npm ci`, and it gets Rojo.

1. Clone and build. This also makes the Studio plugin, `Tart.rbxmx`.

   ```bash
   git clone https://github.com/osabased/Tart
   cd Tart
   npm ci
   ```

2. Add it to your agent. For Claude Code:

   ```bash
   claude mcp add tart -- node "<path to Tart>/server/dist/index.js"
   ```

3. Copy `Tart.rbxmx` into Studio's plugins folder and restart Studio. The folder is `%LOCALAPPDATA%\Roblox\Plugins\` on Windows and `~/Documents/Roblox/Plugins/` on macOS.

4. Start an agent session once, which creates your token, then print it:

   ```bash
   npm --prefix server run token
   ```

5. On the **Plugins** tab in Studio, click **Tart**, paste the token and press **Connect**.

6. In your game's folder, tell its agents about Tart:

   ```bash
   node "<path to Tart>/server/dist/index.js" init
   ```

   This adds a short block to the game's `AGENTS.md` that says how to use Tart, and leaves your own text as it is. Once per game is enough, since Tart keeps the block up to date. If the game has a `CLAUDE.md`, `init` tells you the line to add to it.

To check the setup, ask your agent to run `tart.status()`.

**Updating:** the panel's **Updates** section shows when this repo has something newer, and installs it when you press **Update** ([how it works](docs/plugin-updates.md)). Then start a new agent session, because an open one keeps the old version.

**Guides:** `.claude/skills/` teaches an agent building, UI, timelines, debugging and optimization. There is nothing to copy: an agent reads one from any folder, as in `tart.help("tart-ui")`.

## Tools

In a script, every tool is `await tart.<name>(args)`.

| Read and change | |
|---|---|
| `run_luau` | Runs Luau in the editor, or on the server or a client of a playtest. |
| `query` | Finds instances by class and returns the path of each with the fields you name, or only a count. |
| `get_tree` | Shows what is under an instance, with similar siblings on one line. |
| `search_scripts` | Lists, searches and reads the place's scripts. `drift: true` compares Studio with the files on disk. |
| `tart.Edit` | In Luau, finds and replaces in a script: `tart.Edit("ServerScriptService.Shop", {{"price = 5", "price = 6"}})`. |
| `count_lines` | Lists scripts by length and marks the ones with hot loops. |
| `get_logs` | Reads Studio's output. |
| `define`, `libs` | Keep a Luau module for this place, so later calls can use it as `tart.lib.<Name>`. |
| `export_rbxm` | Saves part of the place to `~/.tart/files/<name>.rbxm`. |
| `save` | Saves the place to the local `.rbxl` file it was opened from, as Ctrl+S does. Places on Roblox are left to you. |

| Studio windows (Windows only) | |
|---|---|
| `open` | Opens a `.rbxl` file or a Rojo project in a Studio window of its own. |
| `close` | Closes a window that `open` opened, and never another one. |

| Test | |
|---|---|
| `playtest` | Starts, stops or checks a playtest, or does a whole run in one call. It can change scripts for that one test, add network lag, or play on a phone, tablet or console. `record: true` films it. |
| `run_timeline` | Runs steps on Studio, the server and the clients on one clock, with real input and assertions. |

| Play, in a client's Luau | |
|---|---|
| `tart.input` | The player's real keys, mouse and fingers: `tart.input.Click(button)`, `tart.input.Hold("W", 1.5)`. |
| `input.WalkTo(part)`, `input.LookAt(part)`, `input.Use(prompt)` | Walk there, turn the view, or hold a prompt's key. When a player couldn't do it, the error says why, such as the door in the way. |
| `tart.Screen()` | What the player sees, as a few lines of text: what is written, the buttons, the prompts in range, and what changed since the last look. |
| `tart.Shot(label?)`, `tart.Film(seconds, count?)` | Pictures of what the player sees, at the moment your code picks. |

| Look | |
|---|---|
| `capture_view` | Takes pictures from any camera, up to 24 views in one call. In a playtest it can show exactly what the player sees, also on several devices at once. |
| `mount_story` | Shows a UI Labs story in Studio. |
| `screenshot_ui` | Draws a `ScreenGui` or one of its parts to a PNG. |
| `audit_ui` | Checks strokes, corners, flat fills, fonts, bold text and centred text for signs of generated-looking UI. |
| `inspect_style` | Explains which `StyleSheet` rules reached an instance and which didn't. |
| `upload_image` | Uploads a PNG to Roblox and returns its asset id. |

| Speed up | |
|---|---|
| `profile_scripts` | Says why the game is laggy, or times the functions and scripts you name. |
| `lint_hotpaths` | Finds code that tends to be slow, without running it. |
| `apply_fix` | Writes a fix to the Rojo file, runs your check and takes the fix back if it fails. |
| `optimization_ledger` | Remembers what was measured, tried and kept in each place. |

Good to know:

- **Several windows:** `await tart.places()` lists the connected windows, and `tart.place("My_Game_3f2a")` picks one.
- **A window to test in:** `await tart.open("default.project.json")` builds the project and opens it, and from then on `tart.*` goes to that window. Before each playtest it gets the scripts that changed on disk. Tart says so when something else changed too, or when somebody edited in the window by hand.
- **Rojo and Rogen:** `await tart.sync()` serves the project in your agent's folder and connects Studio to it. When that would delete something only Studio has, or the place never had this project, Tart lists the changes and waits for your yes. Press **Add** beside Rojo in the Tart panel once, then restart Studio.
- **Ready to play:** a playtest answers once the game has loaded. If yours needs more, such as a round that has begun, write `.tart/ready.server.luau` or `.tart/ready.client.luau`, which returns true when that side can be played. `tart.help("ready")` has an example.
- **Errors:** a one-player `playtest` started with `variables: true` also shows the local variables where an error happened. This works on Windows, with Studio set to never break on errors.
- **Video:** `playtest({ action: "run", record: true, ... })` keeps an `.mp4` of the player's view, with sound, in `~/.tart/videos/`. Studio records up to 30 seconds, of one player.
- **Publishing:** `await tart.publish({ placeId: 123, live: true })` runs `rojo upload` on the project in your agent's folder. It replaces the whole live place with what the files build, so anything that is only in Studio is lost from it. Without `live: true` it sends nothing. With `placeId` in the project file you don't have to name it. For a Rogen project, have Rogen write its `.project.json` first and pass that as `project`.
- **Building:** `tart.Scene.Lint(root)` in Luau finds floating and buried parts, surfaces that flicker, and collision mistakes.
- **Icons:** `node server/scripts/icons.mjs spec.json` draws SVG icons as large PNGs, ready for `upload_image`. Run `npm --prefix openpencil-headless install` once before the first one.

## Assets from files

`assets` uploads a game's images, sounds, videos, animations and models, and writes a Luau module with their ids. It works from files, so it needs no Studio. Run it yourself, or have your agent run it:

```bash
node "<path to Tart>/server/dist/index.js" assets            # in the game's folder, or name the folder after it
node "<path to Tart>/server/dist/index.js" assets --check    # uploads nothing, and fails when something is out of date
```

Say who owns the assets in `tart.assets.json`, in the game's folder. `input` and `output` are optional, and these are their defaults:

```json
{
  "creator": { "userId": 123 },
  "input": "assets",
  "output": "src/Assets/Shared/assets.luau"
}
```

A group's assets take `{ "groupId": 123 }`. The Open Cloud key is the one under [Settings](#settings). The module follows the folders, so `assets/ui/coin.png` is `assets.ui.coin` in Luau. Commit it with `tart.assets.lock.json`, which keeps an unchanged file from being uploaded again.

- **Files:** png, jpg, jpeg, bmp, tga, mp3, ogg, wav, flac, mp4, mov, fbx, gltf, glb, rbxm and rbxmx, up to 20 MB, or 3.75 GB for a video. Pictures have to be under 8000x8000. Roblox checks the rest, such as how long a sound is and [how many you may upload](https://create.roblox.com/docs/cloud/guides/usage-assets#supported-asset-types-and-limits).
- **Animations:** a `.rbxm` or `.rbxmx` in a folder named `animations`, at any depth, is uploaded as an Animation. Anywhere else it is a Model.
- **3D models:** an fbx, gltf or glb becomes a Model with MeshParts in it. Open Cloud has no way to choose import settings such as scale, so use Studio's Importer when they matter.
- **Videos:** Roblox takes [2,000 Robux for each](https://create.roblox.com/docs/ui/video-frames). Tart uploads one only when `tart.assets.json` has `"videoPrice": 2000`, the most you'll pay for each.
- **Line endings:** if Git changes them in `.gltf` or `.rbxmx` files, the files count as changed on another computer. `*.gltf -text` and `*.rbxmx -text` in `.gitattributes` prevent it.
- **An upload that was cut off:** when nobody can tell whether Roblox got the file, Tart doesn't send it again. It says where to look and what to do next.

## Measured

`claude-sonnet-5-6` at medium effort did 20 jobs in a small game with Tart and with three other Studio servers: [Gizmo](https://github.com/V4IN-GLORY/Gizmo), which Tart grew out of, Roblox's own, and [Chrrxs'](https://github.com/chrrxs/robloxstudio-mcp).

| | Tart | Gizmo | Roblox | Chrrxs |
|---|---:|---:|---:|---:|
| Right answers | 40 of 40 | 99 of 100 | 100 of 100 | 99 of 100 |
| Input tokens, all 20 jobs | **442k** | 958k | 2,773k | 1,346k |
| Time, all 20 jobs | **403 s** | 505 s | 562 s | 442 s |
| Cost, all 20 jobs | **$0.58** | $1.07 | $2.26 | $1.28 |
| Cost, the 9 in a running game | **$0.23** | $0.65 | $1.17 | $0.62 |
| Cost, the 11 in the editor only | **$0.36** | $0.43 | $1.09 | $0.70 |

Each number is for doing all the jobs once, and the lowest is bold. The others did five rounds. Tart did two, a day later and after an update, with a Roblox game open that probably slowed Studio down.

- Tart costs less than Roblox's server and Chrrxs' at both kinds of work, and less than Gizmo where the game has to run. In the editor alone, the lead over Gizmo is too small to be sure of.
- Tart isn't best at everything: Gizmo fixed a shop screen for a quarter less, in under half the time.
- All four got nearly everything right, so these jobs don't show which is more accurate.
- This is one model and one small game, and Tart was tuned on some of the jobs. On eight others that it was never tuned on, the update made a job 23% cheaper on average.

[How it was measured](server/scripts/agent-bench/FOUR-WAY.md) has the ranges, the limits and every run.

<details>
<summary>How long single calls take</summary>

Measured separately, in one Studio window and without Chrrxs' server. Medians of 30 rounds, or 10 for playtests:

| | Roblox | Gizmo | Tart |
|---|---:|---:|---:|
| Text an agent gets before any work, tokens | 27,000, or 2,800 where tools load on demand | 1,013 | **838** |
| `run_luau` | 83 ms | 50 ms | **17 ms** |
| Find, change and verify parts | 83 ms | 49 ms | **17 ms** |
| `capture_view`, two views | | 2,093 ms | **557 ms** |
| Starting a playtest, until both sides answer | 3,348 ms | 2,620 ms | 2,670 ms |
| Stopping a playtest | | 1,446 ms | **996 ms** |
| Start, ask server and client, stop | 4,430 ms, 4 calls | 3,798 ms, 1 call | 3,770 ms, 1 call |

Some Studio sessions refuse plugins the faster way of taking pictures. Four views then take about 1,800 ms with Studio in the background, or 1,000 ms in front. `mise run live -- --compare` measures it all again.

</details>

## Settings

Set these as environment variables when you add the server:

```bash
claude mcp add tart -e TART_PROJECT="D:/MyGame/default.project.json" -- node "<path to Tart>/server/dist/index.js"
```

| Variable | Default | What it does |
|---|---|---|
| `TART_PROJECT` | nearest `default.project.json` | The Rojo project that `apply_fix`, drift checks, `tart.sync` and `tart.publish` use. |
| `TART_MODE` | `code` | `code` gives the agent only `execute`. `hybrid` adds `run_luau`, `query` and `playtest` as tools of their own. `classic` lists every tool. |
| `TART_PORT` | `8792` | The port. Set the same one in the panel. |
| `TART_HOME` | `~/.tart` | Where the token, pictures and saved modules are kept. The contact sheets in `views` go after 30 days. |
| `TART_DISABLED_TOOLS` | none | Tools to hide, separated by commas. |
| `ROBLOX_API_KEY` | `~/.tart/roblox-api-key` | The Open Cloud key. A page in your browser asks for it when you first publish, and `tart.key()`, or `node "<path to Tart>/server/dist/index.js" key` in a terminal, opens that page at any other time. Do that before your first `assets` or `upload_image`. One key works for every project. Windows encrypts it, and a Mac keeps it in the Keychain. [`assets`](#assets-from-files) and `upload_image` need it to read and write assets. For `tart.publish` it needs `universe:publish` for the game, on a key of a user and not a group. |
| `ROBLOX_GROUP_ID` | none | `upload_image` uploads to this group instead of your account. |

<details>
<summary>Less common settings</summary>

| Variable | Default | What it does |
|---|---|---|
| `TART_TIMEOUT_MS` | `30000` | How long a tool without a limit of its own may go without reporting progress. |
| `TART_CODE_TIMEOUT_MS` | `120000` | How long an `execute` script may run, not counting the tools it calls. |
| `TART_MAX_CALL_MS` | `900000` | The longest any call may take, whatever progress it reports. |
| `TART_MAX_MESSAGE_MB` | `64` | The largest message the plugin may send. |
| `TART_NO_DAEMON` | off | `1` stops Tart from starting its background process. |
| `TART_LIST_OFFLINE` | off | `1` keeps listing the tools of closed places. |
| `TART_QUERY_MODE` | `query` | How `classic` mode offers queries: `query`, `baseline`, `helpers` or `defer`. |
| `TART_PLUGINS_DIR` | Studio's plugins folder | Where plugin updates are written. |
| `TART_AUTO_SYNC` | on | `0` stops Tart from connecting a place to its Rojo or Rogen project without being asked. `tart.sync()` still does. |
| `TART_FULL_RATE` | on | Studio draws a window without the focus at a quarter of its frame rate. `profile_scripts` and a `run_timeline` that profiles lift that until their playtest ends. `0` leaves it as it is. |
| `TART_GIT` | `git` | The path to git, if your agent's `PATH` doesn't have it. `off` turns update checks off. |

</details>

## When something is wrong

Run `tart.status()` first. It lists the connected windows, or says what to do when there is none.

- **The panel says `refused`:** the panel's Token field must hold what is in `~/.tart/token`, or the plugin and the server are different versions. Update both in the panel.
- **It keeps saying `reconnecting`:** nothing is listening on that port. Start an agent session.
- **It says `not connected`:** press **Connect**.
- **The background process is stuck:** run `node server/dist/index.js --stop-bridge`. The next call starts a new one.
- **Updates says this isn't a git clone, or can't find git:** install from a clone, or set `TART_GIT`.

## Working on Tart

| Folder | What is in it |
|---|---|
| `server/` | The MCP server, the sandbox that runs `execute` scripts, and the background process. |
| `src/plugin/` | The Studio plugin: panel, tools and playtest runner. |
| `src/rojo/` | What Tart puts into Rojo's plugin so that `tart.sync()` can connect it. |
| `tests/` | The plugin's tests, and the simulated Studio they run in. |
| `.claude/skills/` | The guides for agents. |
| `openpencil-headless/` | An optional MCP server for drawing icons. |
| `docs/` | [The protocol](docs/protocol.md), [updates](docs/plugin-updates.md) and [a building benchmark](docs/benchmark-cathedral.md). |

`mise run check` builds and tests what a change affects. The rest is in [docs/development.md](docs/development.md).

To add a tool, put a `ModuleScript` that returns `Definition` and `Run` in `src/plugin/Tools/`. The plugin finds it by itself, and [the protocol](docs/protocol.md#2-tool-definitions) has an example.

## Credits

Tart began as a copy of [Gizmo](https://github.com/V4IN-GLORY/Gizmo) by V4IN-GLORY, and much of the code is still theirs. It is under the same [MIT license](LICENSE).

The logo is cut out of a [public-domain photo](https://commons.wikimedia.org/wiki/File:Pop-Tarts_Frosted_Strawberry.jpg) by Scott Ehardt. [LibMP](https://github.com/Roblox/libmp) and its examples are bundled under their own licenses, listed at the top of `LibMP.luau`.

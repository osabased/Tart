---
name: tart-ui
description: Build Roblox UI components as UI Labs stories with Tart. Instances for structure, Vide only for state and motion, one *.story per component, checked with mount_story. Use for any menu, HUD, panel, component, story or storybook.
---

# UI components and stories

> **Visual work runs inside [tart-visual-loop](../tart-visual-loop/SKILL.md).** If this piece has no `refs/spec.md` yet, read that guide first, pick the tier and do its grill and reference steps.

**If the game already has a UI framework, theme or folder layout, keep it** and take only the loop and the rules on looks from here. What follows is the layout for a game that has none. Tart ships none of these files: write the ones you need, and get Vide and UI Labs' utility package (`UILabs` below) from the project's package manager. Ask before adding them to a game that has neither.

A component is a folder. `init.luau` returns `function(props) -> Instance`, and `<Name>.story.luau` beside it is the contract both UI Labs (the human) and `mount_story` (you) run. Judge layout by looking as well as by AbsolutePosition numbers.

```
src/client/UI/
  UI.storybook.luau          { name = "Tart UI", storyRoots = { script.Parent } }
  Assets.luau                rbxassetids, the only place ids live (see tart-icons)
  Make.luau                  Label / Box / Image builders; pixels on the design stage, tags for rules
  Stage.luau                 Stage.new(parent, size?) fits a fixed-pixel stage; Stage.Dummy() mannequin
  HexStat/init.luau          component
  HexStat/HexStat.story.luau story
src/design/init.luau         Design.Build() -> StyleSheet; tokens + themes
src/client/<Name>.client.luau  controller: Stage + Design.Link, mounts the screen
```

## The loop

1. `mount_story story=<component path> controls={...} audit=true` returns the picture and the `audit_ui` report in one call. Add `keep=true` to leave the mount in `StarterGui.TartStory` for `inspect_style`, `run_luau` or a second audit.
2. Fix every FAIL before anything else. `mount_story` audits with the default limits. For the limits in `refs/spec.md`, mount with `keep=true` and call `audit_ui limits={...}`.
3. Edit, let Rojo sync (`tart.sync()` connects the project if nothing does), mount again. Every module the story reaches is loaded fresh from source, so the edit is what runs.
4. Check rows by numbers ([Alignment](../tart-styling/SKILL.md#alignment)).
5. Check the whole screen on every device in one picture. In a playtest, open the screen from client code (`input.Click("Shop")` presses the button that says so, `Screen()` lists what is on screen), then `capture_view devices=["desktop","phone","tablet"]`: what the player sees on each, HUD and touch controls included. It takes up to 6, also `phone portrait`, `console` or a Studio device id, and puts the device back.
6. Before done, look at it in a fresh playtest: some rules reach the edit view but not the client ([Edit view vs playtest](../tart-styling/SKILL.md#edit-view-vs-playtest)).

**What `devices` can't do:** show a mounted story (use `mount_story size=[w,h]`), show more than one view per call, show motion, or measure how fast a real phone runs it. In edit it takes one `cameras` entry with `context="plugin"` and leaves the UI out. One upright device fails the whole call while `StarterGui.ScreenOrientation` is a landscape one. To play a whole test on a device, use `playtest action="start" device="phone"`.

The human sees the same stories in the UI Labs plugin (asset 14293316215). Use only what both mounts provide.

## Writing a component

Structure is `Instance.new` through `Make`. A component takes props and returns its root unparented. Sizes are pixels on the 1920×1080 stage. The controller's `UIScale` fits it in 1/20 steps: off that grid, 1px lines land on half-pixels.

```lua
local function HexStat(props: Props): ImageLabel
	local hex = Make.Image(nil, Assets.hex, props.x - W / 2, props.y - H / 2, W, H)
	Make.Label(hex, props.name, 0, 22, W, 30, 20, { "Cyan" }, CENTER)
	local value = Make.Label(hex, "", W / 2 + 6, 62, 40, 40, 30, { "Cyan", "Mono" })
	local shown = Vide.spring(props.value, 0.4)
	Vide.effect(function()
		value.Text = tostring(math.round(shown()))
	end)
	return hex
end
```

- **Vide is for state and motion only.** A runtime-changing prop is a `source`, read in an `effect` or through a `spring`. Never `Vide.create` as the builder.
- Effects need a Vide root. `mount_story`, the UI Labs Vide runner and the controller's `Vide.root` provide one. An effect outside a root errors.
- **Colours and fonts come from rules.** Tag the instance (`{ "Cyan", "Mono" }`). Setting `TextColor3` directly beats every rule forever. Only geometry and text go on the instance.
- Icons are `Assets.<name>` (4096px white) tinted by an `ImageLabel.<Tag>` rule. New art goes through tart-icons, never `EditableImage`.
- Strokes that react to runtime data (dividers, progress arcs, connectors) are `Path2D`. Read [path2d.md](references/path2d.md) before writing one.

## Not the generic look

The template look is a pale stroke round every rounded box, one radius, heavy font everywhere and flat fills. `audit_ui` fails it. The spec's depth model wins. When it's silent:

- **Plates first.** Panels, buttons, tabs and tiles are 9-slice plates from tart-icons, with bevel, lip, inner shade and texture baked in. Draw them in greys on white so `ImageColor3` tints them. `UICorner`/`UIStroke` frames are for dividers, bars, chips and tags, or a whole flat-style screen with square or slanted corners.
- **Outlines darker than the fill**, 2–4px. A bright rim marks the one selected item.
- **Depth is a bottom lip plus a lighter top**, or a hard offset shadow with no blur.
- **Heavy weight only for titles, numbers and buttons**, with a dark text outline. Body text is regular or medium, smaller, left-aligned.
- **2–3 radius sizes** by element type, or none. Never one value everywhere.
- **Values step**: background, then a panel a step off, then tiles a step off that.
- **One CTA colour.** **Selection is a fill swap plus a marker**, not a glow stroke.
- **Non-rectangles** where the look allows (ribbons, parallelograms, per-tab shapes), as plates or `Path2D`.

```lua
-- wrong
{ "Frame::UICorner", { CornerRadius = UDim.new(0, 12) } },
{ "Frame::UIStroke", { Color = Color3.fromRGB(255, 255, 255), Thickness = 2, Transparency = 0.5 } },
-- right
{ "ImageLabel.Panel", { Image = Assets.panelPlate, ScaleType = Enum.ScaleType.Slice, SliceCenter = Rect.new(545, 635, 3340, 3055), SliceScale = 0.05 } }, -- numbers: tart-icons "Plates"
{ "Frame.Tag::UIStroke", { Color = "$TagEdge", Thickness = 2 } }, -- tag fill darkened ~35%
{ "TextLabel.Title::UIStroke", { Color = "$TextOutline", Thickness = 3 } }, -- outlines glyphs on a TextLabel
```

## Writing a story

**Vide story.** Controls arrive as sources and the story runs once. Read static controls inside a `Vide.effect`, build inside a nested `Vide.root`, and `Vide.cleanup` both. Controls passed through as sources animate on their own.

```lua
story = function(props)
	local c = props.controls
	Vide.effect(function()
		local name, icon = c.name(), c.icon() -- read before the root, reads inside it aren't tracked
		local destroy, hex = Vide.root(function()
			return HexStat({ name = name, icon = icon, value = c.value, x = 200, y = 120 })
		end)
		hex.Parent = props.target
		Vide.cleanup(destroy)
		Vide.cleanup(function() hex:Destroy() end)
	end)
end,
```

**Generic story.** `render(props)` gets plain values and never re-renders by itself. Rebuild from `props.subscribe` and return a cleanup that unsubscribes and destroys.

**React and Roact stories** (`{ react, reactRoblox, story, controls }`, `{ roact, story, controls }`) work in both mounts too, for a game that already uses one. `story(props)` gets plain values in `props.controls` and returns an element; `story` itself can't be an element. Fusion stories only work in UI Labs.

Story rules:
- `require(script.Parent)` for the component, and `Design.Link(props.target)` first. Without the link, UI Labs shows grey default labels, which `mount_story` hides by linking `Design` itself.
- Use `props.target` only: no `StarterGui`, `Players` or `tart.*`.
- Page stories go on `Stage.new(props.target, Vector2.new(1920, 990))`.
- Never yield. UI Labs abandons yielding stories (`CreateHumanoidModelFromDescription` yields, `Stage.Dummy()` doesn't).
- Every prop worth flipping is a control: `UILabs.Number(def, min, max, step)`, `String`, `Boolean`, `Choose(list, i)`, `EnumList`, `Datatype.Color3`. `mount_story` overrides take raw values; Color3 takes `"r,g,b"`, and a `ControlGroup` a table of its own controls.
- `mount_story` mounts with fixed values, so it can't catch a control that never updates. Only UI Labs shows that bug.

## Without Studio

If [r-interface](https://github.com/Anime-Vanguards/r-interface) is installed (`r-interface --version`), it draws a story from the project's files with real fonts and 9-slice images, and writes every element's position to `scene.json`. From the project folder:

`r-interface render --story src/HexStat.story.luau --viewport 844x390 --dir <absolute folder>` (`--out` instead of `--dir` when it was built from source)

For UI that exists only in Studio, `export_rbxm` it and pass `--model <file>` instead of `--story`. Its rules show only when the StyleSheets are in the same file, so name both in `paths`.

## Design module

`ReplicatedStorage.Design.Build()` creates the Style Editor layout under itself: `StyleSheet`, `TokenSheet`, and `Themes/<Group>/<Name>`. Rojo can't author StyleRule properties, so it's built on first require. `Design.SetTheme("Ice")` restyles everything.

Rules use tags (`TextLabel.Cyan`), pseudo-instances (`::UIStroke`, `::UICorner`) and tokens (`"$Cyan"`). Give `::UIStroke` only to the boxes the spec outlines, not a base class. Grammar: [roblox-styling.md](../tart-styling/references/roblox-styling.md).

## Shipping

The controller makes the ScreenGui, a full-viewport backdrop, the 1920×1080 stage with `UIScale`, a `StyleLink` to `Design.Build()`, and mounts the top component inside `Vide.root`. Keep runtime state as sources in a ModuleScript: `run_luau context=client` gets the live one from `require` and can change it.

## Things that bite

- `UIListLayout` sorts by Name unless `SortOrder = LayoutOrder`.
- Anything that must look identical at every size is built at fixed pixels under one `UIScale`.
- `UIGradient` multiplies `BackgroundColor3`: set the base white.
- A default `UIAspectRatioConstraint` shrinks to fit. Set `AspectType`/`DominantAxis` on purpose.
- `mount_story` runs in edit: requiring modules is fine, reading `Players.LocalPlayer` isn't.
- Works in `mount_story` but not in UI Labs, or Design sheets breaking under Team Create: read [ui-labs-internals.md](references/ui-labs-internals.md).

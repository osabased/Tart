---
name: tart-styling
description: Roblox UI stylesheets with Tart. StyleSheet, StyleRule, selectors, tokens, themes, the tart.Style helper, inspect_style for rules that do nothing, and screenshot_ui. Use when building or debugging UI styling.
---

# Stylesheets

Before writing a selector, a query or a property you haven't styled before, read [roblox-styling.md](references/roblox-styling.md): the full grammar, which properties each class can style, the CSS map and the Style Editor layout. In the [tart-ui](../tart-ui/SKILL.md#design-module) layout the theme is one module, `ReplicatedStorage.Design`, which stories and controllers link and never rebuild. In a game with its own sheets, use those.

`tart.Style` in `run_luau` has `Check`, `Apply` and `Selector` for writing rules, and `Read` for seeing what they did.

## Writing rules

```lua
local sheet = Instance.new("StyleSheet")
sheet:SetAttribute("Accent", Color3.fromRGB(90, 140, 255)) -- a token
local rule = Instance.new("StyleRule")
rule.Selector = "TextButton"
tart.Style.Apply(rule, "TextButton", { BackgroundColor3 = "$Accent", TextSize = 18 })
rule.Parent = sheet
sheet.Parent = game.ReplicatedStorage -- outside the DataModel it styles nothing
local link = Instance.new("StyleLink")
link.StyleSheet = sheet
link.Parent = screenGui
```

- Only `>` (child) and `>>` (descendant) reach into another instance; a space doesn't. So a nested rule `TextButton` inside `.Card` is a TextButton tagged Card, and `>> TextButton` is one inside a Card.
- Other states (selected tab, active panel) are tags you add and remove.
- Tokens are StyleSheet attributes. Keep tokens in one sheet and rules in another, joined by `StyleDerive`. Swapping attributes reskins everything.
- `SetPropertyTransition(property, tweenInfo)` is the CSS transition.
- `::UICorner`, `::UIStroke`, `::UIGradient`, `::UIPadding` and `::UIShadow` spawn phantom children from a rule. `GetStyled` finds a named one only by all of it: `"::UIStroke #Outer"`.
- **Precedence:** a direct value beats every rule. Among a sheet's rules the higher `Priority` wins, then the one parented last. A more specific selector counts for nothing, so give state rules explicit priorities (hover 1, active 2). A nested rule beats the one it is in, and its priority counts only among the rules beside it. A sheet's own rules beat those of a sheet it derives from, whatever their priority; of two derived sheets the higher `StyleDerive.Priority` wins, then the later derive.

## Silent failures

- **Styles arrive with the next drawn frame**, and a window in the background draws only every fourth `task.wait()`. After setting a link, rule or tag, call `tart.Drawn()` before you read `GetStyled`. The UI tools wait by themselves.
- **`SetProperties` silently ignores properties the class lacks.** `tart.Style.Apply` returns the refused names and `Check` does the same without applying. Abstract classes like `GuiObject` can't be checked.
- **`SelectorError` is never surfaced**, and is set only with the next frame, for a sheet in the DataModel. Read any earlier, it is still about the old selector. `tart.Style.Selector(rule, selector)` sets one, waits for the frame and returns the error, or nil when it parsed. `inspect_style` on an instance the sheet is linked to lists every one.
- **Plain property reads never see styled values.** Use `GetStyled("Prop")` or `tart.Style.Read(instance, {...})`. Only computed properties (`AbsoluteSize`, `TextBounds`) reflect styling.
- **A direct value equal to the class default counts as unset**, so class rules take it. Needing a default against a class rule means its own rule (`TextLabel.Center`).
- **A rule value equal to the class default can arrive empty in a playtest**, while the edit view shows it. Prefer non-default values. Otherwise re-set it with `rule:SetProperty` from a LocalScript at startup.
- **Whole sheets copied from edit into play are lossy** (plates lost `SliceCenter`/`ScaleType`). The client always builds its own (`Design.Build()` checks `RunService:IsRunning()`).
- **Team Create reverts StyleSheet deletes and renames**, plus every sheet made within ~1s. Only add sheets in edit mode and repoint links ([why](../tart-ui/references/ui-labs-internals.md)).
- **`.Name` is a tag, `#Name` is the name.** First move when a rule does nothing: `GetTags()`.
- **A transition can bake its value into the instance.** Replacing a rule with `SetPropertyTransition` on a live sheet can leave the tweened value set directly, and then no rule can change it. Reset the property to its class default. This is behind "I fixed it and it broke again".

## Debugging a rule that does nothing

`inspect_style root=<path> properties=[...]` does the whole checklist in one call. Name a single property to also see the rules that don't fit. Use `context=client` when edit and play disagree.

It matches class, tags and name only. A rule it lists may still miss because of an ancestor (`>`, `>>`), a state or a query. If a listed rule has no effect, give the same selector `Rotation = 5`: if that applies, it's a precedence fight; if not, it's the selector.

## Live edits vs regenerating

Live patching causes the bake-in trap and half-applied states. Beyond a one-property check, change the generator and rerun it so the tree is exactly what the source says. Probe live, fix in the file.

## Looking at it

`screenshot_ui` and `mount_story` draw the tree themselves, so they work in edit and need no playtest. In their pictures:
- Box positions, sizes, fills and rotation are exact. These aren't: a stroke is always centred on the edge, a gradient shows only on a box's background and without its `Offset`, all four corners get one radius, and a rotated box clips as if upright.
- Text is a bitmap font. Check overflow with `TextFits`, and judge fonts and baselines in `capture_view`.
- **9-slice is not drawn.** A plate you uploaded is stretched over its box, so its corners look wrong here and right in the game.
- Images this machine didn't publish with `upload_image`, and `EditableImage`s over 128px a side, are tinted placeholders. ViewportFrames are labelled boxes.
- Uncovered viewport is a grey checker, and the text names the empty edges. Put a full-size backdrop behind a fixed stage.
- `UIShadow`, text outlines, `Path2D` and a `CanvasGroup`'s own colour and transparency are left out.

For the real pixels, use `capture_view` in a playtest: it shows what the player sees. The picture is at most 1120 px wide by default, so pass `maxSide=1920` to judge fonts, baselines and thin lines. `devices` shows the view on several devices ([how, and its limits](../tart-ui/SKILL.md#the-loop)).

## Fonts

- Never Arimo Legacy (`LegacyArimo`, `Enum.Font.Legacy`/`LegacyArial`). Plain Arimo is fine.
- Avoid the clichés: Zekton, PressStart2P, Michroma, Orbitron-style wide futurism, and default SourceSans/Gotham/BuilderSans for anything themed.
- A wrong family name falls back silently. The bundled ones are the files in `content/fonts/families` of Studio's own folder, each listing its weights: `rbxasset://fonts/families/<file>`. Creator Store fonts load by id (`Font.fromId`).
- BuilderMono and BuilderExtended have no Enum: `Font.new(path, weight)` only. `Enum.Font.Gotham` is Montserrat.
- Good pairings: Jura SemiBold + BuilderMono, TitilliumWeb + Inconsolata, BuilderExtended for wide headers.
- Condensed to wide swaps grow text ~30%. Run a `TextFits` sweep after.

## Alignment

Check it with numbers: print `AbsolutePosition.Y + AbsoluteSize.Y / 2` for every label, icon and bar in a row, and make the centres equal.
- Pick each bar's centreline once and derive every child's Y from it.
- Mixed TextSizes centred on one Y don't share a baseline. Nudge the smaller ~2px down or bottom-align both.
- Centre a text stack as a group next to a big icon, not piece by piece.
- Underlines in the same bar sit on one line.
- Equal centres aren't equal baselines across fonts (BuilderMono caps sit high, Jura's low). After the numeric pass, nudge 2–3px and confirm in Studio.
- Re-check after any font swap. Glyph width moves ink, not frames.
- A fixed stage under `UIScale` lands on fractional pixels when anchor-centred. Use 1/20 scale steps, offsets in multiples of 20 and `UDim2.fromOffset(floor(...))`.

## Edit view vs playtest

1. **A stale client.** PlayerGui is copied at spawn, so restart the playtest before debugging a mismatch.
2. **A controller older than its generator.** Diff the live script Source against the generator before assuming a workaround failed.
3. **A default-valued rule** ([Silent failures](#silent-failures)). It only shows in play, so a rule isn't verified until seen in a fresh playtest.

---
name: tart-polish
description: Quality gates, juice (player feedback effects) and the critic panel for Roblox UI, HUDs, VFX and game feel. Use with tart-visual-loop for UI review, or alone when tuning player feedback.
---

# Polish: quality bar, juice and the critic panel

Build with [tart-ui](../tart-ui/SKILL.md) or [tart-icons](../tart-icons/SKILL.md) and review with [tart-visual-loop](../tart-visual-loop/SKILL.md). This guide supplies each pass's gates, feedback tuning and the critic panel.

## Running passes on your own

The user picks refs and direction, sees check-ins and signs off. Between check-ins you can run alone if every pass clears these gates. Only a pass that clears all of them is done. `kept` in the score log says less: that the pass wasn't reverted. A failed gate tops the next fix list, above any critique.

| gate | how | fails when |
|---|---|---|
| code | the project's own checks, if it has any | anything red |
| layout | UI: `audit_ui` with the spec's limits ([how](../tart-ui/SKILL.md#the-loop)) | any FAIL |
| size sweep | UI: `capture_view devices=[...]` in a playtest. A component: smallest and largest size the mount code allows, plus a typical one | anything shifts, overlaps, blurs or changes proportion |
| value | grayscale copy | the main thing stops standing out |
| low end | phone copy; for VFX also the lowest graphics level, which you may have to ask the user to set | text under ~11px real, mushy detail, effects vanish |
| motion | filmstrip of every animated state | an effect hides info or reads as noise |
| every state | normal, urgent, empty, longest text, error, selected | a state nobody rendered |
| critic panel | below | lowest panel score under 8, or the bar the spec sets |

- **Big effects get shown before they're kept.** Motion covering much of the screen or firing often goes to the user as a clip or filmstrip, even if critics like it.
- **Don't invent style.** A colour, font or effect type the spec or design document doesn't cover goes in Open questions for the next check-in.

## The quality bar

Check every pass against its kind's list, UI and HUD or VFX, in [quality-bars.md](references/quality-bars.md). A line that doesn't hold goes on the fix list.

## Juice

Every player action and state change answers back on more than one sense. Take starting numbers from [juice-catalog.md](references/juice-catalog.md) when you tune one. The rules matter more:

1. **Strength matches importance.** Small (hover, tick, pickup) gets one channel. Medium (hit, open, state change) gets a few. Big (death, round end, scare) gets the full stack.
2. **Frequent means quiet.** Anything firing every second or more gets the smallest version.
3. **One main channel per event, one or two support.** Scale pop plus sound is a full button press.
4. **Never hide the info.** Text stays readable on every frame. Effects go on copies or layers behind.
5. **Every visual event has a sound**, pitch varied ±5–8%.
6. **VR never moves the camera.** Use haptics, vignette, world-space effects and audio.
7. **Horror runs on subtraction**: silence before the scare, a dying light, a delay slightly too long.
8. **Cheap.** One loop steps every tween and spring. Particles `Emit(n)` from pooled emitters. No `Instance.new` per frequent event.

## Critic panel

Before the first panel, read [critic-panel.md](references/critic-panel.md) for the prompts, how to send them and how to merge the scores. Each critic is a subagent.

| critic | model | sees | gives |
|---|---|---|---|
| static A | a strong vision model | stills, grayscale, phone copy, picked refs | scores + topFix, from [critique-prompt.md](../tart-visual-loop/references/critique-prompt.md) |
| static B | a vision model from another family, if you have one | the same files | the same |
| motion | either | filmstrips of every animated state | per-frame readability, timing, noise, scores + topFix |
| restraint | either | stills + filmstrips | what to remove or tone down, ranked |

- **Different families on purpose**, since one model's critics share blind spots. Where they overlap is the signal.
- **Blind every time**: no intent, code or earlier scores, same prompt.
- **Restraint runs from the first pass with effects.** It's the only critic that rewards removal, and users agree with it most.
- **Critics only read image files.** Studio and Tart stay with you.

## Capturing

`pass-sheet.py` is in this guide's `scripts/` folder and needs Python with Pillow (`uv run --with pillow python <script>` works too).

- **Stills:** render like the main ref (tart-visual-loop says with which tool), then `pass-sheet.py compare <out> <renders...> --ref <main ref>`. It writes `<out>-gray.png`, `<out>-phone.png` (each render shrunk and blown back up) and `<out>-vs-ref.png`.
- **Size sweep:** a whole screen is one `capture_view devices=[...]` picture already. For a component, `mount_story` at each `size`, and copy the picture under its own name before the next mount, which writes to the same file. Then `pass-sheet.py strip <out>.png <files...> --vertical`.
- **Motion:** make the effect deterministic (pass the clock in, or expose `Render(view, t)`), draw 6–10 frames, and `pass-sheet.py strip` them with `--labels 0,0.07,0.14`. Live, call `tart.Film(seconds, count)` where the effect starts: one timed sheet, ready for the critics ([how, and how fast it can go](../tart-debugging/SKILL.md#what-the-player-sees)).
- Save under `refs/passes/` with the pass number.

## Lessons

- **Users cut effects more than they add them.** A chromatic rim scored well as a still, and in motion the user only kept the text glitch. Show motion early.
- **Show choices as pictures.** A font sheet (same text in 5–6 fonts) settled the font in one turn.
- **A public decal id isn't an image id.** In Studio, read `game:GetObjects("rbxassetid://<id>")[1].Texture`; `LoadAsset` may refuse assets of others. Upload your own copy before launch.

## Keep this current

When a loop finds what made the difference, write it down before handing back. In a game, that's its design document or agent notes. In the Tart repo, it's a number into `juice-catalog.md`, a check into `quality-bars.md`, a wording into `critic-panel.md` or a gotcha into Lessons, general to the whole kind of situation.

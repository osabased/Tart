---
name: tart-icons
description: Make original image assets for Roblox UI with Tart. Icons and plates drawn as SVG, rasterized headless by OpenPencil at 4096px, uploaded with upload_image, ids kept in Assets.luau. Use for any icon, texture, plate, 9-slice, mockup or rbxassetid.
---

# Icons and image assets

> **Visual work runs inside [tart-visual-loop](../tart-visual-loop/SKILL.md).** If this piece has no `refs/spec.md` yet, read that guide first, pick the tier and do its grill and reference steps.

Art is vector: SVG files or JSX. OpenPencil's core rasterizes it headless in Node, and the PNG goes up as a Roblox Image asset. Nothing is drawn by hand in Luau.

- **`icons.mjs`** makes a whole set from one JSON spec. It runs from any project.
- **`open-pencil` MCP tools** are for one-offs, text and mockups. Only a session in the Tart folder has them, through its `.mcp.json`. Elsewhere use `icons.mjs`, or offer to add the server (`node <tart>/openpencil-headless/index.mjs`) to the project's MCP config.

`<tart>` is the Tart folder, three levels above this guide's own.

## Draw it yourself

Every icon is original art. Write a small generator script in the project that emits one SVG per icon, so a change of radius or angle is one edit. Never use `<Icon>` in JSX, `search_icons`, `insert_icon` or any stock set, even though the MCP tools offer them.

What the SVG importer needs:

- **Strokes, opacity and gradients** come through as the SVG has them, line caps and groups included. Dashes come out solid, so draw each dash as its own shape.
- **Holes** need `fill-rule="evenodd"` or a reverse-wound subpath.

## 4096, and let Roblox downsample

Every upload is **4096 on its long side**. Roblox mipmaps it, so it's crisp from 24px on a phone to 128px on 4K. Display-size rasters look like mush. `upload_image` refuses smaller unless `allowSmall = true`.

Cost: 4096² RGBA is ~64 MB of GPU memory before compression. If a HUD has dozens, atlas the small repeated ones.

## Making a set

```json
{ "set": "cp", "icons": { "hex": "./hex.svg", "slot": "./slot.svg" } }
```

Run `node <tart>/server/scripts/icons.mjs <spec.json>`. It writes `~/.tart/images/<set>-<icon>.png` at 4096px, `<set>-sheet.png` (all of them on a dark ground) and `~/.tart/design/<set>.fig`. Look at the sheet before uploading anything.

- An SVG keeps its viewBox aspect (256×160 exports 4096×2560), with 3% left clear on every side.
- Draw **white on transparent** and tint at runtime with an `ImageColor3` rule per tag (`ImageLabel.Cyan { ImageColor3 = "$Cyan" }`).
- To change a set, edit the generator and rerun. The `.fig` is for opening in the OpenPencil app, and a rerun overwrites it.
- Upload with `upload_image file=cp-hex` (name is `<set>-<icon>`) and put the id in `Assets.luau`, the only file that knows ids.
- Upload only icons with no id yet, since every upload makes a new asset.
- When the picture changes, re-upload and update `Assets.luau`. `~/.tart/images/assets.json` maps ids to PNGs so `screenshot_ui` draws real pixels.
- For a game kept in files, `node <tart>/server/dist/index.js assets`, run in its folder, can do this for the whole set instead. Name the owner in `tart.assets.json` (`{"creator": {"userId": 123}}` or `groupId`) and put the PNGs in `assets/`: it uploads what changed and writes the ids to a Luau module that takes the place of `Assets.luau`. `screenshot_ui` shows those pictures as placeholders.

## Plates: where UI depth comes from

Panels, buttons, tabs and tiles are plates, not `UICorner` + `UIStroke` frames. Stack filled shapes in greys so one white-based asset tints to any colour and keeps its shading.

```svg
<svg viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg">
  <rect x="8" y="8" width="240" height="240" rx="20" fill="#3A3A3A"/>   <!-- outline, darker than every fill -->
  <rect x="14" y="14" width="228" height="228" rx="15" fill="#8C8C8C"/> <!-- lip under the body -->
  <rect x="14" y="14" width="228" height="196" rx="15" fill="#D9D9D9"/> <!-- body -->
  <rect x="14" y="14" width="228" height="92" rx="15" fill="#F2F2F2"/>  <!-- lighter top half -->
  <rect x="214" y="22" width="12" height="12" rx="6" fill="#FFFFFF"/>   <!-- specular dot -->
</svg>
```

- The spec's depth model picks the layers. Skip what the refs don't have. A sleek look may have no plate at all.
- Outline and lip are part of the art. A `UIStroke` on top doubles the edge.
- **9-slice:** `SliceCenter` sits inside the corners, the lip and the dot, in pixels of the 4096 export. With the clear edge, a unit `u` of a 256 viewBox lands at `123 + 15.04 × u`, so the plate above takes `Rect.new(545, 635, 3340, 3055)`. `SliceScale` = on-screen corner ÷ source corner (545px shown at 27px is `0.05`). Without it the corners draw enormous.
- `screenshot_ui` and `mount_story` stretch a plate instead of slicing it. Judge it with `capture_view` in a playtest.
- Texture goes in as low-contrast bands inside the body, never across slice edges.

## One-offs with the MCP tools

```
new_document path=cp-badge.fig
render jsx='<Frame name="badge" w={256} h={64} p={12} rounded={8} bg="#FFFFFF"><Text size={20} weight="bold" color="#000000">CYBERWARE</Text></Frame>'
export_image ids=["<id>"] path=../images/cp-badge.png scale=16   -> 4096x1024
save_file
upload_image file=cp-badge
```

- `export_image` without `path` returns it inline (max 1280px). Look before committing to 4K.
- `scale` may upscale, and `maxEdge` (default 4096) caps it.
- Draw white for anything a rule tints. Use real colours for a plate that's one fixed picture.
- `import_svg` reads `<rect>` too and leaves no clear edge, so units map straight to pixels (× 16 for a 256 viewBox).
- A whole-panel mockup is a reference, not an asset. Render it at Roblox pixel size and compare it with the `mount_story` shot by eye and with the [alignment numbers](../tart-styling/SKILL.md#alignment).
- A stroke that moves or resizes at runtime is a [Path2D](../tart-ui/references/path2d.md), not an asset.

## Setup and quirks

- Once per clone: `npm --prefix <tart>/openpencil-headless install`.
- Uploading needs an Open Cloud key once. `tart.key()` asks the user for it on a page in their browser, so it never enters the chat, and saves it for every project. If they paste one in the chat, store it with `upload_image apiKey=...` and tell them to rotate it. `tart.publish` and the `assets` command use the same key.
- When an export comes out cropped, the wrong size or blank, or before changing `openpencil-headless/`, read [openpencil-notes.md](references/openpencil-notes.md).

## Canvas, pixel data only

`tart.Canvas` wraps `EditableImage` for genuine pixel data (heightmaps, noise, live charts). It's 1024 max, never saved with the place, and a plugin reload kills it. Nothing a player sees comes from it. `upload_image root=<ImageLabel> allowSmall=true` uploads one up to 512×512. A bigger one goes through `tart.Render` and `upload_image file=`, which keeps only what `Clear`, `Rect`, `Circle` and `Line` drew. So keep pixels you write yourself within 512×512.

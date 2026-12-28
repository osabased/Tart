// How much of a saved picture has the fixture's two marker colours, so a HUD or an aimed camera can be checked without eyes.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { columnsFor, GAP, LABEL_HEIGHT } from "../../dist/capture-sheet.js";
import { powershell, quoted } from "../../dist/studio/processes.js";

const tilesOf = (path, count) => `
Add-Type -AssemblyName System.Drawing
$bitmap = New-Object System.Drawing.Bitmap ${quoted(path)}
$count = ${count}
$columns = ${columnsFor(count)}
$width = ($bitmap.Width + ${GAP}) / $columns
$height = $bitmap.Height / [Math]::Ceiling($count / $columns)
for ($index = 0; $index -lt $count; $index++) {
	$x = ($index % $columns + 0.25) * $width
	$y = ([Math]::Floor($index / $columns) + 0.25) * $height + ${LABEL_HEIGHT}
	$c = $bitmap.GetPixel([int]$x, [int]$y)
	[Console]::Write("$($c.R),$($c.G),$($c.B) ")
}
`;

const markersOf = (path) => `
Add-Type -AssemblyName System.Drawing
$bitmap = New-Object System.Drawing.Bitmap ${quoted(path)}
$small = New-Object System.Drawing.Bitmap 320, ([int][Math]::Max(1, 320 * $bitmap.Height / $bitmap.Width))
$graphics = [System.Drawing.Graphics]::FromImage($small)
$graphics.DrawImage($bitmap, 0, 0, $small.Width, $small.Height)
$hud = 0; $red = 0
for ($y = 0; $y -lt $small.Height; $y++) {
	for ($x = 0; $x -lt $small.Width; $x++) {
		$c = $small.GetPixel($x, $y)
		if ($c.R -gt 170 -and $c.B -gt 170 -and $c.G -lt 90) { $hud++ }
		elseif ($c.R -gt 120 -and $c.G * 2 -lt $c.R -and $c.B * 2 -lt $c.R) { $red++ }
	}
}
$all = $small.Width * $small.Height
[Console]::Write([string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0} {1} {2} {3}', $bitmap.Width, $bitmap.Height, $hud / $all, $red / $all))
`;

/** Keeps the one picture of a reply, and gives its path. */
export function savePicture(out, name, { text, images }) {
	if (images.length !== 1) throw new Error(`${name}: ${images.length} pictures came back: ${text}`);
	const path = join(out, `${name}.jpg`);
	writeFileSync(path, images[0]);
	return path;
}

/** The colour a quarter in on each picture of a timed sheet, where one from a window of another shape has some too, or undefined where Windows PowerShell isn't available. */
export async function sampleTiles(path, count) {
	const said = await powershell(tilesOf(path, count)).catch(() => undefined);
	return said?.trim().split(" ").map((color) => color.split(",").map(Number));
}

/** Undefined where Windows PowerShell isn't available. */
export async function measurePicture(path) {
	const said = await powershell(markersOf(path)).catch(() => undefined);
	if (said === undefined) return undefined;
	const [width, height, hud, red] = said.trim().split(" ").map(Number);
	return Number.isFinite(red) ? { width, height, hud, red } : undefined;
}

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { folder, picturesOf, type Taken } from "./capture-files.js";
import { blankSheet, drawAll, gridOf, packOf, type Drawing } from "./capture-sheet.js";
import { config, log } from "./config.js";
import { pngSize, type Surface } from "./image.js";
import { encodeJpeg } from "./jpeg.js";
import type { Share } from "./sheet-worker.js";

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** 1568 px is 56 vision patches of 28 px: two columns stay readable for 42% fewer tokens than 2048. */
const USUAL_SIDE = 1568;
/** What a player sees, which is looked at again and again: half the tokens, and a HUD made for a phone still reads. */
const PLAYER_SIDE = 1120;
const SIDE_FOR_MANY = 2048;
const MANY = 4;
/** What a vision model can still read on one sheet: small frames of a film, and views of a scene. */
const MOST_FRAMES = 24;
const MOST_VIEWS = 6;
/** Drawing 24 pictures takes 540 ms on this thread, which other calls wait on, 210 on four others and 150 on eight. */
const THREADS = 6;
/** An agent was told where its sheet is, and may look again for as long as its work goes on. */
const SHEET_KEPT_MS = 30 * 24 * 3_600_000;

interface Picture {
	name?: string;
	/** When it was asked for, in Unix milliseconds. */
	asked: number;
	/** Seconds since the code that took it began. */
	at?: number;
	/** The test client it is of. */
	player?: number;
	png: Buffer;
}

interface Sheet {
	pictures: Picture[];
	notes: string[];
}

/** Who sends a picture: a DataModel, for a call. */
export interface Taker {
	/** The agent's own call that it is part of, however many tools down, which is also the name of its sheet. */
	call: string;
	player?: number;
	/** The Studio process it runs in. Undefined when nothing tells. */
	process: () => Promise<number | undefined>;
}

/** What was taken so far, by call. */
const sheets = new Map<string, Sheet>();

function sheetOf(call: string): Sheet {
	const known = sheets.get(call);
	if (known) return known;
	const sheet: Sheet = { pictures: [], notes: [] };
	sheets.set(call, sheet);
	// For a call that ended without anybody asking for its sheet.
	setTimeout(() => sheets.delete(call), config.maxCallMs).unref();
	return sheet;
}

/** Puts a picture on its call's sheet. Gives what went wrong, or nothing. */
export async function receivePicture(directive: Record<string, unknown>, { call, player, process }: Taker): Promise<string> {
	const { asked, written, name, at } = directive as unknown as Taken & { name?: string; at?: number };
	if (typeof asked !== "number" || typeof written !== "number") return "a picture needs when it was asked for and written";
	try {
		// Read before anything else: a playtest that starts, in any window, empties the folder.
		const found = picturesOf({ asked, written });
		const own = await process();
		if (own === undefined && found.size > 1) return "another Studio took a picture at the same moment, and this client has no connection of its own that tells whose is whose";
		const png = own === undefined ? [...found.values()][0] : found.get(own);
		if (!png) return `Studio left no file of it in ${folder}, which it empties whenever a playtest starts in any window. Take it again`;
		sheetOf(call).pictures.push({ name, asked, at, player, png });
		return "";
	} catch (err) {
		return `Studio's picture folder can't be read: ${(err as Error).message}`;
	}
}

export function receiveNotes({ notes }: Record<string, unknown>, { call }: Taker): string {
	if (Array.isArray(notes)) sheetOf(call).notes.push(...notes.map(String));
	return "";
}

function safeSegment(raw: unknown, fallback: string): string {
	const segment = typeof raw === "string" ? raw.trim() : "";
	return SAFE_ID.test(segment) ? segment : fallback;
}

/** Times are when the frame was drawn, never when it was meant to be. */
function labelsOf(pictures: readonly Picture[]): string[] {
	const isSeveral = new Set(pictures.map(({ player }) => player)).size > 1;
	return pictures.map(({ name, at, player }) =>
		[isSeveral && (player === undefined ? "edit" : `client ${player}`), name, at !== undefined && `${Math.max(at, 0).toFixed(2)}s`].filter(Boolean).join(" "),
	);
}

/** One picture is drawn here: starting a thread takes nearly as long. */
async function draw(sheet: Surface, drawings: Drawing[]): Promise<void> {
	if (drawings.length === 1) return drawAll(sheet, drawings);
	const { width, height, pixels } = sheet;
	const threads = Math.min(THREADS, drawings.length);
	await Promise.all(
		Array.from({ length: threads }, (_, thread) => {
			const share: Share = { width, height, memory: pixels.buffer as SharedArrayBuffer, drawings: drawings.filter((_, index) => index % threads === thread) };
			return new Promise((resolve, reject) => new Worker(new URL("./sheet-worker.js", import.meta.url), { workerData: share }).once("error", reject).once("exit", resolve));
		}),
	);
}

let isSwept = false;

/** Once per process. Only what Tart named itself goes, since a person may keep other files here. */
function sweepSheets(views: string): void {
	if (isSwept) return;
	isSwept = true;
	for (const name of readdirSync(views)) {
		if (!/^view-(?:[0-9a-f]{8}-)?\d+(?:-\d+)?[.]jpg$/.test(name)) continue;
		const path = join(views, name);
		try {
			if (Date.now() - statSync(path).mtimeMs > SHEET_KEPT_MS) rmSync(path);
		} catch {
			// in use, or another process got to it first
		}
	}
}

export interface ContactSheet {
	text: string;
	png?: Buffer;
	mimeType?: string;
	surface?: Surface;
}

/** All the pictures taken for a call, on as many sheets as it takes to read them. `views` is the layout of a call that was only for them. */
export async function stitchContactSheets(call: string, views?: Record<string, unknown>): Promise<ContactSheet[]> {
	const taken = sheets.get(call);
	sheets.delete(call);
	if (!taken) return [];
	const { pictures, notes } = taken;
	const said = notes.join("; ");
	if (pictures.length === 0) return [{ text: `[no pictures: ${said}]` }];

	pictures.sort((a, b) => a.asked - b.asked);
	const labels = labelsOf(pictures);
	const count = Math.ceil(pictures.length / (views ? MOST_VIEWS : MOST_FRAMES));
	const startOf = (index: number) => Math.ceil((index * pictures.length) / count);
	const name = `view-${safeSegment(call, String(Date.now()))}`;
	const made: ContactSheet[] = [];
	for (let index = 0; index < count; index += 1) {
		const [from, to] = [startOf(index), startOf(index + 1)];
		made.push(await stitch(pictures.slice(from, to), labels.slice(from, to), index === 0 ? name : `${name}-${index + 1}`, views));
	}
	if (said) made[0]!.text += ` [${said}]`;
	return made;
}

async function stitch(pictures: Picture[], labels: string[], name: string, directive: Record<string, unknown> = {}): Promise<ContactSheet> {
	const isPacked = directive.devices === true;
	const isPlayers = pictures.length === 1 && (directive.plain === true || pictures[0]!.at !== undefined);
	const usual = isPlayers ? PLAYER_SIDE : pictures.length > MANY && !isPacked ? SIDE_FOR_MANY : USUAL_SIDE;
	const maxSide = typeof directive.maxSide === "number" ? Math.max(384, Math.min(Math.floor(directive.maxSide), 8000)) : usual;
	try {
		const sizes = pictures.map(({ png }) => pngSize(png) ?? { width: 16, height: 9 });
		const isTimed = pictures.some(({ at }) => at !== undefined);
		// A timed one is what a player sees, whose HUD a label would cover.
		const layout = isPacked ? packOf(sizes, maxSide) : gridOf(sizes, maxSide, isTimed ? "above" : directive.plain === true ? "none" : "over");
		const surface = blankSheet(layout);
		await draw(surface, pictures.map(({ png }, index) => ({ png, place: layout.places[index]!, text: labels[index]! })));
		const jpeg = encodeJpeg(surface);
		const views = resolve(config.stateDir, "views");
		mkdirSync(views, { recursive: true });
		const path = join(views, `${name}.jpg`);
		writeFileSync(path, jpeg);
		log(`wrote ${path}`);
		sweepSheets(views);
		const size = `${surface.width}x${surface.height}, ${Math.round(jpeg.length / 1024)} KB`;
		return { text: `[wrote ${path} (${size})]`, png: jpeg, mimeType: "image/jpeg", surface };
	} catch (err) {
		return { text: `[the sheet couldn't be made: ${(err as Error).message}]` };
	}
}

import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openAsBlob, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { config } from "./config.js";
import { pictureSize } from "./image.js";
import { replaceFile } from "./own-files.js";
import { apiKey, awaitAsset, createAsset, FOR_A_SYNC, Refused, Unfinished, UnknownOutcome, type Operation, type Owner, type Upload } from "./upload.js";

/**
 * Uploads what a game keeps in its assets folder, and writes the Luau module that its code reads the ids from. A lock file
 * in the game says which bytes have which id, so nothing is uploaded twice.
 */

const CONFIG = "tart.assets.json";
const LOCK = "tart.assets.lock.json";
const MARK = "-- Written by Tart (assets); do not edit.";
const DEFAULTS = { input: "assets", output: "src/Assets/Shared/assets.luau" };

type AssetType = Upload["assetType"];

// The types, formats and limits: https://create.roblox.com/docs/cloud/guides/usage-assets#supported-asset-types-and-limits
const FORMATS: Record<string, [AssetType, string]> = {
	png: ["Image", "image/png"],
	jpg: ["Image", "image/jpeg"],
	jpeg: ["Image", "image/jpeg"],
	bmp: ["Image", "image/bmp"],
	tga: ["Image", "image/tga"],
	mp3: ["Audio", "audio/mpeg"],
	ogg: ["Audio", "audio/ogg"],
	wav: ["Audio", "audio/wav"],
	flac: ["Audio", "audio/flac"],
	mp4: ["Video", "video/mp4"],
	mov: ["Video", "video/mov"],
	fbx: ["Model", "model/fbx"],
	gltf: ["Model", "model/gltf+json"],
	glb: ["Model", "model/gltf-binary"],
	rbxm: ["Model", "model/x-rbxm"],
	rbxmx: ["Model", "model/x-rbxm"],
};
const MB = 1024 * 1024;
const MAX_MB = 20;
const MAX_VIDEO_MB = 3.75 * 1024;
const PICTURE_SIDE = 8000;
// Not documented. It is what Asphalt cuts names to: https://github.com/jackTabsCode/asphalt/blob/main/src/web_api.rs
const MAX_NAME = 50;

interface Settings {
	owner?: Owner;
	videoPrice?: number;
	input: string;
	output: string;
}

interface Locked {
	sha256: string;
	id: number;
}

interface AssetFile {
	/** From the input folder, with forward slashes. */
	key: string;
	path: string;
	sha256: string;
}

type Tree = Map<string, Tree | number>;

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const inOrder = <T>(map: Map<string, T>) => [...map].sort(([a], [b]) => (a < b ? -1 : 1));

function readJson(path: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8").replace(/^\ufeff/, ""));
	} catch (err) {
		throw new Error(`${path} can't be read: ${(err as Error).message}`);
	}
	if (!isObject(value)) throw new Error(`${path} should hold an object.`);
	return value;
}

const isInside = (folder: string, path: string) => {
	const from = relative(folder, path);
	return from !== "" && from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
};

/** Also refuses a path that a link inside the game takes out of it. */
function pathInside(folder: string, name: "input" | "output", asked: unknown): string {
	if (typeof asked !== "string") throw new Error(`"${name}" in ${CONFIG} should be a path in the game's folder.`);
	const path = resolve(folder, asked);
	let real = path;
	while (!existsSync(real)) real = dirname(real);
	const root = realpathSync(folder);
	if (!isInside(folder, path) || !isInside(root, resolve(realpathSync(real), relative(real, path)))) {
		throw new Error(`"${name}" in ${CONFIG} is ${asked}, which isn't inside the game's folder.`);
	}
	return path;
}

function readOwner(creator: unknown): Owner | undefined {
	if (creator === undefined || creator === null) return undefined;
	const { userId, groupId, ...others } = isObject(creator) ? creator : { creator };
	if (Object.keys(others).length === 0) {
		if (isId(userId) && groupId === undefined) return { userId: String(userId) };
		if (isId(groupId) && userId === undefined) return { groupId: String(groupId) };
	}
	throw new Error(`"creator" in ${CONFIG} should be { "userId": 123 }, { "groupId": 123 } or null.`);
}

function readSettings(folder: string): Settings {
	const path = join(folder, CONFIG);
	const { creator, input = DEFAULTS.input, output = DEFAULTS.output, videoPrice, ...others } = existsSync(path) ? readJson(path) : {};
	const unknown = Object.keys(others);
	if (unknown.length > 0) throw new Error(`${path} has ${unknown.map((name) => `"${name}"`).join(", ")}, which isn't a setting. There are creator, input, output and videoPrice.`);
	if (videoPrice !== undefined && !(Number.isSafeInteger(videoPrice) && (videoPrice as number) >= 0)) throw new Error(`"videoPrice" in ${path} should be a number of Robux.`);

	const settings = { owner: readOwner(creator), videoPrice: videoPrice as number | undefined, input: pathInside(folder, "input", input), output: pathInside(folder, "output", output) };
	if (!settings.output.endsWith(".luau")) throw new Error(`"output" in ${path} should be a .luau file.`);
	if (isInside(settings.input, settings.output)) throw new Error(`"output" in ${path} is inside the input folder. Put it somewhere else.`);
	return settings;
}

function readLock(path: string): Map<string, Locked> {
	if (!existsSync(path)) return new Map();
	const { version, assets } = readJson(path);
	if (version !== 1) throw new Error(`${path} is version ${String(version)}, and this Tart knows version 1. Update Tart.`);
	if (!isObject(assets)) throw new Error(`${path} has no "assets".`);
	const lock = new Map<string, Locked>();
	for (const [key, entry] of Object.entries(assets)) {
		const { sha256, id } = isObject(entry) ? entry : {};
		if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || !isId(id)) throw new Error(`"${key}" in ${path} should have a sha256 and an id.`);
		lock.set(key, { sha256, id });
	}
	return lock;
}

const lockText = (lock: Map<string, Locked>) => `${JSON.stringify({ version: 1, assets: Object.fromEntries(inOrder(lock)) }, null, "\t")}\n`;

function* filesIn(folder: string): Generator<string> {
	for (const entry of readdirSync(folder, { withFileTypes: true })) {
		const path = join(folder, entry.name);
		if (entry.name.startsWith(".")) continue;
		if (entry.isDirectory()) yield* filesIn(path);
		else if (entry.isFile()) yield path;
		else throw new Error(`${path} is a link or something else that isn't a file. Put the file itself there.`);
	}
}

const formatOf = (key: string) => (Object.hasOwn(FORMATS, extname(key).slice(1).toLowerCase()) ? FORMATS[extname(key).slice(1).toLowerCase()] : undefined);

/** Roblox doesn't say which of the two a .rbxm holds, and the upload has to: under an `animations` folder it is an Animation. */
function typeOf(key: string): AssetType | undefined {
	const isRbxm = /\.rbxmx?$/i.test(key);
	return isRbxm && /(^|\/)animations\//i.test(key) ? "Animation" : formatOf(key)?.[0];
}

async function hash(bytes: AsyncIterable<Uint8Array>): Promise<string> {
	const sum = createHash("sha256");
	for await (const chunk of bytes) sum.update(chunk);
	return sum.digest("hex");
}

async function readInput(input: string): Promise<AssetFile[]> {
	if (!existsSync(input)) return [];
	if (!statSync(input).isDirectory()) throw new Error(`${input} should be a folder.`);
	const keys = [...filesIn(input)].map((path) => relative(input, path).replaceAll(sep, "/")).sort();

	const unsupported = keys.filter((key) => !formatOf(key));
	if (unsupported.length > 0) throw new Error(`Roblox takes no such file:\n${unsupported.map((key) => `  ${key}`).join("\n")}\nIt takes ${Object.keys(FORMATS).join(", ")}. A name that starts with a dot is left out.`);
	refuseClashes(keys);

	const files: AssetFile[] = [];
	for (const key of keys) {
		const path = join(input, key);
		files.push({ key, path, sha256: await hash(createReadStream(path)) });
	}
	return files;
}

const moduleName = (key: string) => key.slice(0, -extname(key).length);

/** Two files, or a file and a folder, that would have one name in the module. */
function refuseClashes(keys: string[]): void {
	const taken = new Map<string, string>();
	for (const key of keys) for (let at = key.indexOf("/"); at >= 0; at = key.indexOf("/", at + 1)) taken.set(key.slice(0, at), `${key.slice(0, at)}/`);
	const clashes: string[] = [];
	for (const key of keys) {
		const other = taken.get(moduleName(key));
		if (other) clashes.push(`  ${other} and ${key}`);
		else taken.set(moduleName(key), key);
	}
	if (clashes.length > 0) throw new Error(`These would have the same name in the module, as it leaves the extension out. Rename one of each:\n${clashes.join("\n")}`);
}

const KEYWORDS = new Set("and break do else elseif end false for function if in local nil not or repeat return then true until while".split(" "));

function luauKey(name: string): string {
	if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !KEYWORDS.has(name)) return name;
	const escaped = name.replace(/["\\]/g, "\\$&").replace(/[\x00-\x1f\x7f]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
	return `["${escaped}"]`;
}

function luauTable(tree: Tree, indent = ""): string {
	if (tree.size === 0) return "{}";
	const rows = inOrder(tree).map(([name, value]) => `${indent}\t${luauKey(name)} = ${typeof value === "number" ? `"rbxassetid://${value}"` : luauTable(value, `${indent}\t`)},\n`);
	return `{\n${rows.join("")}${indent}}`;
}

function moduleText(lock: Map<string, Locked>): string {
	const root: Tree = new Map();
	for (const [key, { id }] of lock) {
		const names = moduleName(key).split("/");
		let folder = root;
		for (const name of names.slice(0, -1)) {
			if (!folder.has(name)) folder.set(name, new Map());
			folder = folder.get(name) as Tree;
		}
		folder.set(names.at(-1)!, id);
	}
	return `--!strict\n${MARK}\n\nreturn ${luauTable(root)}\n`;
}

// Git may have given it Windows' line endings.
const readModule = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").replaceAll("\r\n", "\n") : undefined);

/** Why Roblox wouldn't take the file, as far as its documentation says and its first bytes show. */
function overLimit({ path }: AssetFile, type: AssetType): string | undefined {
	const { size } = statSync(path);
	const most = type === "Video" ? MAX_VIDEO_MB : MAX_MB;
	if (size === 0) return "it is empty";
	if (size > most * MB) return `it is ${(size / MB).toFixed(1)} MB, and Roblox takes up to ${type === "Video" ? "3.75 GB" : `${MAX_MB} MB`}`;
	const picture = type === "Image" ? pictureSize(readFileSync(path), extname(path).toLowerCase()) : undefined;
	if (picture && Math.max(picture.width, picture.height) >= PICTURE_SIDE) return `it is ${picture.width}x${picture.height}, and Roblox takes less than ${PICTURE_SIDE}x${PICTURE_SIDE}`;
	return undefined;
}

/** What is known of an upload that isn't in the lock yet, so that a run after a stopped one doesn't send the file again. */
class Started {
	readonly path: string;

	constructor({ sha256 }: AssetFile, type: AssetType, owner: Owner) {
		this.path = join(config.stateDir, "uploads", `${sha256}-${type}-${Object.entries(owner).flat().join("-")}.json`);
	}

	/** False when a run before this one, or beside it, has already begun it. */
	begin(key: string): boolean {
		mkdirSync(dirname(this.path), { recursive: true });
		try {
			writeFileSync(this.path, JSON.stringify({ file: key }), { flag: "wx" });
			return true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw err;
		}
	}

	took(operation: Operation): void {
		replaceFile(this.path, JSON.stringify({ operation }));
	}

	operation(): Operation | undefined {
		try {
			return (JSON.parse(readFileSync(this.path, "utf8")) as { operation?: Operation }).operation;
		} catch {
			return undefined;
		}
	}

	forget(): void {
		rmSync(this.path, { force: true });
	}
}

interface Sync {
	key: string;
	owner: Owner;
	videoPrice?: number;
	sleep?: (ms: number) => Promise<unknown>;
}

async function upload(file: AssetFile, started: Started, { key, owner, videoPrice, sleep }: Sync): Promise<{ id: number; moderation?: string }> {
	const type = typeOf(file.key)!;
	const patience = { ...FOR_A_SYNC, ...(sleep && { sleep }) };
	let operation: Operation | undefined;
	try {
		if (started.begin(file.key)) {
			const content = await openAsBlob(file.path, { type: formatOf(file.key)![1] });
			if ((await hash(content.stream())) !== file.sha256) throw new Error("it changed during this run; run it again");
			const fileName = basename(file.path);
			const displayName = [...moduleName(fileName)].slice(0, MAX_NAME).join("");
			operation = await createAsset(key, { assetType: type, displayName, description: "Uploaded with Tart", owner, fileName, content, expectedPrice: type === "Video" ? videoPrice : undefined }, patience);
			started.took(operation);
		} else {
			operation = started.operation();
			if (!operation) throw new UnknownOutcome("an earlier run stopped while it sent this, or another one is sending it now");
		}
		return await awaitAsset(key, operation, patience);
	} catch (err) {
		const { message } = err as Error;
		if (err instanceof Unfinished) throw new Error(`${message}. Roblox has the file: run this again later to get its id.`);
		if (err instanceof UnknownOutcome) {
			throw new Error(
				`${message}. Roblox may have made the asset all the same, so Tart won't send the file again by itself. Look for it at https://create.roblox.com/dashboard/creations. If it is there, put this under "assets" in ${LOCK}, with its id: ${JSON.stringify(file.key)}: { "sha256": "${file.sha256}", "id": ID }. If it isn't, delete ${started.path}. Then run this again.`,
			);
		}
		if (!operation || err instanceof Refused) started.forget();
		throw err;
	}
}

export interface Options {
	check?: boolean;
	say?: (line: string) => void;
	/** For tests, which don't wait. */
	sleep?: (ms: number) => Promise<unknown>;
}

/** Brings Roblox, the lock and the module in line with the input folder. Returns what is still wrong, a line each. */
export async function syncAssets(asked: string, { check = false, say = () => {}, sleep }: Options = {}): Promise<string[]> {
	const folder = resolve(asked);
	if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`There is no folder ${folder}.`);
	const { owner, videoPrice, input, output } = readSettings(folder);
	const lockPath = join(folder, LOCK);
	const lock = readLock(lockPath);
	const files = await readInput(input);
	const shown = relative(folder, output).replaceAll(sep, "/");
	if (files.length === 0 && !existsSync(lockPath)) {
		say(`There are no files in ${input}.`);
		return [];
	}
	const missing = files.filter(({ key, sha256 }) => lock.get(key)?.sha256 !== sha256);

	if (check) {
		const names = new Set(files.map(({ key }) => key));
		const problems = [
			...missing.map(({ key }) => (lock.has(key) ? `${key} changed since it was uploaded` : `${key} isn't uploaded`)),
			...[...lock.keys()].filter((key) => !names.has(key)).map((key) => `${key} is in ${LOCK}, but the file is gone`),
			...(readModule(output) === moduleText(lock) ? [] : [`${shown} is out of date`]),
		];
		if (problems.length === 0) say(`All ${files.length} assets are up to date.`);
		return problems;
	}

	const current = readModule(output);
	if (current?.trim() && !current.includes(MARK)) throw new Error(`${output} isn't a file that Tart wrote. Move it, or choose another "output" in ${CONFIG}.`);

	// By type too, as the same .rbxm can be wanted as an Animation and as a Model.
	const sameAs = (key: string, sha256: string) => `${typeOf(key)} ${sha256}`;
	const ids = new Map([...lock].map(([key, { sha256, id }]) => [sameAs(key, sha256), id]));
	const toUpload = missing.filter(({ key, sha256 }) => !ids.has(sameAs(key, sha256)));
	const key = toUpload.length > 0 ? apiKey() : undefined;
	if (toUpload.length > 0) {
		if (!owner) throw new Error(`Nothing was uploaded: there is no owner for the assets. Put "creator": { "userId": 123 } or { "groupId": 123 } in ${join(folder, CONFIG)}, with your own id.`);
		if (!key) throw new Error(`Nothing was uploaded: there is no Open Cloud key. Make one at https://create.roblox.com/dashboard/credentials that can read and write assets, and put it in ROBLOX_API_KEY or ${join(config.stateDir, "roblox-api-key")}.`);
		const video = toUpload.find(({ key }) => typeOf(key) === "Video");
		// https://create.roblox.com/docs/ui/video-frames
		if (video && videoPrice === undefined) throw new Error(`Nothing was uploaded: ${video.key} is a video, and Roblox takes 2,000 Robux for each. If you want to pay that, put "videoPrice": 2000 in ${join(folder, CONFIG)}.`);
	}

	let saved = existsSync(lockPath) ? lockText(lock) : undefined;
	const next = new Map<string, Locked>();
	const save = () => {
		const text = lockText(next);
		if (text !== saved) replaceFile(lockPath, text);
		saved = text;
	};
	for (const { key, sha256 } of files) {
		const id = ids.get(sameAs(key, sha256));
		// A changed file keeps its old asset until the new one is there.
		const entry = lock.get(key)?.sha256 !== sha256 && id ? { sha256, id } : lock.get(key);
		if (entry) next.set(key, entry);
	}
	if (saved !== undefined || next.size > 0) save();

	const problems: string[] = [];
	const failed = new Map<string, string>();
	let stop: string | undefined;
	let uploads = 0;
	for (const file of toUpload) {
		const same = sameAs(file.key, file.sha256);
		const type = typeOf(file.key)!;
		const known = ids.get(same);
		const why = known ? undefined : (failed.get(same) ?? stop ?? overLimit(file, type));
		if (why) {
			failed.set(same, why);
			problems.push(`${file.key} wasn't uploaded: ${why}`);
			continue;
		}
		if (known) {
			next.set(file.key, { sha256: file.sha256, id: known });
			save();
			continue;
		}
		const started = new Started(file, type, owner!);
		try {
			const { id, moderation } = await upload(file, started, { key: key!, owner: owner!, videoPrice, sleep });
			ids.set(same, id);
			next.set(file.key, { sha256: file.sha256, id });
			save();
			started.forget();
			uploads++;
			say(`${file.key} is rbxassetid://${id}${moderation === "Rejected" ? ", but Roblox's moderation rejected it, so it won't show in the game" : ""}`);
		} catch (err) {
			const { message } = err as Error;
			failed.set(same, message);
			problems.push(`${file.key} wasn't uploaded: ${message}`);
			if (err instanceof Refused && (err.status === 401 || err.status === 429)) stop = `not tried after Roblox answered ${err.status} to ${file.key}`;
		}
	}

	if (saved === undefined) return problems;
	const text = moduleText(next);
	if (text !== current) replaceFile(output, text);
	say(`Uploaded ${uploads} of ${files.length} assets${problems.length > 0 ? `, and ${problems.length} failed` : ""}. ${shown} ${text === current ? "was already up to date" : "is written"}.`);
	return problems;
}

/** `assets [folder] [--check]`. Returns the exit code. */
export async function runAssets(args: string[]): Promise<number> {
	const folders = args.filter((arg) => arg !== "--check");
	try {
		if (folders.length > 1 || folders[0]?.startsWith("-")) throw new Error("Use it as: assets [folder] [--check]");
		const problems = await syncAssets(folders[0] ?? ".", { check: args.includes("--check"), say: (line) => console.log(line) });
		for (const problem of problems) console.error(problem);
		return problems.length > 0 ? 1 : 0;
	} catch (err) {
		console.error((err as Error).message);
		return 1;
	}
}

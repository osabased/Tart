import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { config } from "../config.js";
import { sanitizeName } from "../bridge/windows.js";
import { readJsonc } from "../rojo.js";

const TAKES = "tart.open takes a .rbxl or .rbxlx file, or a Rojo project (.project.json or its folder)";
const BUILT_WITHIN_MS = 5 * 60_000;

/** What a client's own process makes of the path it was given, for the bridge, which knows neither its folder nor its tools. */
export interface PlaceFile {
	/** Where Studio opens it. */
	file: string;
	/** A project's build as it is now, on its way to `file`. */
	built?: string;
	/** The project it is built from. */
	project?: string;
	/** Where that chat finds its tools, for building it again. */
	tools?: string;
}

/** In the state folder: the builds of Rojo projects that Tart opens. */
export const PLACES = "places";
const ownHash = (path: string) => createHash("sha256").update(path.toLowerCase()).digest("hex").slice(0, 6);
export const hashOf = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Where Tart keeps what the window of `file` was opened with, and what it was brought up to since. Somebody may save over the file itself. */
export function copiesOf(file: string): { opened: string; played: string } {
	const own = join(config.stateDir, PLACES, `${basename(file).replace(/\.rbxlx?$/i, "")}-${ownHash(file)}`);
	return { opened: `${own}.opened`, played: `${own}.played` };
}

/** Keeps what `file` holds as what its window has, and gives its hash. */
export function keepOpened(file: string): string {
	const { opened, played } = copiesOf(file);
	mkdirSync(dirname(opened), { recursive: true });
	rmSync(played, { force: true });
	copyFileSync(file, opened);
	return hashOf(opened);
}

export function build(project: string, tools = process.env.PATH): Promise<PlaceFile> {
	mkdirSync(join(config.stateDir, PLACES), { recursive: true });
	const folder = realpathSync.native(join(config.stateDir, PLACES));
	// A local place is known by its file's name, its saved libraries too, so each project keeps one of its own.
	const own = `${sanitizeName(nameOf(project))}-${ownHash(project)}`;
	const built = join(folder, `${own}.${randomUUID()}.new.rbxl`);
	return new Promise((done, fail) => {
		execFile("rojo", ["build", project, "-o", built], { cwd: dirname(project), env: { ...process.env, PATH: tools }, timeout: BUILT_WITHIN_MS, windowsHide: true }, (err, stdout, stderr) => {
			if (!err && existsSync(built)) return done({ file: join(folder, `${own}.rbxl`), built, project, tools });
			rmSync(built, { force: true });
			if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return fail(new Error("There's no `rojo` on PATH to build that project with. Install Rojo, or build the place yourself and open the .rbxl"));
			fail(new Error(`rojo couldn't build ${project}, so its files as they are now can't be played:\n${(stderr || stdout || err?.message || "it said nothing").trim()}`));
		});
	});
}

/** What a project's own file says of it. */
export function readProject(project: string): { name?: string; servePort?: number } {
	try {
		const { name, servePort } = readJsonc(project) as { name?: unknown; servePort?: unknown };
		return { ...(typeof name === "string" && { name }), ...(typeof servePort === "number" && { servePort }) };
	} catch {
		// Its own tool says better what is wrong with it.
		return {};
	}
}

/** What Rojo and Rogen call the project of this file. */
export function nameOf(project: string): string {
	const file = basename(project);
	return readProject(project).name ?? (/^default\./i.test(file) ? basename(dirname(project)) : file.replace(/\.(project|rogen)\.json$/i, ""));
}

/** The place that `asked` means to a client in `folder`: a place file that exists, or a project, which is built. */
export async function findPlace(asked: unknown, folder = process.cwd()): Promise<PlaceFile> {
	if (typeof asked !== "string" || asked.trim() === "") throw new Error(TAKES);
	let path = resolve(folder, asked);
	// Before the disk is touched: only looking at a network path already signs in to it.
	if (/^[\\/]{2}/.test(path)) throw new Error(`"${asked}" is on the network, and tart.open takes files of this computer`);
	if (!existsSync(path)) throw new Error(`There is no ${path}. ${TAKES}`);
	if (statSync(path).isDirectory()) {
		path = join(path, "default.project.json");
		if (!existsSync(path)) throw new Error(`There is no default.project.json in ${dirname(path)}. ${TAKES}`);
	}
	// Studio goes by the real name, in its title and in its lock, as `build` does.
	const file = realpathSync.native(path);
	if (/\.project\.json$/i.test(file)) return build(file);
	if (!/\.rbxlx?$/i.test(file) || !statSync(file).isFile()) throw new Error(`"${asked}" is neither. ${TAKES}`);
	return { file };
}

/** Puts a build where Studio opens it, and gives where it kept what somebody had saved there. */
export function putInPlace({ file, built }: PlaceFile, was?: string): string | undefined {
	if (!built) return undefined;
	const kept = clearBuild(file, was);
	renameSync(built, file);
	return kept;
}

/** Removes a build that is as it was made, by its hash. Any other is kept under a name of its own, and that is given back. */
export function clearBuild(file: string, was: string | undefined): string | undefined {
	if (!existsSync(file)) return undefined;
	if (hashOf(file) === was) {
		rmSync(file, { force: true });
		return undefined;
	}
	const name = `${file.replace(/\.rbxl$/i, "")} saved ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}`;
	let kept = `${name}.rbxl`;
	// A rename replaces what has that name without a word.
	for (let copy = 2; existsSync(kept); copy += 1) kept = `${name} ${copy}.rbxl`;
	renameSync(file, kept);
	return kept;
}

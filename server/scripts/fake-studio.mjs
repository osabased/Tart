// A machine whose Studios are stand-ins, for the tests of what opens and closes windows.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// Before anything of dist/ is loaded, which would use the person's own.
process.env.TART_HOME = realpathSync.native(mkdtempSync(join(tmpdir(), "tart-open-")));
process.env.TART_GIT = "off";
process.env.TART_PLUGINS_DIR = join(process.env.TART_HOME, "Plugins");
mkdirSync(process.env.TART_PLUGINS_DIR);
export const PLUGIN = join(process.env.TART_PLUGINS_DIR, "Tart.rbxmx");
writeFileSync(PLUGIN, "");

const { connectPlugin, serveHere, textOf } = await import("./harness.mjs");
const { OPENED, OpenedWindows, studio } = await import("../dist/studio/opened.js");
const { config } = await import("../dist/config.js");

// As in test-windows.mjs: a stand-in that dropped is back sooner than Studio would be.
config.returnMs = 1_500;
export const RECORD = join(config.stateDir, OPENED);
export const records = () => (existsSync(RECORD) ? JSON.parse(readFileSync(RECORD, "utf8")) : []);
export const titleOf = (file) => `${file} - Roblox Studio`;
export const isWindows = process.platform === "win32";
let nextId = 4_000_000;

/** The Studios of a machine that has none: each process that opens connects a plugin, as the real one does. */
class FakeStudio {
	processes = [];
	opens = [];
	ended = [];
	ports = new Map();
	/** What the plugin answers when it's asked for what others did. */
	hands = false;
	/** What it was given of the files, and what it says it kept of that. */
	updates = [];
	kept = [];
	connects = true;

	run(file, { title = titleOf(file), command = `"C:\\RobloxStudioBeta.exe" "${file}"` } = {}) {
		const studio = { id: ++nextId, started: Date.now(), name: "RobloxStudioBeta.exe", title, command, file };
		this.processes.push(studio);
		writeFileSync(`${file}.lock`, `${studio.id}\nRobloxStudioBeta\n`);
		return studio;
	}

	async plug(process, name = basename(process.file)) {
		const onCall = ({ name: tool, arguments: args }) => (args.action === "update" ? (this.updates.push(args.changes), { structuredContent: { updated: args.changes.length - this.kept.length, kept: this.kept } }) : tool === "peer" && args.action === "others did" ? { structuredContent: { what: this.hands } } : { content: [{ type: "text", text: `from ${process.id}` }] });
		process.window = await connectPlugin(this.box, { placeName: name, placeId: name, onCall });
		this.ports.set(process.window.localPort(), process.id);
		return process;
	}

	machine = {
		...studio,
		list: async () => this.processes.map((each) => ({ ...each })),
		open: async (file) => {
			const process = this.run(file);
			this.opens.push(file);
			if (this.connects) setTimeout(() => this.plug(process), 5);
			return process;
		},
		isAlive: (id) => this.processes.some((each) => each.id === id),
		watchLog: () => () => this.trouble,
		connectedTo: async () => this.ports,
		endAll: async (isWanted) => {
			const wanted = this.processes.filter(isWanted);
			this.processes = this.processes.filter((each) => !wanted.includes(each));
			for (const each of wanted) {
				this.ended.push(each.id);
				await each.window?.close();
			}
			return wanted.length;
		},
		lookEveryMs: 10,
		connectWithinMs: 10_000,
		noPluginMs: 30,
		unlockWaitMs: 1,
	};
}

export async function withStudio(t) {
	rmSync(RECORD, { force: true });
	const fake = new FakeStudio();
	const serve = async () => {
		const served = await serveHere(t, { opened: (registry) => new OpenedWindows(registry, fake.machine) });
		fake.box = served.box;
		return Object.assign(served, { run: async (code) => textOf(await served.execute({ code })) });
	};
	const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "tart-places-")));
	t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
	const place = (name, text = "place") => {
		const file = join(folder, name);
		writeFileSync(file, text);
		return file;
	};
	return { fake, serve, folder, place, ...(await serve()) };
}
export const js = JSON.stringify;

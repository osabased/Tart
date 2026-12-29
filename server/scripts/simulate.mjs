// Simulated Studio windows, in Lune.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../..", import.meta.url)).replace(/\\/g, "/").replace(/\/$/, "");
const version = spawnSync("lune", ["--version"], { cwd: root, encoding: "utf8" });
export const skip = version.status === 0 ? false : "lune isn't installed";
/** Lune itself where Rokit keeps it: what's on the path starts that as a second process, which outlives a kill. */
const kept = join(process.env.ROKIT_ROOT ?? join(homedir(), ".rokit"), "tool-storage/lune-org/lune", String(version.stdout).trim().split(" ").at(-1), process.platform === "win32" ? "lune.exe" : "lune");
export const lune = existsSync(kept) ? kept : "lune";

/** Starts windows that dial `port`, and gives what closes them. `onEvent` gets what they tell this driver. */
export function simulate(setup, onEvent = () => {}) {
	const studio = spawn(lune, ["run", "tests/sim/Studio", JSON.stringify({ root, ...setup })], { cwd: root });
	let errors = "";
	createInterface({ input: studio.stdout }).on("line", (line) => {
		try {
			onEvent(JSON.parse(line));
		} catch {
			errors += `${line}\n`;
		}
	});
	studio.stderr.on("data", (chunk) => (errors += chunk));
	return () => {
		studio.kill();
		if (errors) console.error(errors);
	};
}

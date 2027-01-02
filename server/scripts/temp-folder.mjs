// Loaded before every test process: gives it a temp folder of its own, so that whatever a test leaves goes with it.
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const PREFIX = "tart-tests-";
const HOUR_MS = 3_600_000;

if (!process.env.TART_TEST_TEMP) {
	const shared = tmpdir();
	// What a killed run left, or a program that outlived its test.
	for (const name of readdirSync(shared).filter((name) => name.startsWith(PREFIX))) {
		const old = join(shared, name);
		try {
			if (Date.now() - statSync(old).mtimeMs > HOUR_MS) rmSync(old, { recursive: true, force: true });
		} catch {
			// another test process got to it first
		}
	}
	const own = mkdtempSync(join(shared, PREFIX));
	for (const name of ["TART_TEST_TEMP", "TEMP", "TMP", "TMPDIR"]) process.env[name] = own;
	// No test starts a Studio, so none waits for one that is starting on this machine.
	process.env.TART_START_PIPE = basename(own);
	// Nor does any ask the Studio that is open here to draw faster.
	process.env.TART_FULL_RATE = "0";
	process.on("exit", () => {
		try {
			rmSync(own, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		} catch {
			// in use: a later run sweeps it
		}
	});
}

// What a click on the server's Update button does to the checkout, tried on a throwaway clone of a throwaway repository.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { wait } from "./harness.mjs";

const built = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const PARTS = ["config.js", "server-update.js"];

// The stand-in for a real build: it fails, or waits for a file, when the version it builds says so.
const BUILD = `
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const version = readFileSync("version.txt", "utf8");
const home = process.cwd().split(/[\\\\/]clone(?=[\\\\/]|$)/)[0];
appendFileSync(home + "/builds.log", version + "\\n");
for (const folder of ["node_modules", "server/dist"]) mkdirSync(folder, { recursive: true });
writeFileSync("node_modules/version.txt", version);
writeFileSync(home + "/path.txt", process.env.PATH);
if (version === "broken") process.exit(1);
// It outlives the server that is killed on it, so it gives up by itself if the test never lets it go.
for (const end = Date.now() + 60_000; version === "slow" && !existsSync(home + "/go") && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 50));
for (const part of ${JSON.stringify(PARTS)}) copyFileSync(process.env.PARTS + "/" + part, "server/dist/" + part);
writeFileSync("server/dist/index.js", version);
writeFileSync("Tart.rbxmx", version);
`;

const root = mkdtempSync(join(tmpdir(), "tart-update-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
// What `git` on a Windows PATH starts, which halves the processes.
const GIT = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), process.platform === "win32" ? "git.exe" : "git");
Object.assign(process.env, { TART_GIT: GIT, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "false", PARTS: built, TART_HOME: join(root, "home") });

const git = (cwd, args, input = "") => execFileSync(GIT, args, { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();
const branch = (repo, name) => join(repo, "refs", "heads", name);
const commitOn = (repo, name) => readFileSync(branch(repo, name), "utf8").trim();

const FILES = {
	"package.json": JSON.stringify({ name: "t", version: "1.0.0", type: "module", scripts: { prepare: "node build.mjs" } }),
	"package-lock.json": JSON.stringify({ name: "t", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "t", version: "1.0.0" } } }),
	"build.mjs": BUILD,
	".gitignore": "node_modules/\nserver/dist/\n/Tart.rbxmx\n",
};
/** Every version there will be, each a branch that `publish` moves main to: what it adds, and what it comes after. */
const VERSIONS = [
	["old", FILES],
	["slow", { "real-npm": "" }, "old"],
	["broken", {}, "old"],
	["newer", {}, "broken"],
	["newest", { "notes.txt": "theirs" }, "newer"],
];
const data = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
const history = VERSIONS.map(([version, files, after]) => {
	const changes = Object.entries({ ...files, "version.txt": version }).map(([path, text]) => `M 100644 inline ${path}\n${data(text)}`);
	return `commit refs/heads/${version}\ncommitter t <t@example.invalid> 0 +0000\n${data(version)}${after ? `from refs/heads/${after}\n` : ""}${changes.join("")}\n`;
}).join("");

const template = join(root, "template");
before(() => {
	const [remote, clone] = ["remote", "clone"].map((name) => join(template, name));
	mkdirSync(template, { recursive: true });
	git(template, ["init", "--quiet", "--bare", "-b", "main", "remote"]);
	git(remote, ["fast-import", "--quiet"], history);
	copyFileSync(branch(remote, "old"), branch(remote, "main"));
	git(template, ["clone", "--quiet", "remote", "clone"]);
	// A relative path still holds in a copy.
	const config = join(clone, ".git", "config");
	writeFileSync(config, readFileSync(config, "utf8").replace(/url = .*/, "url = ../remote"));
	execFileSync(process.execPath, ["build.mjs"], { cwd: clone });

	// Npm takes seconds to start, so only a version that asks for it gets it, and not one that is killed. Off Windows the update looks beside node first and always finds it.
	mkdirSync(join(root, "bin"));
	writeFileSync(join(root, "bin", "npm.cmd"), `@echo off
if defined NO_NPM goto build
if exist real-npm goto npm
:build
"${process.execPath}" build.mjs
exit /b
:npm
set "PATH=%PATH_WITH_NPM%"
npm %*
`.replaceAll("\n", "\r\n"));
	process.env.PATH_WITH_NPM = process.env.PATH;
	process.env.PATH = join(root, "bin") + delimiter + process.env.PATH;
});

async function checkout() {
	const home = mkdtempSync(join(root, "case-"));
	cpSync(template, home, { recursive: true, preserveTimestamps: true });
	const [remote, clone, builds, go] = ["remote", "clone", "builds.log", "go"].map((name) => join(home, name));
	writeFileSync(builds, "");

	// Each clone has its own copy of the module, which updates the checkout it is in.
	const url = pathToFileURL(join(clone, "server", "dist", "server-update.js")).href;
	const { applyServerUpdate, isApplyingServerUpdate, pendingServerUpdate } = await import(url);
	const read = (path) => readFileSync(join(clone, path), "utf8");
	return {
		clone, read, go,
		publish: (version) => {
			copyFileSync(branch(remote, version), branch(remote, "main"));
			return commitOn(remote, version);
		},
		/** Applies it in a process of its own, to be killed. */
		start: (commit) => spawn(process.execPath, ["--input-type=module", "-e", `await (await import(${JSON.stringify(url)})).applyServerUpdate("${commit}")`], { stdio: "ignore", env: { ...process.env, NO_NPM: "1" } }),
		head: () => commitOn(join(clone, ".git"), "main"),
		installed: () => ["version.txt", "server/dist/index.js", "node_modules/version.txt", "Tart.rbxmx"].map(read),
		path: () => readFileSync(join(home, "path.txt"), "utf8").split(delimiter),
		builds: () => readFileSync(builds, "utf8").split("\n").slice(0, -1),
		apply: (commit) => applyServerUpdate(commit).catch((err) => `failed: ${err.message}`),
		isApplying: isApplyingServerUpdate,
		offered: async (maxAgeMs) => (await pendingServerUpdate(maxAgeMs))?.to,
		leftovers: () => git(clone, ["worktree", "list"]).split("\n").length - 1 + Number(git(clone, ["status", "--porcelain"]) !== ""),
	};
}
const all = (version) => [version, version, version, version];

describe("an update", { concurrency: true }, () => {
	test("of a server killed while it builds leaves the working version, and two clicks at once then run one update, which replaces everything the build makes", async () => {
		const it = await checkout();
		const commit = it.publish("slow");
		const killed = it.start(commit);
		const ended = once(killed, "close");
		while (it.builds().length === 0 && killed.exitCode === null) await wait(10);
		killed.kill("SIGKILL");
		await ended;
		assert.deepEqual(it.installed(), all("old"));

		writeFileSync(it.go, "");
		const clicks = [it.apply(commit), it.apply(commit)];
		assert.equal(it.isApplying(), true, "a bridge that sees the new build would restart halfway");
		const answers = await Promise.all(clicks);
		assert.equal(it.isApplying(), false);
		assert.match(answers[0], /^now at/);
		assert.equal(answers[1], answers[0]);
		assert.deepEqual(it.builds(), ["slow", "slow"]);
		assert.deepEqual(it.installed(), all("slow"));
		assert.equal(it.head(), commit);
		assert.equal(await it.offered(), undefined);
		assert.equal(it.leftovers(), 0);
	});

	test("is offered as of a recent fetch, and leaves the working version when its build fails, it isn't the one offered, or it would go over somebody's own work", async () => {
		const it = await checkout();
		const before = it.head();
		assert.equal(await it.offered(60_000), undefined);
		const first = it.publish("broken");
		assert.equal(await it.offered(60_000), undefined, "a window that connects goes by a recent fetch");
		assert.equal(await it.offered(), first, "and the Check button asks again");
		assert.match(await it.apply(first), /^failed: .*nothing changed/);
		assert.deepEqual(it.installed(), all("old"));
		assert.equal(it.head(), before);
		assert.equal(it.leftovers(), 0);
		// A client's own PATH may lack both the npm beside this node and Rokit's rojo.
		assert.ok(it.path().includes(dirname(process.execPath)));
		assert.equal(it.path().at(-1), join(homedir(), ".rokit", "bin"));

		const second = it.publish("newer");
		assert.match(await it.apply(first), /^failed: upstream moved/);

		appendFileSync(join(it.clone, "build.mjs"), "// mine\n");
		assert.match(await it.apply(second), /^failed: .*build\.mjs/);
		git(it.clone, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-am", "mine"]);
		const mine = it.head();
		assert.match(await it.apply(second), /^failed: .*commits of its own/);
		assert.equal(it.head(), mine);
		git(it.clone, ["reset", "--quiet", "--hard", before]);

		// Git only finds this one when the new files go in, which is after the build was swapped.
		const third = it.publish("newest");
		writeFileSync(join(it.clone, "notes.txt"), "mine");
		assert.match(await it.apply(third), /^failed: [^]*notes\.txt/);
		assert.deepEqual([...it.installed(), it.read("notes.txt"), it.head()], [...all("old"), "mine", before]);
	});
});

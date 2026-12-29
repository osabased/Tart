import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import { newQuickJSWASMModule, newVariant, RELEASE_SYNC } from "quickjs-emscripten";
import { Sandbox } from "./sandbox.js";
import type { FromSandbox, ToSandbox } from "./thread.js";

// Node has it, but its types leave it to the browser's.
const { WebAssembly } = globalThis as unknown as {
	WebAssembly: { compile(bytes: Uint8Array): Promise<object>; Memory: new (pages: { initial: number; maximum: number }) => object };
};
const quickJsPath = createRequire(import.meta.url).resolve("quickjs-emscripten");
const wasmPath = createRequire(quickJsPath).resolve("@jitl/quickjs-wasmfile-release-sync/wasm");
// Compiled once: every script gets an instance of its own, and compiling for each costs more than the script does.
const wasmModule = await WebAssembly.compile(readFileSync(wasmPath));
/** 256 MiB in pages of 64 KiB. */
const MOST_PAGES = 4096;
/** What the module itself asks to start with. */
const FIRST_PAGES = 256;

const port = parentPort!;
const send = (message: FromSandbox): void => port.postMessage(message);
const ready = async () => {
	const wasmMemory = new WebAssembly.Memory({ initial: FIRST_PAGES, maximum: MOST_PAGES });
	return new Sandbox(await newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmModule, wasmMemory })), send);
};

let next = ready();
let current: Sandbox | undefined;

port.on("message", async (message: ToSandbox) => {
	if ("to" in message) return current?.answer(message.to, message.answer);
	if ("ended" in message) return current?.end();
	current = await next;
	send({ done: await current.run(message.run) });
	current = undefined;
	next = ready();
});
send({ loaded: true });

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import { newQuickJSWASMModule, newVariant, RELEASE_SYNC } from "quickjs-emscripten";
import { Sandbox } from "./sandbox.js";
import type { FromSandbox, ToSandbox } from "./thread.js";

// Node has it, but its types leave it to the browser's.
const { WebAssembly } = globalThis as unknown as { WebAssembly: { compile(bytes: Uint8Array): Promise<object> } };
const quickJsPath = createRequire(import.meta.url).resolve("quickjs-emscripten");
const wasmPath = createRequire(quickJsPath).resolve("@jitl/quickjs-wasmfile-release-sync/wasm");
// Compiled once: every script gets an instance of its own, and compiling for each costs more than the script does.
const variant = newVariant(RELEASE_SYNC, { wasmModule: await WebAssembly.compile(readFileSync(wasmPath)) });

const port = parentPort!;
const send = (message: FromSandbox): void => port.postMessage(message);
const ready = async () => new Sandbox(await newQuickJSWASMModule(variant), send);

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

import { connect, createServer, type Server, type Socket } from "node:net";
import { log } from "../config.js";

/** The bridges, the live checks and their guard all start Studios on this machine. A pipe is free again however its owner ends. */
const NAME = process.env.TART_START_PIPE ?? "tart-studio-starts";
const PIPE = `\\\\.\\pipe\\${NAME}`;

const waitingHere = new Set<Socket>();

function listen(): Promise<Server | undefined> {
	const server = createServer((waiter) => {
		waitingHere.add(waiter);
		waiter.on("error", () => {}).on("close", () => waitingHere.delete(waiter)).unref();
	});
	return new Promise((resolve, reject) => {
		server.once("error", (err: NodeJS.ErrnoException) => (err.code === "EADDRINUSE" ? resolve(undefined) : reject(err)));
		server.listen(PIPE, () => resolve(server.unref()));
	});
}

const untilItsOwnerIsDone = () =>
	new Promise<void>((resolve) => {
		connect(PIPE).on("error", () => {}).once("close", () => resolve()).resume();
	});

async function takeTurn(): Promise<() => Promise<void>> {
	if (process.platform !== "win32") return async () => {};
	for (;;) {
		const server = await listen();
		if (server) {
			return () => {
				const closed = new Promise<void>((resolve) => server.close(() => resolve()));
				for (const waiter of waitingHere) waiter.destroy();
				return closed;
			};
		}
		await untilItsOwnerIsDone();
	}
}

export const WAITING_FOR_ITS_TURN = "waiting for its turn to start Studio";

let starting: Promise<unknown> = Promise.resolve();

/** Runs `start` when all before it are over, on the whole machine. Studios that start together can trade in the same sign-in, and Roblox then signs the person out. */
export async function oneStart<T>(start: () => T | Promise<T>): Promise<T> {
	// Tests set it empty when none of their Studios is real.
	if (NAME === "") return start();
	const mine = starting.then(async () => {
		const done = await takeTurn().catch((err: Error) => {
			log("couldn't wait for other programs that start Studio:", err.message);
			return async () => {};
		});
		try {
			return await start();
		} finally {
			await done();
		}
	});
	starting = mine.catch(() => {});
	return mine;
}

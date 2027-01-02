import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Playtest } from "../bridge/playtest.js";
import type { SessionRegistry } from "../bridge/registry.js";
import type { Session } from "../bridge/session.js";
import { sanitizeName } from "../bridge/windows.js";
import { config } from "../config.js";
import type { CallLimits } from "../limits.js";
import { errorResult } from "../results.js";
import { mp4Seconds } from "./mp4.js";
import { StudioServer } from "./studio-server.js";

/** Studio ends a recording by itself then, and says nothing of it. */
const LONGEST_SECONDS = 30;
export const recorder = { collectAfterMs: LONGEST_SECONDS * 1000 + 1_000 };

export interface Video {
	path: string;
	seconds: number;
}

type Outcome = { video: Video; notice?: string } | { problem: string };

export const videoLine = ({ path, seconds }: Video) => `video: ${path} (${seconds} s)`;

const inTenths = (seconds: number) => Math.round(seconds * 10) / 10;

/** Studio's own count goes on when it stops writing the file, seen once in 23 recordings, and it calls that one complete too. */
function shortfall(seconds: number, reported: number): string | undefined {
	if (reported - seconds > 0.5) return `the video stops after ${inTenths(seconds)} s of the ${inTenths(reported)} s that Studio recorded, so record it again if you need the rest`;
	return reported < LONGEST_SECONDS ? undefined : `Studio records ${LONGEST_SECONDS} s at most, so the video may lack the end`;
}

async function keep({ artifacts }: { artifacts?: { video?: string; manifest?: string } }, placeName: string): Promise<Outcome> {
	if (!artifacts?.video || !artifacts.manifest) throw new Error("Studio gave no file");
	const { video } = JSON.parse(readFileSync(artifacts.manifest, "utf8")) as { video: { duration_seconds: number } };
	const bytes = await readFile(artifacts.video);
	const seconds = mp4Seconds(bytes);
	if (seconds === undefined) throw new Error("Studio's file can't be played");
	const folder = join(config.stateDir, "videos");
	await mkdir(folder, { recursive: true });
	const path = join(folder, `${sanitizeName(placeName)}-${Date.now()}.mp4`);
	// Studio empties its own folder when the next playtest starts, in any window.
	await writeFile(path, bytes);
	return { video: { path, seconds: inTenths(seconds) }, notice: shortfall(seconds, video.duration_seconds) };
}

/** A playtest's video. It is lost once the game has ended, so whatever ends the test collects it first. */
export class Recording {
	private collected?: Promise<Outcome>;
	private readonly timer = setTimeout(() => void this.collect(), recorder.collectAfterMs);

	private constructor(private readonly studio: StudioServer, private readonly placeName: string) {}

	static async start(studio: StudioServer, placeName: string): Promise<Recording> {
		await studio.call("video_capture", { is_start: true, datamodel_type: "Client" });
		return new Recording(studio, placeName);
	}

	collect(): Promise<Outcome> {
		clearTimeout(this.timer);
		return (this.collected ??= this.stop());
	}

	private async stop(): Promise<Outcome> {
		try {
			return await keep(await this.studio.call("video_capture", { is_start: false, datamodel_type: "Client" }), this.placeName);
		} catch (err) {
			return { problem: (err as Error).message };
		} finally {
			void this.studio.close();
		}
	}
}

export const withNotice = (reply: CallToolResult, notice: string): CallToolResult => ({ ...reply, content: [...reply.content, { type: "text", text: notice }], notice });

/** Gives the video of a test that is over to the first reply after its end. */
async function withVideo(test: Playtest | undefined, reply: CallToolResult): Promise<CallToolResult> {
	if (!test?.recording || test.live) return reply;
	const outcome = await test.recording.collect();
	test.recording = undefined;
	if ("problem" in outcome) return withNotice(reply, `the recording is lost: ${outcome.problem}`);
	const { video, notice } = outcome;
	const told: CallToolResult = { ...reply, content: [...reply.content, { type: "text", text: videoLine(video) }], structuredContent: { ...reply.structuredContent, video } };
	return notice ? withNotice(told, notice) : told;
}

/** Runs a tool that may start or end a playtest, and records the one it starts when `record` is asked for. */
export async function recorded(registry: SessionRegistry, window: Session, { record, ...args }: Record<string, unknown>, run: (args: Record<string, unknown>) => Promise<CallToolResult>, limits?: CallLimits): Promise<CallToolResult> {
	const before = window.tests.started;
	if (record !== true) return withVideo(before, await run(args));
	if (typeof args.players === "number" && args.players > 1) return errorResult("record films a playtest with one player, so nothing was started");

	// Meanwhile, as it can take longer than a second.
	const connecting = StudioServer.connect(window, registry, limits);
	connecting.catch(() => {});
	const reply = await withVideo(before, await run(args));
	if (reply.isError) {
		void connecting.then((studio) => studio.close(), () => {});
		return reply;
	}
	try {
		const studio = await connecting;
		try {
			const test = registry.get(window.sessionId)?.tests.started;
			if (!test?.live) throw new Error("the playtest has ended");
			test.recording = await Recording.start(studio, window.placeName);
			return reply;
		} catch (err) {
			void studio.close();
			throw err;
		}
	} catch (err) {
		// By `open` a run knows that there is one to stop.
		return { ...reply, isError: true, structuredContent: { ...reply.structuredContent, open: true }, content: [{ type: "text", text: `The playtest is open, but it isn't recorded: ${(err as Error).message}` }] };
	}
}

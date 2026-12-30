import type { SessionRegistry } from "../bridge/registry.js";
import type { Session } from "../bridge/session.js";
import type { CallLimits } from "../limits.js";
import type { OpenedWindows } from "./opened.js";
import { StudioServer, isPublished } from "./studio-server.js";

/** A large place takes Studio a while. */
const SAVES_WITHIN_MS = 5 * 60_000;

/** Saves a window's place to the local file it was opened from, as Ctrl+S does. */
export async function save(registry: SessionRegistry, opened: OpenedWindows, window: Session, limits?: CallLimits): Promise<string> {
	if (isPublished(window)) throw new Error(`${window.placeName} is on Roblox, and save() is for local files. Ask the user to save it in Studio`);
	return opened.whileSaving(window, async () => {
		const studio = await StudioServer.connect(window, registry, limits);
		try {
			const { status, message, filePath } = (await studio.call("save_place", {}, SAVES_WITHIN_MS)) as { status?: string; message?: string; filePath?: string };
			if (status === "Saved") return `saved ${filePath}`;
			if (status === "NotNeeded") return `${filePath} is up to date already`;
			throw new Error(`not saved: ${message ?? status}`);
		} finally {
			void studio.close();
		}
	});
}

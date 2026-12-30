import type { ToolService } from "../mcp.js";
import { splitToolName, withWindows } from "../bridge/windows.js";
import { SERVER_TOOLS } from "../server-tools.js";

/** For tests: makes a service that only lists tools say which windows have them, one for each `Place__` its names start with. */
export function inWindows(inner: ToolService): ToolService {
	return {
		...inner,
		list: async () => {
			const [first, ...rest] = await inner.list();
			if (!first) return [];
			const names = [first, ...rest].map((tool) => tool.name).filter((name) => !SERVER_TOOLS.has(name));
			const prefixes = [...new Set(names.map((name) => splitToolName(name).prefix))];
			const open = prefixes.map((prefix) => ({ handle: prefix || "Place", name: prefix || "Place", placeId: prefix || "Place", prefix }));
			return [withWindows(first, { open, returning: [], settlesAt: 0 }), ...rest];
		},
		call: (name, ...given) => inner.call(name.replace(/^Place__/, ""), ...given),
	};
}

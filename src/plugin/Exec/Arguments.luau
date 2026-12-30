--!strict

-- Arguments that several tools take, described once. Only data: server/scripts/snapshot-tools.luau reads it too.

return {
	ready = {
		type = "boolean",
		description = "false skips the wait for the game to load and settle, or for .tart/ready.*.luau: tart.help(\"ready\")",
	},
	context = {
		type = "string",
		description = "Which DataModel. Defaults to plugin.",
		enum = { "plugin", "server", "client" },
	},
	player = {
		type = "integer",
		description = "Which test client, 1-based. Only meaningful with context client.",
		minimum = 1,
		maximum = 8,
	},
	script = { type = "string", description = 'Dotted path, like "ServerScriptService.Combat".' },
	source = { type = "string", description = "The complete new Source. For a small change send `edits` instead." },
	edits = {
		type = "array",
		description = "Changes to the Source it has now, instead of `source`. Each `old` must be in it exactly once. All apply or none.",
		items = {
			type = "object",
			properties = { old = { type = "string" }, new = { type = "string" } },
			required = { "old", "new" },
		},
	},
}

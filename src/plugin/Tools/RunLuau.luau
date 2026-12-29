--!strict

-- The broad one. Everything the narrow builders would have done is a snippet through here.
--
-- Where it runs is the server's business, not this file's: a call naming a live context is routed
-- to the copy of the plugin loaded into that DataModel, and this same code runs there. So the only
-- choice left here is which VM inside that DataModel -- the game's own, or the plugin's.

local RunService = game:GetService("RunService")

local Buffer = require(script.Parent.Parent.Log.Buffer)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local excerpt = require(script.Parent.Parent.Log.Excerpt)
local GameVm = require(script.Parent.Parent.Exec.GameVm)
local Libs = require(script.Parent.Parent.Exec.Libs)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Settle = require(script.Parent.Parent.Log.Settle)
local Snippet = require(script.Parent.Parent.Exec.Snippet)
-- Loaded for what snippets see as `tart`, which it hands to Libs.
require(script.Parent.Parent.Env)

local MAX_TIMEOUT = 60

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "run_luau",
	description = "Runs Luau and returns what it returned plus anything it printed. Return plain values, not JSON. "
		.. "context: plugin is Studio's edit session, server and client are a running playtest, in the game's own VM, "
		.. "so require returns the live module. On `tart`: Find(\"Part\") lists the place's Instances of a class, "
		.. "Find(roots, classOrPredicate?) those under one or several; Tree(root?, depth?) all under one as text, with what was set on each; Rows(list, {\"Name\", \"path\", \"lines\", "
		.. "label = function(instance)}); Count(list) by class; Grep(scriptOrSource, luaPattern); "
		.. "Edit(scriptOrPath, {{old, new}}) changes a script for good, each `old` in it exactly once; "
		.. "Undo() takes back an agent's last edit, a script's too; Tool(name, args) calls another Tart tool. "
		.. "On a client, input.* are the player's real keys and mouse and Screen() what the player sees as text. "
		.. "tart.Render({kind = \"file\", ext = \"bin\", data = <base64>}, \"x\") writes ~/.tart/files/x.bin unprinted "
		.. "(ext: bin, json, txt, csv, obj, glb, gltf, rbxm).",
	inputSchema = {
		type = "object",
		properties = {
			code = {
				type = "string",
				description = "Luau source. Runs as a function body, so `return` works and is how "
					.. "you get a value back.",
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
			vm = {
				type = "string",
				description = "Leave out. plugin, in a playtest, is for work only Studio may do, and "
					.. "there require builds a fresh copy instead of returning the live module.",
				enum = { "plugin", "game" },
			},
			waitUntil = {
				type = "string";
				description = "Optional read-only Luau body. Return truthy when ready, then code runs once. Shares timeoutSeconds.";
			};
			format = {
				type = "string",
				description = "text (default) or json. json returns structuredContent {ok, value, logs, truncated?} for programmatic filtering.",
				enum = { "text", "json" },
			},
			timeoutSeconds = {
				type = "number",
				description = "Give up after this long. Defaults to 10, max 60.",
				minimum = 1,
				maximum = MAX_TIMEOUT,
			},
		},
		required = { "code" },
	},
	example = 'tart.run_luau({code: "return tart.Count(tart.Find(workspace))"})',
	tags = { title = "Run Luau", destructive = true },
	timeoutMs = 70000,
}

type Arguments = {
	code: string?,
	vm: string?,
	timeoutSeconds: number?,
	waitUntil: string?,
	format: string?,
	_libs: { [string]: Libs.LibPayload }?,
	_libsDeleted: { string }?,
	_defineLib: { name: string, hash: string, source: string }?,
	-- The server sets this for code it knows can't log, which skips the wait for trailing output.
	_quiet: boolean?,
	-- And this for code it knows only reads, which then leaves the undo history alone.
	_readOnly: boolean?,
}

local function run(arguments: Arguments): Result
	local deadline = Deadline.Within(Scope.Deadline(), math.clamp(arguments.timeoutSeconds or 10, 1, MAX_TIMEOUT))

	-- Server-initiated library definition/compile check
	local defineLib = arguments._defineLib
	if type(defineLib) == "table" and type(defineLib.name) == "string" and type(defineLib.source) == "string" then
		local okDef, exportsOrErr = Libs.Define(defineLib.name, tostring(defineLib.hash or ""), defineLib.source, deadline)
		if not okDef then
			return Reply.Fail(tostring(exportsOrErr))
		end
		local payload = { ok = true, value = { name = defineLib.name, exports = exportsOrErr }, logs = {} }
		return {
			content = { { type = "text", text = `defined lib {defineLib.name}` } },
			structuredContent = payload,
		}
	end

	local code = arguments.code
	if type(code) ~= "string" or code == "" then
		return Reply.Fail("code must be a non-empty string")
	end

	local waitUntil: string? = arguments.waitUntil
	if waitUntil ~= nil and (type(waitUntil) ~= "string" or waitUntil == "") then
		return Reply.Fail("waitUntil needs a Luau body")
	end

	local wantsJson: boolean = arguments.format == "json"
	-- Code about the running game belongs in its VM, where require returns the modules it's using.
	local vm: string = arguments.vm or (if RunService:IsEdit() then "plugin" else "game")
	local request: Snippet.Request = {
		code = code,
		waitUntil = waitUntil,
		deadline = deadline,
		format = if wantsJson then "json" else "text",
		readOnly = arguments._readOnly,
	}
	local function runCode(): Snippet.Outcome
		return if vm == "game" then GameVm.Snippet(request) else Snippet.Run(request)
	end
	local outcome: Snippet.Outcome, logged: { Buffer.Entry }, gone: number
	if arguments._quiet then
		outcome, logged, gone = runCode(), {}, 0
	else
		outcome, logged, gone = Settle.Run(runCode)
	end
	local ok: boolean = outcome.ok
	local rendered: string = outcome.text or ""

	local cappedLines, logsTruncated = excerpt(logged, gone)

	-- The server writes the text for a structured result, so a success doesn't send its value twice.
	if ok and wantsJson then
		local structuredOnly: any = {
			structuredContent = {
				ok = true,
				value = outcome.data,
				logs = cappedLines,
				truncated = if logsTruncated then true else nil,
				note = outcome.note,
			},
		}
		return structuredOnly
	end

	local parts = { if ok then `returned: {rendered}` else `error: {rendered}` }
	if ok and outcome.note then parts[1] ..= `\nnote: {outcome.note}` end
	if #cappedLines > 0 then
		-- Studio logs everything to one place, so a noisy game script can land in here too.
		table.insert(parts, `output during the run:\n{table.concat(cappedLines, "\n")}`)
	end

	local structured: { [string]: any }? = nil
	if wantsJson then
		structured = {
			ok = false,
			value = rendered,
			logs = cappedLines,
			truncated = if logsTruncated then true else nil,
		}
	end

	return {
		content = { { type = "text", text = table.concat(parts, "\n\n") } },
		structuredContent = structured,
		isError = not ok,
	}
end

function Tool.Run(arguments: Arguments): Result
	return Libs.Answer(arguments, function()
		return run(arguments)
	end)
end

return Tool

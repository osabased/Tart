--!strict

-- The one step that changes the game, with a net under it: write the script's file on disk, wait
-- for Rojo to carry it into Studio, start a fresh playtest with the previous version planted next
-- to it, run the caller's check in the game VM, and put the old file back if anything failed.
--
-- Everything before this in the loop was reversible by stopping a playtest. This is reversible
-- by the same tool, automatically, which is what lets it run unattended.

local Arguments = require(script.Parent.Parent.Exec.Arguments)
local Bridge = require(script.Parent.Parent.Bridge)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local Edits = require(script.Parent.Parent.Exec.Edits)
local Path = require(script.Parent.Parent.Path)
local Replacement = require(script.Parent.Parent.Playtest.Replacement)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Session = require(script.Parent.Parent.Playtest.Session)
local Swap = require(script.Parent.Parent.Playtest.Swap)

local SYNC_TIMEOUT = 20
local PREVIOUS_PREFIX = "__TART_Previous_"

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "apply_fix",
	description = "Applies a candidate to the real script: writes the file Rojo syncs it from, waits "
		.. "for Studio to pick it up, restarts the playtest, and runs your `check` in the game VM "
		.. "with the previous version available as ServerStorage.__TART_Previous_<Name> for an "
		.. "Equiv.Check against the live one. If the sync never lands, the check errors or returns "
		.. "anything but true, or the server logs an error, the old file is written back and the "
		.. "reply says why. On success the playtest stays up running the applied code -- hand it to "
		.. "the user. Only call this after the user has said yes.",
	inputSchema = {
		type = "object",
		properties = {
			script = Arguments.script,
			source = Arguments.source,
			edits = Arguments.edits,
			check = {
				type = "string",
				description = "Luau body run in the game VM after the restart. Return true to pass; "
					.. "anything else (a string, an Equiv result's text) fails and reverts. "
					.. "`require(game.ServerStorage.__TART_Previous_<Name>)` is the old module; "
					.. "`tart.Equiv.Check` compares the two. Optional but strongly encouraged.",
			},
			players = {
				type = "integer",
				minimum = 1,
				maximum = 8,
				description = "Players for the playtest. Defaults to those of the one it restarts, else 1.",
			},
			ready = Arguments.ready,
		},
		required = { "script" },
	},
	tags = { title = "Apply Fix", destructive = true },
	timeoutMs = 240000,
}

-- Rojo pushes disk changes into Studio on its own clock; this is the only way to know it did.
local function waitForSync(instance: Instance, wanted: string): boolean
	local target = Edits.Normalise(wanted)
	local deadline = Deadline.Within(Scope.Deadline(), SYNC_TIMEOUT)
	repeat
		local current = Swap.ReadSource(instance)
		if current and Edits.Normalise(current) == target then
			return true
		end
		task.wait(0.5)
	until Deadline.Passed(deadline)
	return false
end

-- With `base`, only while the file still holds that text. `isRestore` is for the reason, when it doesn't.
local function writeFile(instance: Instance, source: string, base: string?, isRestore: boolean?): (boolean, any)
	return Bridge.Request("source/write", { path = Path.Names(instance), className = instance.ClassName, source = source, base = base, isRestore = isRestore }, 15)
end

function Tool.Run(arguments: { script: string?, source: string?, edits: { any }?, check: string?, players: number?, ready: boolean? }): Result
	local stale: string? = Session.Refresh()
	if stale then return Reply.Fail(stale) end
	local replacement, problem = Replacement.Read(arguments)
	if not replacement then
		return Reply.Fail(problem :: string)
	end
	local instance, before, source = replacement.instance, replacement.before, replacement.source

	-- Edits were made to Studio's copy, so they would take back whatever only the file has.
	local written, reply = writeFile(instance, source, if replacement.isEdited then before else nil)
	if not written then
		return Reply.Fail(`couldn't write the file: {tostring(reply)}`)
	end
	local file: string = reply.file
	local previousOnDisk: string = reply.previous

	local restartedAt: number? = nil
	local function putBack(): string
		-- A person may have the file open too.
		local restored, failure = writeFile(instance, previousOnDisk, source, true)
		if restored then Session.Refresh() end
		local note = if restored
			then `{file} is back to what it was`
			else `AND the file is NOT back to what it was ({tostring(failure)}) -- read {file} before you change it, it may hold the candidate`
		-- Until then, any playtest that is up is the user's own.
		local stopFailure: string? = if restartedAt then Session.Stop() else nil
		if stopFailure then
			note ..= `\n{stopFailure}`
		end
		return note
	end
	-- The candidate stays only if this call gets to the end and says so.
	local keepApplied = Scope.Cleanup(putBack)
	local function revert(reason: string): Result
		keepApplied()
		return Reply.Fail(`NOT applied: {reason}\n{putBack()}`)
	end

	-- A window that Tart opened has no Rojo to bring the change over.
	stale = Session.Refresh()
	if stale then return revert(stale) end
	local synced = waitForSync(instance, source)
	if Deadline.Cancelled(Scope.Deadline()) then return revert("the call was cancelled") end
	if not synced then
		return revert(
			`wrote {file} but Studio's copy didn't change within {SYNC_TIMEOUT}s -- is the Rojo plugin connected?`
		)
	end

	restartedAt = os.clock()
	local failure = Swap.Launch({}, { players = arguments.players, ready = arguments.ready, refreshed = true }).problem
	if failure then
		return revert(failure)
	end

	local lines = { `applied to {file}; the playtest is running it, ready for the user to play` }
	if type(arguments.check) == "string" and arguments.check ~= "" then
		-- Only the test gets the previous version, so a check can require both in the same VM.
		local placed, refusal = Bridge.Invoke("run_luau", {
			context = "server",
			vm = "plugin",
			code = string.format(
				'tart.Make("ModuleScript", { Name = %q, Source = %q }, game:GetService("ServerStorage"))',
				PREVIOUS_PREFIX .. instance.Name,
				before
			),
		}, 30)
		local reason = Reply.Problem(placed, refusal)
		if reason then
			return revert(`the playtest couldn't be given the previous version: {reason}`)
		end
		local reached, result = Bridge.Invoke("run_luau", {
			context = "server",
			vm = "game",
			code = arguments.check,
			timeoutSeconds = 60,
		}, 90)
		if not reached then
			return revert(`the check couldn't run: {tostring(result)}`)
		end
		if not Reply.IsTrue(result) then
			return revert(`the check didn't pass:\n{table.concat(Reply.Texts(result))}`)
		end
		table.insert(lines, "check passed")
	end

	local reached, logs = Bridge.Invoke("get_logs", { context = "server", severity = "error", sinceSeconds = math.ceil(os.clock() - (restartedAt :: number)) + 1 }, 10)
	if not reached then return revert(`the server's log couldn't be read: {tostring(logs)}`) end
	local errorText = table.concat(Reply.Texts(logs))
	local isQuiet, gone = Reply.IsNoLines(errorText)
	if errorText ~= "" and not isQuiet then
		return revert(`the server logged errors after the restart:\n{errorText}`)
	end

	if Deadline.Cancelled(Scope.Deadline()) then return revert("the call was cancelled") end

	table.insert(lines, `no server errors {if gone then `in the lines still held; {gone} earlier ones are lost` else "since the restart"}`)
	keepApplied()
	return Reply.Text(table.concat(lines, "\n"))
end

return Tool

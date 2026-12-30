--!strict
--!optimize 2

-- Routes one decoded message from the server. Everything here is guarded: an error thrown out
-- of the socket's MessageReceived callback kills the callback, not the socket, and the server
-- then sits waiting until the call times out. A crash has to become an isError reply instead.
--
-- It also remembers the last calls and what they answered. Only the side that ran a call knows whether it
-- ran, so after a dropped connection the server sends it again, and it gets its first answer.

local Deadline = require(script.Parent.Parent.Exec.Deadline)
local Registry = require(script.Parent.Registry)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Scope = require(script.Parent.Parent.Exec.Scope)

local Dispatch = {}

-- Returns false plus the reason when the message can't be sent, then its size in bytes unless no connection could
-- take it.
type Send = (message: { [string]: any }) -> (boolean, string?, number?)

-- What a tool gets beside its arguments. When the call is cancelled the deadline is moved to now, so whatever
-- keeps to it stops by itself and still cleans up.
export type Call = { deadline: Deadline.Deadline }

type Known = { name: string, state: "running" | "finished" | "unkept", result: any?, job: any?, deadline: Deadline.Deadline }

local REMEMBERED = 50
-- Together with REMEMBERED, the most memory this takes is a few MB.
local KEPT_BYTES = 64 * 1024

local known: { [string]: Known } = {}
local order: { string } = {}
-- By process, the newest call number that arrived and the newest that has since been forgotten.
local arrived: { [string]: number } = {}
local forgotten: { [string]: number } = {}

local function numbered(id: any): (string?, number)
	local process, number = string.match(tostring(id), "^(.-)%-(%d+)$")
	return process, tonumber(number) or 0
end

-- `here` when the server knows this is the DataModel it was sent to, so all it doesn't know is what it forgot. Otherwise
-- the plugin before a reload may have had it, unless this one has since heard from that process.
local function neverArrived(id: any, here: boolean): boolean
	local process, number = numbered(id)
	if not process then return false end
	if here then return number > (forgotten[process] or 0) end
	return arrived[process] ~= nil and number > arrived[process]
end

local function remember(id: any, name: string, deadline: Deadline.Deadline): Known
	local call: Known = { name = name, state = "running", deadline = deadline }
	known[id] = call
	local process, number = numbered(id)
	if process then
		arrived[process] = math.max(arrived[process] or 0, number)
	end
	table.insert(order, id)
	if #order > REMEMBERED then
		for index, old in order do
			if known[old].state == "running" then continue end
			table.remove(order, index)
			known[old] = nil
			local from, forgot = numbered(old)
			if from then
				forgotten[from] = math.max(forgotten[from] or 0, forgot)
			end
			break
		end
	end
	return call
end

local function answer(send: Send, id: any, call: Known, name: string, result: any, job: any?)
	local sent, failure, bytes = send({ jsonrpc = "2.0", id = id, result = result, job = job })
	-- Kept even once sent, because a dying connection takes a message without a word.
	local kept = bytes ~= nil and (bytes <= KEPT_BYTES or not sent)
	call.state = if kept then "finished" else "unkept"
	call.result, call.job = if kept then result else nil, if kept then job else nil
	if not sent then
		local why: any = Reply.Text(`{name} ran, but its result couldn't be sent: {failure}`, true)
		-- The server would ship them again.
		if type(result) == "table" then
			why.libsSynced = result.libsSynced
		end
		if send({ jsonrpc = "2.0", id = id, result = why }) then
			call.state, call.result, call.job = "finished", why, nil
		end
	end
end

local function runTool(send: Send, id: any, call: Known, name: string, arguments: any)
	if Deadline.Passed(call.deadline) then
		answer(send, id, call, name, Reply.Text(`{name} was cancelled, or out of time, before it started. Code did not run.`, true))
		return
	end
	local tool = Registry.byName[name]
	if not tool then
		answer(send, id, call, name, Reply.Text(`no tool named "{name}"`, true))
		return
	end

	local depth = if type(arguments) == "table" and type(arguments.__depth) == "number" then arguments.__depth else 0
	local scope = Scope.Root(call.deadline, depth)
	scope.asked = id
	Scope.Adopt(scope)
	local about: string? = if type(arguments) == "table" and type(arguments.__test) == "string" then arguments.__test else nil
	Scope.SetTest(about)
	-- Work for the server comes apart from the result, which may hold anything the game or a snippet returned.
	local ok: boolean, result: any, job: any = (pcall :: any)(function(): (any, any)
		local caveat: string? = if tool.Before then tool.Before() else nil
		local returned: any, work: any = tool.Run(arguments or {}, { deadline = call.deadline } :: Call)
		-- A non-table result rides the server's documented shorthand; a table goes through untouched
		-- and the server coerces it. Encoding can still fail -- a tool returning an Instance, say --
		-- and Claude would otherwise just see the call time out.
		local shaped: any = if type(returned) == "table" then returned else Reply.Text(tostring(returned or "done"))
		if caveat then table.insert(shaped.content, { type = "text", text = caveat }) end
		return shaped, work
	end)
	Scope.Rest(scope, not ok)
	Scope.Clean(scope)
	if not ok then
		answer(send, id, call, name, Reply.Text(`{name} errored: {result}`, true))
		return
	end
	if about and scope.test ~= about then result.test = scope.test end
	answer(send, id, call, name, result, job)
end

local function start(send: Send, id: any, params: any)
	local before: Known? = known[id]
	if before then
		-- Asked again after a dropped connection. One still running answers when it's done.
		if before.state == "finished" then
			answer(send, id, before, before.name, before.result, before.job)
		elseif before.state == "unkept" then
			send({ jsonrpc = "2.0", id = id, result = Reply.Text(`{before.name} ran to its end, but its answer was too large to keep while the connection was down. Don't repeat it to find out whether it ran`, true) })
		end
		return
	end
	if params.again and not neverArrived(id, params.again == "here") then
		local why = `the connection to Studio dropped before {params.name} answered, and Studio no longer knows that call, `
			.. "so it may or may not have run. Check before repeating it"
		send({ jsonrpc = "2.0", id = id, result = Reply.Text(why, true) })
		return
	end
	local call = remember(id, params.name, Deadline.In(params.remainingMs / 1000))
	task.spawn(runTool, send, id, call, params.name, params.arguments)
end

function Dispatch.Handle(send: Send, message: { [string]: any })
	if message.method == "tool/call" then
		start(send, message.id, message.params or {})
		return
	end

	if message.method == "tool/cancel" then
		local id: any = (message.params or {}).id
		local call: Known? = known[id]
		if call and call.state == "running" then
			Deadline.Cancel(call.deadline)
		else
			-- Its answer may have been lost, and the server counts a cancelled call as running until it hears otherwise.
			send({ jsonrpc = "2.0", method = "tool/ended", params = { id = id } })
		end
		return
	end

	if message.error then
		warn(`[Tart] server refused request {message.id}: {message.error.message}`)
	end
end

return Dispatch

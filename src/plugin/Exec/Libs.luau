--!strict

-- Reusable Luau libraries shipped from the Tart server, exposed to every snippet as
-- `tart.lib.<Name>`. The source is stored on arrival and compiled once per hash, on first use.

local Deadline = require(script.Parent.Deadline)
local Failure = require(script.Parent.Failure)
local Inject = require(script.Parent.Inject)
local LibCache = require(script.Parent.LibCache)
local Reply = require(script.Parent.Reply)

export type LibPayload = {
	hash: string,
	source: string,
}

export type Shipped = { _libs: { [string]: LibPayload }?, _libsDeleted: { string }? }

local Libs = {
	-- What a library gets as `tart`. Env sets it, because Env requires this module.
	Env = nil :: any,
}

local cache: LibCache.Cache = LibCache.new(function(_: string, source: string): any
	local chunk, problem = Inject.Compile(source)
	if not chunk then error(problem, 0) end
	return (chunk(Libs.Env))
end, Failure.Text)

Libs.Table = cache.Table

local function extractExports(value: any): { string }
	if type(value) ~= "table" then
		return {}
	end
	local keys: { string } = {}
	for key: any in value do
		if type(key) == "string" then
			table.insert(keys, key)
		end
	end
	table.sort(keys)
	return keys
end

local function mentioned(code: string): { string }
	local sources: { [string]: string } = {}
	for name: string, entry in cache.Entries() do
		sources[name] = entry.payload
	end
	return LibCache.Mentioned(code, sources)
end

-- Loads right away, and keeps the version already here when the new one fails.
function Libs.Define(name: string, hash: string, source: string, deadline: Deadline.Deadline): (boolean, any)
	local stalled: string? = Libs.Preload(source, deadline)
	if stalled then return false, stalled end
	local ok: boolean, produced: any = cache.Define(name, hash, source, deadline)
	if not ok then return false, produced end
	return true, extractExports(produced)
end

function Libs.Sync(incoming: { [string]: LibPayload }?, deleted: { string }?)
	for _, name: string in deleted or ({} :: { string }) do
		cache.Remove(name)
	end
	for name: string, payload: LibPayload in incoming or ({} :: { [string]: LibPayload }) do
		cache.Set(name, payload.hash, payload.source)
	end
end

-- Runs a tool that was shipped libraries. Its reply says they arrived however it ends, because the server
-- ships each one again until it hears so.
function Libs.Answer(arguments: Shipped, run: () -> any): any
	Libs.Sync(arguments._libs, arguments._libsDeleted)
	local ok: boolean, result: any = pcall(run)
	if not ok then result = Reply.Fail(Failure.Text(result)) end
	if arguments._libs or arguments._libsDeleted then result.libsSynced = true end
	return result
end

-- Loads what `code` mentions, since a library that yields can't load inside __index. Returns which one
-- was still loading at the deadline.
function Libs.Preload(code: string, deadline: Deadline.Deadline): string?
	return cache.Preload(mentioned(code), deadline)
end

function Libs.Sources(): { [string]: LibCache.Source }
	return cache.Entries()
end

-- Drops what the libraries built up, not their source: the server only ships a source once.
function Libs.Reset()
	cache.Unload()
end

return Libs

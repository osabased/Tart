--!strict

-- Named libraries that load on first use.
--
-- Lazy because a library that can't load in one DataModel must not break snippets that never touch it.
-- Each load has its own thread: a caller that gives up mustn't leave a library half loaded for the next.

local Deadline = require(script.Parent.Deadline)
local Names = require(script.Parent.Names)
local Scope = require(script.Parent.Scope)

local LibCache = {}

type Deadline = Deadline.Deadline

export type Source = { hash: string, payload: any }

type Entry = {
	hash: string,
	payload: any,
	name: string,
	state: "idle" | "loading" | "loaded" | "failed",
	value: any,
	failure: string?,
	-- Set when a caller ran out of time on this load. Later callers skip it instead of paying again.
	stalled: string?,
	thread: thread?,
	-- What the library started and registered while it loaded.
	scope: Scope.Scope?,
	-- Calls waiting for this load right now.
	waiting: number,
	-- The libraries this one read while loading, so replacing one of them reloads this one too.
	uses: { [string]: boolean },
}

export type Cache = {
	-- What snippets see as `tart.lib`.
	Table: { [string]: any },
	Set: (name: string, hash: string, payload: any) -> (),
	Define: (name: string, hash: string, payload: any, deadline: Deadline) -> (boolean, any),
	Remove: (name: string) -> (),
	Entries: () -> { [string]: Source },
	Preload: (names: { string }, deadline: Deadline) -> string?,
	Unload: () -> (),
}

-- Library names `code` mentions, each after the libraries its own source mentions.
function LibCache.Mentioned(code: string, sources: { [string]: string }): { string }
	local ordered: { string } = {}
	local visited: { [string]: boolean } = {}
	local names: { string } = Names.Sorted(sources)

	local function visit(text: string)
		for _, name: string in names do
			if visited[name] or not string.find(text, `%f[%w_]{name}%f[^%w_]`) then continue end
			visited[name] = true
			visit(sources[name])
			table.insert(ordered, name)
		end
	end
	visit(code)
	return ordered
end

-- `load` may yield. `describe` turns whatever it raised into text.
function LibCache.new(load: (name: string, payload: any) -> any, describe: (problem: any) -> string): Cache
	local entries: { [string]: Entry } = {}
	local loaders: { [thread]: Entry } = {}

	local function create(name: string, hash: string, payload: any): Entry
		return { name = name, hash = hash, payload = payload, state = "idle" :: any, value = nil, waiting = 0, uses = {} } :: any
	end

	local function reset(entry: Entry)
		local thread: thread?, scope: Scope.Scope? = entry.thread, entry.scope
		entry.scope = nil
		entry.thread, entry.value, entry.failure, entry.stalled = nil, nil, nil, nil
		entry.state = "idle"
		table.clear(entry.uses)
		if thread and thread ~= coroutine.running() then
			loaders[thread] = nil
			pcall(task.cancel, thread)
			if scope then Scope.Stop(scope) end
		end
		if scope then task.spawn(Scope.Clean, scope) end
	end

	local function start(entry: Entry)
		entry.state = "loading"
		entry.failure, entry.stalled = nil, nil
		task.spawn(function()
			local thread: thread = coroutine.running()
			entry.thread = thread
			loaders[thread] = entry
			local scope = Scope.Root(Deadline.In(nil), 0)
			Scope.Adopt(scope)
			entry.scope = scope
			local ok: boolean, value: any = pcall(load, entry.name, entry.payload)
			loaders[thread] = nil
			-- Unloaded while it ran, so nobody is waiting for this any more.
			if entry.thread ~= thread then return end
			entry.thread = nil
			entry.stalled = nil
			if ok then
				entry.state, entry.value = "loaded", value
				-- They may have failed only because this one wasn't ready.
				for _, other: Entry in entries do
					if other.state == "failed" and other.uses[entry.name] then reset(other) end
				end
			else
				entry.state, entry.failure = "failed", `lib {entry.name}: {describe(value)}`
			end
		end)
	end

	-- Libraries built on `name` hold the old one, so they load again too.
	local function resetUsers(name: string)
		for _, entry: Entry in entries do
			if entry.name == name or not entry.uses[name] then continue end
			reset(entry)
			resetUsers(entry.name)
		end
	end

	local function replace(name: string, entry: Entry?)
		local previous: Entry? = entries[name]
		entries[name] = entry :: any
		if previous then reset(previous) end
		resetUsers(name)
	end

	-- Whether loading `from` is what `target` is itself waiting for.
	local function needs(from: Entry, target: string, seen: { [string]: boolean }): boolean
		if from.name == target then return true end
		if seen[from.name] then return false end
		seen[from.name] = true
		for name: string in from.uses do
			local used: Entry? = entries[name]
			if used and used.state == "loading" and needs(used, target, seen) then return true end
		end
		return false
	end

	-- Never yields, because it runs inside __index.
	local function get(name: any): any
		local entry: Entry? = entries[name]
		if not entry then return nil end
		local reader: Entry? = loaders[coroutine.running()]
		if reader then reader.uses[name] = true end
		if entry.state == "idle" then start(entry) end
		if entry.state == "loaded" then return entry.value end
		if entry.state == "failed" then error(entry.failure, 0) end
		if reader and needs(entry, reader.name, {}) then
			error(if name == reader.name
				then `lib {name} needs itself to load`
				else `lib {name} and lib {reader.name} need each other to load`, 0)
		end
		error(entry.stalled or `lib {name} is still loading; name tart.lib.{name} in the code so it loads first`, 0)
	end

	-- Returns why the wait ended without an answer, if it did.
	local function wait(entry: Entry, deadline: Deadline): string?
		if entry.state == "idle" then start(entry) end
		entry.waiting += 1
		while entry.state == "loading" and not entry.stalled and not Deadline.Passed(deadline) do
			task.wait()
		end
		entry.waiting -= 1
		if entry.state ~= "loading" or entry.stalled then return nil end

		local why: string = `lib {entry.name} was still loading {Deadline.Spent(deadline)}`
		if not Deadline.Cancelled(deadline) then
			entry.stalled = why
		elseif entry.waiting == 0 then
			-- Nobody wants it any more. The next call to name it starts over.
			reset(entry)
		end
		return why
	end

	local function preload(names: { string }, deadline: Deadline): string?
		for _, name: string in names do
			local entry: Entry? = entries[name]
			local stalled: string? = if entry then wait(entry, deadline) else nil
			if stalled then return stalled end
		end
		return nil
	end

	local function nextLib(names: { string }, previous: string?): (string?, any)
		local name: string? = names[if previous then (table.find(names, previous) :: number) + 1 else 1]
		if not name then return nil, nil end
		-- One library that can't load shouldn't hide the rest.
		local ok: boolean, value: any = pcall(get, name)
		return name, if ok then value else nil
	end

	local lib: any = setmetatable({}, {
		__index = function(_: any, name: any): any
			return get(name)
		end,
		__newindex = function(_: any, name: any)
			error(`tart.lib.{tostring(name)} can't be assigned; save a library with tart.define`, 2)
		end,
		__iter = function(): (any, any)
			return nextLib, Names.Sorted(entries)
		end,
	})

	return {
		Table = lib,
		Set = function(name: string, hash: string, payload: any)
			local existing: Entry? = entries[name]
			if existing and existing.hash == hash then return end
			replace(name, create(name, hash, payload))
		end,
		-- Loads right away, and keeps the version already here when the new one fails.
		Define = function(name: string, hash: string, payload: any, deadline: Deadline): (boolean, any)
			local entry: Entry = create(name, hash, payload)
			local stalled: string? = wait(entry, deadline)
			if stalled then
				reset(entry)
				return false, stalled
			end
			if entry.state ~= "loaded" then return false, entry.failure end
			replace(name, entry)
			return true, entry.value
		end,
		Remove = function(name: string)
			replace(name, nil)
		end,
		Entries = function(): { [string]: Source }
			return entries :: any
		end,
		-- Waits until each library has loaded or failed. A failure waits too: reading the library raises
		-- it, if the snippet really does. Returns which library was still loading at the deadline.
		Preload = preload,
		Unload = function()
			for _, entry: Entry in entries do
				reset(entry)
			end
		end,
	}
end

return LibCache

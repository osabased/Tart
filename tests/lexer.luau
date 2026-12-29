--!strict

-- The plugin's lexer, reading each source once for all specs: several go over every script of the plugin.

local loadPlugin = require("./loadPlugin")

local LuauLexer = loadPlugin("Lib/LuauLexer")

type Read = { lexed: any, problem: string? }

local known: { [string]: Read } = {}
local shared: any = table.clone(LuauLexer)

function shared.Lex(source: string, limit: number?): (any, string?)
	if limit then return LuauLexer.Lex(source, limit) end
	local read: Read? = known[source]
	if not read then
		local lexed: any, problem: string? = LuauLexer.Lex(source)
		-- One that changes it would change what the next one reads.
		if lexed then
			table.freeze(lexed.tokens)
			table.freeze(lexed.pair)
		end
		read = { lexed = lexed, problem = problem }
		known[source] = read :: Read
	end
	return (read :: Read).lexed, (read :: Read).problem
end

return shared

--!strict

-- Applies `edits` to a script's text. The same rule and words as applyEdits in the server's luau-history.ts, which does
-- it for the Luau an agent sent. tests/edits.json holds both to it.

export type Edit = { old: string, new: string }

local PREVIEW_CHARS = 80
local ESCAPES = { ["\\"] = "\\\\", ['"'] = '\\"', ["\n"] = "\\n", ["\r"] = "\\r", ["\t"] = "\\t" }

local Edits = {}

local function quoted(text: string): string
	local cut = utf8.offset(text, PREVIEW_CHARS + 1)
	local shown = if cut then string.sub(text, 1, cut - 1) else text
	return `"{string.gsub(shown, '[\\"\n\r\t]', ESCAPES)}"`
end

-- How often `text` is in `source`, overlaps included, and where the first one begins.
local function count(source: string, text: string): (number, number)
	local matches, first, from = 0, 0, 1
	while true do
		local at = string.find(source, text, from, true)
		if not at then return matches, first end
		if matches == 0 then first = at end
		matches += 1
		from = at + 1
	end
end

function Edits.LineEnds(text: string, isWindows: boolean): string
	local plain = string.gsub(text, "\r\n", "\n")
	return if isWindows then (string.gsub(plain, "\n", "\r\n")) else plain
end

-- Line endings and a trailing newline are the editor's business, not a real difference. The server hashes files like this.
function Edits.Normalise(source: string): string
	return (string.gsub(Edits.LineEnds(source, false), "%s+$", ""))
end

-- Where a new text ended up, as its first and last character. The last is before the first when it is empty.
export type Span = { first: number, last: number }

-- The edited text and what changed in it, or why there is none. Each edit applies to what the one before it left.
function Edits.Place(source: string, edits: { Edit }): (string?, string?, { Span })
	-- An agent sees one kind of line end and sends it, whichever the script has.
	local isWindows = string.find(source, "\r\n", 1, true) ~= nil
	local spans: { Span } = {}
	for index, edit in edits do
		local old, new = Edits.LineEnds(edit.old, isWindows), Edits.LineEnds(edit.new, isWindows)
		local matches, at = count(source, old)
		if matches ~= 1 then
			local problem = if matches == 0 then "was not found" else `matches {matches} places, so add surrounding text to make it unique`
			return nil, `edits[{index - 1}]: old {quoted(edit.old)} {problem}.`, spans
		end
		source = string.sub(source, 1, at - 1) .. new .. string.sub(source, at + #old)
		for _, span in spans do
			if span.first >= at + #old then span.first += #new - #old end
			if span.last >= at + #old then span.last += #new - #old end
		end
		table.insert(spans, { first = at, last = at + #new - 1 })
	end
	return source, nil, spans
end

function Edits.Apply(source: string, edits: any): (string?, string?)
	if type(edits) ~= "table" or #edits == 0 then return nil, "`edits` must be a non-empty array of {old, new} strings." end
	for _, edit in edits do
		if type(edit) ~= "table" or type(edit.old) ~= "string" or edit.old == "" or type(edit.new) ~= "string" then
			return nil, "`edits` must be a non-empty array of {old, new} strings."
		end
	end
	local edited, problem = Edits.Place(source, edits)
	return edited, if problem then `{problem} Nothing ran and no edit was kept.` else nil
end

return Edits

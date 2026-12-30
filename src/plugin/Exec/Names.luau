--!strict

-- Names as a reply lists them.

local Names = {}

function Names.Sorted(named: { [string]: any }): { string }
	local names: { string } = {}
	for name in named do
		table.insert(names, name)
	end
	table.sort(names)
	return names
end

-- The first `most` of them, and how many more there are.
function Names.Some(names: { string }, most: number, separator: string?): string
	local shown = table.concat(names, separator or ", ", 1, math.min(#names, most))
	return if #names > most then `{shown} and {#names - most} more` else shown
end

return Names

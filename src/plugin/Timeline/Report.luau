--!strict

-- What run_timeline says at the end: what the events returned, the shared values and the output. `passed` is nil when
-- nothing judged the run. A failing one adds the order things were written in, which only matters when something went wrong.

local Names = require(script.Parent.Parent.Exec.Names)

local Report = {}

type Write = { at: number, from: string, key: string }
type Snapshot = { values: { [string]: any }, writes: { Write }, notes: { string } }
type Outcome = {
	passed: boolean?,
	verdict: string?,
	-- In the order of the events.
	returned: { { name: string, value: any } },
	snapshot: Snapshot,
	-- The age and size of the playtest, when it was open already.
	reused: string?,
}

local function times(count: number): string
	return if count > 1 then ` x{count}` else ""
end

local function writeLog(writes: { Write }): string
	local entries: { string } = {}
	local index = 1
	while index <= #writes do
		local first = writes[index]
		local count = 1
		while index + count <= #writes do
			local other = writes[index + count]
			if other.from ~= first.from or other.key ~= first.key then
				break
			end
			count += 1
		end
		local clock = string.format("+%.2fs", first.at - writes[1].at)
		table.insert(entries, `{clock} {first.from} {first.key}{times(count)}`)
		index += count
	end
	return table.concat(entries, ", ")
end

function Report.Render(outcome: Outcome, render: (value: any) -> string): string
	local passed, snapshot = outcome.passed, outcome.snapshot
	local word = if passed == nil then "DONE" elseif passed then "PASS" else "FAIL"
	local lines = { if outcome.verdict then `{word} -- {outcome.verdict}` else word }
	-- Only then may what it was before, or a script edited since, be why.
	if passed == false and outcome.reused then
		table.insert(lines, `ran in the playtest that was open already ({outcome.reused}), as it was and with the scripts it started with`)
	end

	if #outcome.returned > 0 then table.insert(lines, "returned:") end
	for _, answer in outcome.returned do
		table.insert(lines, `  {answer.name} = {render(answer.value)}`)
	end

	local keys: { string } = Names.Sorted(snapshot.values)
	if #keys > 0 then
		table.insert(lines, "ctx:")
	end
	for _, key in keys do
		table.insert(lines, `  {key} = {render(snapshot.values[key])}`)
	end

	if passed == false and #snapshot.writes > 0 then
		table.insert(lines, `writes: {writeLog(snapshot.writes)}`)
	end

	if #snapshot.notes > 0 then
		table.insert(lines, "notes and output:")
	end
	local index = 1
	while index <= #snapshot.notes do
		local note = snapshot.notes[index]
		local count = 1
		while snapshot.notes[index + count] == note do
			count += 1
		end
		table.insert(lines, `  {note}{times(count)}`)
		index += count
	end

	return table.concat(lines, "\n")
end

return Report

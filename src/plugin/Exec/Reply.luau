--!strict

-- What a tool answers with.

export type Result = {
	content: { { type: "text", text: string } },
	structuredContent: { [string]: any }?,
	isError: boolean?,
	-- What wasn't done as asked, for a script that doesn't return the text.
	notice: string?,
}

local Reply = {}

function Reply.Text(text: string, isError: boolean?): Result
	return { content = { { type = "text", text = text } }, isError = isError }
end

function Reply.Fail(text: string): Result
	return Reply.Text(text, true)
end

-- The text parts of another tool's answer.
function Reply.Texts(result: any): { string }
	local texts: { string } = {}
	for _, item in result.content or {} do
		if type(item.text) == "string" then table.insert(texts, item.text) end
	end
	return texts
end

-- Why a call of another tool didn't do it, from what Bridge.Invoke gives.
function Reply.Problem(reached: boolean, result: any): string?
	if not reached then return tostring(result) end
	return if result.isError then Reply.Texts(result)[1] or "" else nil
end

-- How run_luau writes a value, and how apply_fix reads it.
function Reply.Returned(rendered: string): string
	return `returned: {rendered}`
end

function Reply.IsTrue(result: any): boolean
	return not result.isError and string.find(table.concat(Reply.Texts(result)), "^returned: true") ~= nil
end

-- How get_logs says that it has none, and how apply_fix reads it: with how many lines are lost.
function Reply.NoLines(dropped: number): string
	return if dropped > 0 then `no log lines matched; {dropped} older lines are no longer held` else "no log lines matched"
end

function Reply.IsNoLines(text: string): (boolean, string?)
	return string.find(text, "^no log lines") ~= nil, string.match(text, "^no log lines matched; (%d+) older lines")
end

return Reply

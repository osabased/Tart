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

return Reply

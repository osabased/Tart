interface ErrorHint {
	pattern: RegExp;
	hint: string;
}

export interface ErrorHintContext {
	code?: string;
	toolName?: string;
	signature?: string;
}

// Luau patterns are anchored to the "error:" line because unrelated Studio output shares the same text.
const ERROR_HINTS: readonly ErrorHint[] = [
	{
		pattern: /^error: the snippet was still running after/m,
		hint: "Something it waits on never happened. Event:Wait() hangs if the event already fired, e.g. the player joins before your code runs: use Players:GetPlayers()[1] or Players.PlayerAdded:Wait(). If it just needs longer, pass timeoutSeconds (max 60).",
	},
	{
		pattern: /^error: waitUntil still wasn't true after/m,
		hint: "If it just needs longer, pass timeoutSeconds (max 60).",
	},
	{
		pattern: /^error: waitUntil: Requested module experienced an error/m,
		hint: "waitUntil didn't compile. It is a condition, or a Luau body that returns one, e.g. `return #game.Players:GetPlayers() > 0`.",
	},
	{
		pattern: /^error: Requested module experienced an error/m,
		hint: "The Luau didn't compile. The syntax error is in the [error] line of the output.",
	},
	{
		pattern: /^error: .*(invalid argument #2 to 'insert'|wrong number of arguments to 'insert')/m,
		hint: "A call that returns several values, such as gsub, passes them all to table.insert. Wrap it in parentheses: table.insert(list, (call())).",
	},
	{
		pattern: /^ReferenceError: '?(game|workspace|task|script|Instance|Enum|Vector3|Vector2|CFrame|UDim2|UDim|Color3|BrickColor|TweenInfo|RaycastParams|Players|ReplicatedStorage|ServerScriptService|ServerStorage|StarterGui|StarterPlayer|Lighting|RunService|TweenService|print|warn|pcall|ipairs|pairs|typeof)'? is not defined/,
		hint: "That is Luau, and `code` is JS. Put Luau in the `luau` param (omit `code` to run it directly, or call `return await tart.run_luau({ code: luau })`).",
	},
	{
		pattern: /^ReferenceError: '?luau'? is not defined/,
		hint: "`luau` is what `execute` got in its `luau` parameter: send it with this call, as a string or { name: source }.",
	},
	{
		pattern: /^ReferenceError: '?setInterval'? is not defined/,
		hint: "Use a loop with `await new Promise(r => setTimeout(r, ms))`.",
	},
	{
		pattern: /^ReferenceError: '?(require|process|Buffer|fetch|fs|module|exports|__dirname|__filename)'? is not defined/,
		hint: "The sandbox has no Node, file or network APIs, only plain JS, console, setTimeout and tart.*.",
	},
	{
		pattern: /press Stop in Studio/,
		hint: 'Ask the user to press Stop in Studio, then call tart.playtest({action:"start"}).',
	},
	{
		pattern: /hasn't connected/,
		hint: 'Call tart.playtest({action:"status"}). If it still isn\'t ready, call tart.playtest({action:"stop"}) and start again.',
	},
	{
		pattern: /did not (?:respond within \d+ms|finish before its deadline)|^Code execution stopped: /,
		hint: 'It may still have run, so check with tart.get_logs({}), or in a playtest with {context: "server"} or "client", before repeating it. If that gets no answer either, ask the user to close any dialog open in Studio.',
	},
	{
		pattern: /^the Studio connection (?:closed|errored|was replaced)(?!.* before \S+ was sent)/,
		hint: "The call may have run, so check its effect before repeating it. The next tart call waits for the window if it is reconnecting.",
	},
	{
		pattern: /^InternalError: out of memory/,
		hint: "The data is too large for the script. Filter or count it in the Luau and return less.",
	},
	{
		pattern: /^Code execution timed out after /,
		hint: "The JS script hit its timeout (possible infinite loop or hanging promise). Break large work into smaller calls, or check for an Event:Wait() / waitUntil that never resolves.",
	},
];

const LUAU_SYNTAX_RE = /\b(?:local\s+\w+|elseif\b|then\b|end\b)|--\[\[|\bfor\s+\w+(?:\s*,\s*\w+)?\s+in\b/;
/** `tart.` is no sign of it: Luau says that too. */
const JS_SYNTAX_RE = /\bawait\b|=>|^\s*(?:const|let|var)\s/m;
const MODULE_SYNTAX_RE = /(?:^|\n)\s*(?:import|export)\s+/;
const UNAWAITED_TART_RE = /(?<!await\s)(?<!return\s)\btart\.(?!place\b)\w+\s*\(/;
/** What a tool says of its arguments. After "error:" they are words of the code it ran. */
const PARAM_ERROR_RE = /^(?!error: ).*\bmust be /;

function dynamicHint(message: string, ctx?: ErrorHintContext): string | undefined {
	if (message.startsWith("SyntaxError:")) {
		const code = ctx?.code ?? "";
		if (MODULE_SYNTAX_RE.test(code) || /'(import|export)'/.test(message)) {
			return "`code` runs inside an async function body, not an ES module. Don't use `import` or `export`; call `await tart.<tool>(...)` directly and `return` your result.";
		}
		if (LUAU_SYNTAX_RE.test(code) && !JS_SYNTAX_RE.test(code)) {
			return "That looks like Luau, but `code` is JavaScript. Put Luau in the `luau` parameter (omit `code` to run it directly, or call `return await tart.run_luau({ code: luau })`).";
		}
		if (code.includes("JSON.parse(") && /unexpected (token|character)/i.test(message)) {
			return "Every `tart.*` call already parses JSON into `res.data` (and plain text into `res.text`). Don't call `JSON.parse` on the result object.";
		}
	}

	if (message.startsWith("TypeError: cannot read property") && ctx?.code) {
		if (!ctx.code.includes("Promise.all") && UNAWAITED_TART_RE.test(ctx.code)) {
			return "Every `tart.*` call is async and returns a Promise (`{ data, text, images }`). Make sure to `await` it, e.g. `const res = await tart.run_luau({ code: luau }); return res.data;`.";
		}
	}

	if (ctx?.toolName && PARAM_ERROR_RE.test(message)) {
		if (ctx.signature) return `The call is tart.${ctx.signature}`;
		return `Call \`await tart.help("${ctx.toolName}")\` to check its exact parameter names and types.`;
	}

	return undefined;
}

/** Puts the fix ahead of the error so output caps can't clip it. Safe to apply twice. */
export function withErrorHint(message: string, ctx?: ErrorHintContext): string {
	if (message.startsWith("hint: ")) return message;
	const match = ERROR_HINTS.find(({ pattern }) => pattern.test(message));
	const hint = match?.hint ?? dynamicHint(message, ctx);
	if (!hint || message.includes(hint)) return message;
	return `hint: ${hint}\n\n${message}`;
}

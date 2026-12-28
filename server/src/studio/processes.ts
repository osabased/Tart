// Studio's processes, as Windows tells of them. The person's own windows are among them, so whatever ends one says exactly which it means.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import type { Connection } from "../bridge/session.js";

const run = promisify(execFile);
const STUDIO = "RobloxStudioBeta.exe";
const INSTALLER = "RobloxStudioInstaller.exe";
/** Windows gives the same moment in microseconds to one question and in finer steps to another. */
const SAME_MOMENT_MS = 2;
/** The clock a program reads and the one processes are stamped with can be a tick apart. */
const CLOCK_STEP_MS = 16;
/** One that has just started trades in the sign-in, at most 5 s on in 91 logs, and ended before it saved the new one it could leave none. */
const SIGNED_IN_MS = 8_000;
const ENDED_WITHIN_MS = 15_000;
// Studio takes more than five seconds to end on a busy computer.
const GONE_WITHIN_MS = 20_000;

/** A process by what no other ever shares: its number goes to another once it is gone, its start doesn't. */
export interface Started {
	id: number;
	/** In epoch ms. */
	started: number;
}

export interface StudioProcess extends Started {
	name: string;
	/** Of its window, which is empty while it shows none. */
	title: string;
	command: string;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isAlive(id: number): boolean {
	try {
		return process.kill(id, 0);
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export const isSame = (a: Started, b: Started) => a.id === b.id && Math.abs(a.started - b.started) <= SAME_MOMENT_MS;

export async function powershell(script: string): Promise<string> {
	// It would exit with 1, and not a word, when the last thing in it was an error that it caught.
	const whole = `$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n& {\n${script}\n}\nexit 0`;
	return (await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", whole], { windowsHide: true, maxBuffer: 1 << 24 })).stdout;
}

export const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** Has Windows start `$with`: whatever an MCP client, mise or rokit started ends when they do, and a window must not. */
export const CREATE = `$made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments $with
if ($made.ReturnValue -ne 0) { throw "Windows couldn't start $($with.CommandLine): $($made.ReturnValue)" }
$made.ProcessId`;

const STARTED = "([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()";
const startOf = (id: string) => `(Get-CimInstance Win32_Process -Filter "ProcessId=${id}" | ForEach-Object { ${STARTED} })`;

/** Starts `$with` and prints it as `readStarted` reads it, without its start when it was over at once. */
export const START = `$id = & { ${CREATE} }
"$id " + ${startOf("$id")}`;

export function readStarted(answer: string): Started {
	const [id = 0, started = 0] = answer.trim().split(/\s+/).map(Number);
	return { id, started };
}

/** When the process that has this number now was started, or 0 when none has it. */
export const startedAt = async (id: number) => Number((await powershell(startOf(String(id)))).trim());
const LIST = `$titles = @{}
Get-Process RobloxStudioBeta -ErrorAction SilentlyContinue | ForEach-Object { $titles[$_.Id] = $_.MainWindowTitle }
ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter "Name='${STUDIO}' OR Name='${INSTALLER}'" | ForEach-Object {
	@{ id = $_.ProcessId; name = $_.Name; started = ${STARTED}; title = [string]$titles[[int]$_.ProcessId]; command = [string]$_.CommandLine }
})`;

/** Every Studio, and its installer. */
export const listProcesses = async (): Promise<StudioProcess[]> => JSON.parse(await powershell(LIST)) as StudioProcess[];
export const isStudio = ({ name }: StudioProcess) => name === STUDIO;
export const isInstaller = ({ name }: StudioProcess) => name === INSTALLER;

/** Nothing more can come of waiting for a place to open. */
export class NotOpenedError extends Error {}

/** Opens a file with the program Windows opens places with. Prints the new process, or what is registered instead of a program. */
// Asked of Windows itself: an app from the Store, the Claude desktop app included, gives whatever it runs an older copy of the registry.
const openPlace = (file: string) => `$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$command = (Invoke-CimMethod -Namespace root/default -ClassName StdRegProv -MethodName GetStringValue -Arguments @{ hDefKey = [uint32]2147483651; sSubKeyName = "$user\\Software\\Classes\\Roblox.Place\\shell\\Open\\command"; sValueName = '' }).sValue
$program = if ($command -match '^"([^"]+)"') { $Matches[1] }
if (-not $program -or -not (Test-Path -LiteralPath $program)) { return "nothing: $command" }
$with = @{ CommandLine = '"' + $program + '" "' + ${quoted(file)} + '"' }
${START}`;

/** Starts a Studio of its own on `file`. Only inside `oneStart`. */
export async function openInStudio(file: string): Promise<Started> {
	const answer = (await powershell(openPlace(file))).trim();
	if (answer.startsWith("nothing")) throw new NotOpenedError(`no program that is there is registered for place files (${answer}); start Studio once, or install it`);
	const { id, started } = readStarted(answer);
	if (!started) throw new NotOpenedError("Studio ended as soon as it was started");
	return { id, started };
}

/** One path in all its spellings, for Windows. */
export const pathKey = (path: string) => path.replaceAll("\\", "/").toLowerCase();
export const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);

/** Whether a Studio was told to open `file`: on its command line, or by the installer once Studio has updated itself, which says it in JSON. */
export function wasToldToOpen(command: string, file: string): boolean {
	const [, inJson] = /"localplacefile\\?":\s*\\?"(.+?)\\?"/i.exec(command) ?? [];
	return inJson ? samePath(inJson.replaceAll("\\\\", "\\"), file) : command.endsWith(`"${file}"`) || command.endsWith(` ${file}`);
}

/** Whether the server or a client of a playtest of `file` is meant. Undefined for a Studio that is neither. */
export function isTestOf(command: string, file: string): boolean | undefined {
	const [, inQuotes, plain] = /-localProjectFile (?:"([^"]*)"|(\S+))/.exec(command) ?? [];
	const path = inQuotes ?? plain;
	return path === undefined ? undefined : samePath(path, file);
}

/** Whether a window's title says that it shows `file`. */
export const isTitleOf = (title: string, file: string) => title.toLowerCase().startsWith(file.toLowerCase()) && !/^\w/.test(title.slice(file.length));

/** Whether it is a window with `file` open, or on its way there. One that shows another place by now is not. `opened` is the process that was started for it. */
export function isWindowOf(studio: StudioProcess, file: string, opened?: Started): boolean {
	const { title, command } = studio;
	if (isTestOf(command, file) !== undefined) return false;
	if (isTitleOf(title, file)) return true;
	return (wasToldToOpen(command, file) || (opened !== undefined && isSame(studio, opened))) && !title.endsWith(" - Roblox Studio");
}

/** The same, or the server or a client of its tests, which outlive the window. */
export const isOfPlace = (studio: StudioProcess, file: string, opened?: Started) => isTestOf(studio.command, file) ?? isWindowOf(studio, file, opened);

/** A process that was started after `from` and still ran at `until`, in epoch ms. Another that had its number did so before or after. */
export interface Spawned {
	id: number;
	from: number;
	until: number;
}

/**
 * A process and all that it and those below it started, but for a Studio, which holds the person's work. Once it is gone,
 * those it had started by `until` stand in for it. The number of a parent that is gone can be another's by now, which is
 * younger than its children then.
 */
export const treeOf = async ({ id, from, until }: Spawned): Promise<(Started & { title: string })[]> => JSON.parse(await powershell(`$all = @(Get-CimInstance Win32_Process | Where-Object { $_.CreationDate -and $_.Name -notlike 'RobloxStudio*' })
$then = @($all | Where-Object { $_.ProcessId -eq ${id} -or $_.ParentProcessId -eq ${id} } | Where-Object { $started = ${STARTED}; $started -ge ${from - CLOCK_STEP_MS} -and $started -le ${until + CLOCK_STEP_MS} })
$tree = @($then | Where-Object ProcessId -eq ${id})
if (-not $tree) { $tree = $then }
for ($at = 0; $at -lt $tree.Count; $at++) {
	$parent = $tree[$at]
	$tree += @($all | Where-Object { $_.ParentProcessId -eq $parent.ProcessId -and $_.CreationDate -ge $parent.CreationDate })
}
ConvertTo-Json -Compress -InputObject @($tree | ForEach-Object { @{ id = $_.ProcessId; started = ${STARTED}; title = '' } })`)) as (Started & { title: string })[];

/** Ends one only while it is what it was when it was listed: held open, a process keeps its number. One that is ending already denies access. */
export const endUnchanged = (wanted: readonly (Started & { title: string })[]) => powershell(`Add-Type -AssemblyName System.Core
foreach ($each in (ConvertFrom-Json ${quoted(JSON.stringify(wanted.map(({ id, started, title }) => ({ id, started, title }))))})) {
	try {
		$process = [Diagnostics.Process]::GetProcessById($each.id)
		$null = $process.Handle
		$started = ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds()
		if ([Math]::Abs($started - $each.started) -le ${SAME_MOMENT_MS} -and $process.MainWindowTitle -ceq $each.title) { $process.Kill() }
	} catch [ArgumentException], [InvalidOperationException] {
	} catch [ComponentModel.Win32Exception] {
		if (-not $process.WaitForExit(${GONE_WITHIN_MS})) { throw }
	}
}`);

/**
 * Ends every Studio that `isWanted`, and gives how many processes that was. Each is judged as Windows lists it and
 * ended only if it still is just that, or else judged again. `listed` is what was just listed, which takes most of a second.
 */
export async function endAll(isWanted: (studio: StudioProcess) => boolean, listed?: StudioProcess[]): Promise<number> {
	const pick = (all: StudioProcess[]) => all.filter((each) => isStudio(each) && isWanted(each));
	const list = async () => pick(await listProcesses());
	const ended = new Set<number>();
	const deadline = Date.now() + ENDED_WITHIN_MS;
	// A server that is still starting its clients adds to them meanwhile.
	for (let running = listed ? pick(listed) : await list(); running.length > 0; running = await list()) {
		if (Date.now() > deadline + SIGNED_IN_MS) throw new Error(`Studio won't end: process ${running.map(({ id }) => id).join(", ")}`);
		await sleep(Math.max(0, ...running.map(({ started }) => started + SIGNED_IN_MS - Date.now())));
		await endUnchanged(running);
		for (const { id } of running) ended.add(id);
		for (const soon = Date.now() + 1_000; running.some(({ id }) => isAlive(id)) && Date.now() < soon; ) await sleep(20);
	}
	return ended.size;
}

const asking = new Map<number, Promise<Map<number, number>>>();

/** Which process is at the other end of each connection to `port` here, by that end's own port. Asked for many at once, Windows is asked once. */
export function processesConnectedTo(port: number): Promise<Map<number, number>> {
	const asked = asking.get(port) ?? listConnected(port);
	asking.set(port, asked);
	// Later, the answer could lack a connection that whoever asks has already seen.
	queueMicrotask(() => asking.delete(port));
	return asked;
}

async function listConnected(port: number): Promise<Map<number, number>> {
	const { stdout } = await run("netstat", ["-ano", "-p", "TCP"], { windowsHide: true, maxBuffer: 1 << 24 });
	const found = new Map<number, number>();
	// What a connection's state is called depends on the language of Windows. One that is over belongs to process 0.
	for (const [, own, id] of stdout.matchAll(new RegExp(`127\\.0\\.0\\.1:(\\d+)\\s+127\\.0\\.0\\.1:${port}\\s.*?(\\d+)\\s*$`, "gm"))) {
		if (Number(id) > 0) found.set(Number(own), Number(id));
	}
	return found;
}

/** Which process has the other end of a connection, by Windows' own word. It is remembered for as long as the connection is. */
export async function processOf(from: Connection | undefined, connectedTo: typeof processesConnectedTo = processesConnectedTo): Promise<number | undefined> {
	if (!from) return undefined;
	const asked = (from.process ??= connectedTo(from.to).then((processes) => processes.get(from.port), () => undefined));
	const process = await asked;
	// It may not have been listed yet.
	if (process === undefined && from.process === asked) from.process = undefined;
	return process;
}

/** The process that says in the lock file Studio keeps beside a place that it has it open. */
export function lockedBy(file: string): number | undefined {
	try {
		return Number.parseInt(readFileSync(`${file}.lock`, "utf8"), 10) || undefined;
	} catch {
		return undefined;
	}
}

/** Studio takes whoever has the number in a lock next for another editor, so one that is ended mustn't leave its own. */
export async function removeLock(file: string): Promise<void> {
	const id = lockedBy(file);
	// Windows can hold on to it for a moment after its Studio is gone. It only tries again for what it takes for a folder.
	if (id === undefined || !isAlive(id)) await rm(`${file}.lock`, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 });
}

// Runs in a process of its own, to end what Tart started also when Tart is killed meanwhile.

import { endUnchanged, sleep, treeOf, type Spawned } from "./processes.js";

const { leaveMs, ...spawned } = JSON.parse(process.argv[2]!) as Spawned & { leaveMs: number };
// Before the wait: once a process in between is gone, nothing leads to what it started.
const tree = await treeOf(spawned);
await sleep(spawned.until + leaveMs - Date.now());
if (tree.length > 0) await endUnchanged(tree);

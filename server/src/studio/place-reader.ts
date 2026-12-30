import { readFileSync } from "node:fs";
import * as zlib from "node:zlib";

/** One instance of a place file, as Studio would open it. */
export interface Item {
	className: string;
	name: string;
	/** Undefined for a service. */
	parent?: Item;
	/** Each property's value in the file's own bytes, but for a reference, which is given as the item. Only the same class of the same writer compares. */
	properties: Map<string, string | Item | undefined>;
}

const HEADER_BYTES = 32;
const ZSTD = 0xfd2f_b528;

/** A block of LZ4: runs of plain bytes, each followed by a copy of earlier ones. */
function unpackLz4(from: Buffer, size: number): Buffer {
	const to = Buffer.allocUnsafe(size);
	let [read, written] = [0, 0];
	const lengthOf = (nibble: number) => {
		let length = nibble;
		if (nibble < 15) return length;
		for (let more = 255; more === 255; length += more) more = from[read++]!;
		return length;
	};
	while (read < from.length) {
		const token = from[read++]!;
		const plain = lengthOf(token >> 4);
		written += from.copy(to, written, read, (read += plain));
		if (read >= from.length) break;
		const back = from.readUInt16LE(read);
		read += 2;
		if (back === 0 || back > written) throw new Error("a chunk of it is damaged");
		// It may run into what it is just writing, which then repeats.
		for (let left = lengthOf(token & 15) + 4; left > 0; ) {
			const step = Math.min(left, back);
			to.copy(to, written, written - back, written - back + step);
			written += step;
			left -= step;
		}
	}
	if (written !== size) throw new Error("a chunk of it is damaged");
	return to;
}

function unpack(body: Buffer, size: number): Buffer {
	if (body.length < 4 || body.readUInt32LE() !== ZSTD) return unpackLz4(body, size);
	// Since Node 22.15.
	const { zstdDecompressSync } = zlib as { zstdDecompressSync?: (bytes: Buffer) => Buffer };
	if (!zstdDecompressSync) throw new Error("it is packed in a way that this Node can't unpack");
	return zstdDecompressSync(body);
}

class Reader {
	at = 0;
	constructor(readonly bytes: Buffer) {}

	take(length: number): Buffer {
		if (this.at + length > this.bytes.length) throw new Error("it ends too early");
		return this.bytes.subarray(this.at, (this.at += length));
	}
	byte = () => this.take(1)[0]!;
	size = () => this.take(4).readUInt32LE();
	string = () => this.take(this.size());

	/** `count` values of `width` bytes, written as all their first bytes, then all their second ones. */
	spread(count: number, width: number): Buffer[] {
		const all = this.take(count * width);
		const values = Buffer.allocUnsafe(count * width);
		for (let index = 0; index < count; index++) for (let byte = 0; byte < width; byte++) values[index * width + byte] = all[byte * count + index]!;
		return Array.from({ length: count }, (_, index) => values.subarray(index * width, (index + 1) * width));
	}

	numbers = (count: number) => this.spread(count, 4).map((bytes) => ((bytes.readUInt32BE() >>> 1) ^ -(bytes[3]! & 1)) | 0);

	/** Each is told by how far it is from the one before. */
	references(count: number): number[] {
		let last = 0;
		return this.numbers(count).map((step) => (last += step));
	}
}

type Column = (from: Reader, count: number) => Buffer[];
const each = (read: (from: Reader) => Buffer): Column => (from, count) => Array.from({ length: count }, () => read(from));
const plain = (width: number): Column => each((from) => from.take(width));
const joined = (...parts: Column[]): Column => (from, count) => {
	const all = parts.map((read) => read(from, count));
	return Array.from({ length: count }, (_, index) => Buffer.concat(all.map((column) => column[index]!)));
};
/** Several spread columns of one value, side by side. */
const columns = (many: number, width = 4): Column => joined(...Array.from({ length: many }, (): Column => (from, count) => from.spread(count, width)));
const listOf = (width: number): Column => each((from) => {
	const start = from.at;
	from.take(from.size() * width);
	return from.bytes.subarray(start, from.at);
});
const text: Column = each((from) => from.string());
const turns: Column = each((from) => {
	const turn = from.take(1);
	return turn[0] === 0 ? Buffer.concat([turn, from.take(36)]) : turn;
});
const frames = joined(turns, columns(3));

/** By the number a column's kind has in the file: https://dom.rojo.space/binary.html. References and shared strings are read apart. */
const KINDS: Readonly<Record<number, Column>> = {
	0x01: text, 0x02: plain(1), 0x03: columns(1), 0x04: columns(1), 0x05: plain(8),
	0x06: columns(2), 0x07: columns(4), 0x08: plain(24), 0x09: plain(1), 0x0a: plain(1),
	0x0b: columns(1), 0x0c: columns(3), 0x0d: columns(2), 0x0e: columns(3), 0x10: frames,
	0x12: columns(1), 0x14: plain(6), 0x15: listOf(12), 0x16: listOf(20), 0x17: plain(8),
	0x18: columns(4),
	0x19: each((from) => {
		const kind = from.take(1);
		return kind[0]! & 1 ? Buffer.concat([kind, from.take(kind[0]! & 2 ? 24 : 20)]) : kind;
	}),
	0x1a: columns(3, 1), 0x1b: columns(1, 8), 0x1d: text,
	0x1e: (from, count) => {
		from.byte();
		const values = frames(from, count);
		from.byte();
		return values.map((value) => Buffer.concat([value, from.take(1)]));
	},
	0x1f: columns(1, 16),
	0x20: each((from) => Buffer.concat([from.string(), from.take(3), from.string()])),
	0x21: columns(1, 8),
	0x22: (from, count) => {
		const kinds = from.spread(count, 4);
		const addresses = text(from, from.size());
		const objects = [...columns(1)(from, from.size()), ...columns(1)(from, from.size())];
		// 2 and 4 are what the numbers 1 and 2 are written as: an address, and an object.
		return kinds.map((kind) => Buffer.concat([kind, (kind[3] === 2 ? addresses.shift() : kind[3] === 4 ? objects.shift() : undefined) ?? Buffer.alloc(0)]));
	},
};
const REFERENCE = 0x13;
const SHARED_STRING = 0x1c;

/** The parts of a binary place or model, unpacked, and where each is in the file. */
export function* chunksOf(bytes: Buffer): Generator<{ name: string; chunk: Reader; from: number; to: number }> {
	const file = new Reader(bytes);
	if (file.take(HEADER_BYTES).toString("latin1", 0, 8) !== "<roblox!") throw new Error("it isn't a binary place or model");
	for (;;) {
		const from = file.at;
		const name = file.take(4).toString("latin1");
		const [packed, size] = [file.size(), file.size()];
		file.take(4);
		const body = file.take(packed || size);
		if (name === "END\0") return;
		yield { name, chunk: new Reader(packed === 0 ? body : unpack(body, size)), from, to: file.at };
	}
}

/** Every instance in a .rbxl, in no order to rely on. Throws for a file, or a kind of value, that it doesn't know. */
export function readPlace(path: string): Item[] {
	const classes = new Map<number, Item[]>();
	const items = new Map<number, Item>();
	const shared: string[] = [];
	const inOrder: Item[] = [];
	for (const { name, chunk } of chunksOf(readFileSync(path))) {
		if (name === "SSTR") {
			chunk.size();
			for (let left = chunk.size(); left > 0; left--) {
				chunk.take(16);
				shared.push(chunk.string().toString("latin1"));
			}
		} else if (name === "INST") {
			const id = chunk.size();
			const className = chunk.string().toString();
			chunk.byte();
			const count = chunk.size();
			classes.set(id, chunk.references(count).map((reference) => {
				const item: Item = { className, name: className, properties: new Map() };
				items.set(reference, item);
				return item;
			}));
		} else if (name === "PROP") {
			const owners = classes.get(chunk.size())!;
			const property = chunk.string().toString();
			const kind = chunk.byte();
			const count = owners.length;
			let values: (string | Item | undefined)[];
			if (kind === REFERENCE) values = chunk.references(count).map((reference) => items.get(reference));
			else if (kind === SHARED_STRING) values = chunk.spread(count, 4).map((bytes) => shared[bytes.readUInt32BE()]);
			else {
				const read = KINDS[kind];
				if (!read) throw new Error(`${owners[0]?.className}.${property} is of a kind (${kind}) that Tart can't read`);
				values = read(chunk, count).map((bytes) => bytes.toString("latin1"));
			}
			for (const [index, owner] of owners.entries()) owner.properties.set(property, values[index]);
			if (property === "Name") for (const owner of owners) owner.name = Buffer.from(owner.properties.get("Name") as string, "latin1").toString();
		} else if (name === "PRNT") {
			chunk.byte();
			const count = chunk.size();
			const [children, parents] = [chunk.references(count), chunk.references(count)];
			for (const [index, child] of children.entries()) {
				const item = items.get(child)!;
				item.parent = items.get(parents[index]!);
				inOrder.push(item);
			}
		}
	}
	return inOrder;
}

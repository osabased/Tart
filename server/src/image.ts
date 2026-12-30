import { deflateSync, inflateSync } from "node:zlib";

/**
 * Replays a Canvas recording into a PNG.
 *
 * The plugin already drew the same operations with EditableImage, so this is a second
 * implementation of the same few primitives rather than a conversion of a finished image — there
 * is no way to read an EditableImage's pixels out of Studio and across the socket cheaply, and a
 * recording is a few hundred bytes where a 1024x1024 image is four megabytes.
 *
 * No dependencies: zlib ships with Node, and the rest is a byte array.
 */

export interface DrawOp {
	kind: string;
	[key: string]: unknown;
}

export interface Recording {
	width: number;
	height: number;
	ops: DrawOp[];
	/** The image's real RGBA, base64. When present it wins over replaying `ops`. */
	pixels?: string;
}

const MAX_SIZE = 1024;

export class Surface {
	readonly pixels: Uint8ClampedArray<ArrayBufferLike>;

	/** `memory` holds the pixels, for one that threads share. */
	constructor(
		readonly width: number,
		readonly height: number,
		memory: ArrayBufferLike = new ArrayBuffer(width * height * 4),
	) {
		this.pixels = new Uint8ClampedArray(memory);
	}

	blend(x: number, y: number, r: number, g: number, b: number, alpha: number): void {
		if (x < 0 || y < 0 || x >= this.width || y >= this.height || alpha <= 0) return;

		const at = (y * this.width + x) * 4;
		const keep = 1 - alpha;
		const was = this.pixels;
		was[at] = (was[at] ?? 0) * keep + r * alpha;
		was[at + 1] = (was[at + 1] ?? 0) * keep + g * alpha;
		was[at + 2] = (was[at + 2] ?? 0) * keep + b * alpha;
		// Alpha accumulates rather than replacing, so drawing twice on transparent ground is opaque.
		const opacity = was[at + 3] ?? 0;
		was[at + 3] = opacity + (255 - opacity) * alpha;
	}

	/** A smaller copy, each pixel the average of those it covers. Clear pixels lend it none of their color. */
	shrunk(width: number, height: number): Surface {
		const small = new Surface(width, height);
		for (let y = 0; y < height; y++) {
			const top = Math.floor((y * this.height) / height);
			const bottom = Math.max(top + 1, Math.floor(((y + 1) * this.height) / height));
			for (let x = 0; x < width; x++) {
				const left = Math.floor((x * this.width) / width);
				const right = Math.max(left + 1, Math.floor(((x + 1) * this.width) / width));
				let [r, g, b, opacity] = [0, 0, 0, 0];
				for (let fromY = top; fromY < bottom; fromY++) {
					for (let from = (fromY * this.width + left) * 4, end = from + (right - left) * 4; from < end; from += 4) {
						const alpha = this.pixels[from + 3]!;
						r += this.pixels[from]! * alpha;
						g += this.pixels[from + 1]! * alpha;
						b += this.pixels[from + 2]! * alpha;
						opacity += alpha;
					}
				}
				if (opacity > 0) small.pixels.set([r / opacity, g / opacity, b / opacity, opacity / ((bottom - top) * (right - left))], (y * width + x) * 4);
			}
		}
		return small;
	}
}

function colorOf(op: DrawOp): [number, number, number] {
	const raw = Array.isArray(op.color) ? (op.color as number[]) : [0, 0, 0];
	return [(raw[0] ?? 0) * 255, (raw[1] ?? 0) * 255, (raw[2] ?? 0) * 255];
}

function alphaOf(op: DrawOp): number {
	return typeof op.alpha === "number" ? Math.min(Math.max(op.alpha, 0), 1) : 1;
}

function num(op: DrawOp, key: string): number {
	return typeof op[key] === "number" ? (op[key] as number) : 0;
}

/** How much of the pixel at `column,row` lies within `radius` of the point, 0..1, one pixel of feather. */
function coverage(distance: number, radius: number): number {
	return Math.min(Math.max(radius + 0.5 - distance, 0), 1);
}

/** The whole pixels of the surface in an area. What lies outside it can be any size, and visiting it would take as long. */
export function pixelsWithin({ width, height }: Surface, left: number, top: number, right: number, bottom: number): { left: number; top: number; right: number; bottom: number } {
	return {
		left: Math.max(0, Math.floor(left)),
		top: Math.max(0, Math.floor(top)),
		right: Math.min(width, Math.ceil(right)),
		bottom: Math.min(height, Math.ceil(bottom)),
	};
}

function fillRect(surface: Surface, x: number, y: number, w: number, h: number, op: DrawOp): void {
	const [r, g, b] = colorOf(op);
	const alpha = alphaOf(op);
	const right = x + w;
	const bottom = y + h;
	const area = pixelsWithin(surface, x, y, right, bottom);
	for (let row = area.top; row < area.bottom; row++) {
		const rowCover = Math.min(row + 1, bottom) - Math.max(row, y);
		for (let column = area.left; column < area.right; column++) {
			const columnCover = Math.min(column + 1, right) - Math.max(column, x);
			surface.blend(column, row, r, g, b, alpha * rowCover * columnCover);
		}
	}
}

function fillDisc(surface: Surface, cx: number, cy: number, radius: number, op: DrawOp): void {
	const [r, g, b] = colorOf(op);
	const alpha = alphaOf(op);
	const area = pixelsWithin(surface, cx - radius - 1, cy - radius - 1, cx + radius + 1, cy + radius + 1);
	for (let row = area.top; row < area.bottom; row++) {
		for (let column = area.left; column < area.right; column++) {
			const cover = coverage(Math.hypot(column + 0.5 - cx, row + 0.5 - cy), radius);
			if (cover > 0) surface.blend(column, row, r, g, b, alpha * cover);
		}
	}
}

/** A capsule: every pixel within thickness/2 of the segment, feathered at the edge. */
function strokeLine(surface: Surface, op: DrawOp): void {
	const [r, g, b] = colorOf(op);
	const alpha = alphaOf(op);
	const x1 = num(op, "x1");
	const y1 = num(op, "y1");
	const x2 = num(op, "x2");
	const y2 = num(op, "y2");
	const radius = Math.max(num(op, "thickness") || 1, 1) / 2;
	const dx = x2 - x1;
	const dy = y2 - y1;
	const lengthSquared = dx * dx + dy * dy || 1;

	const reach = radius + 1;
	const area = pixelsWithin(surface, Math.min(x1, x2) - reach, Math.min(y1, y2) - reach, Math.max(x1, x2) + reach, Math.max(y1, y2) + reach);
	for (let row = area.top; row < area.bottom; row++) {
		for (let column = area.left; column < area.right; column++) {
			const px = column + 0.5;
			const py = row + 0.5;
			const t = Math.min(Math.max(((px - x1) * dx + (py - y1) * dy) / lengthSquared, 0), 1);
			const cover = coverage(Math.hypot(px - (x1 + dx * t), py - (y1 + dy * t)), radius);
			if (cover > 0) surface.blend(column, row, r, g, b, alpha * cover);
		}
	}
}

export function rasterize(recording: Recording): Surface {
	const width = Math.min(Math.max(Math.round(recording.width), 1), MAX_SIZE);
	const height = Math.min(Math.max(Math.round(recording.height), 1), MAX_SIZE);
	const surface = new Surface(width, height);

	// The plugin sends the pixels it actually has when they fit the socket, so DrawImage and
	// WritePixelsBuffer work show up too. A size mismatch means a different image than claimed.
	if (typeof recording.pixels === "string") {
		const bytes = Buffer.from(recording.pixels, "base64");
		if (bytes.length === width * height * 4) {
			surface.pixels.set(bytes);
			return surface;
		}
	}

	for (const op of recording.ops ?? []) {
		switch (op.kind) {
			case "clear":
				fillRect(surface, 0, 0, width, height, op);
				break;
			case "rect":
				fillRect(surface, num(op, "x"), num(op, "y"), num(op, "w"), num(op, "h"), op);
				break;
			case "circle":
				fillDisc(surface, num(op, "x"), num(op, "y"), num(op, "r"), op);
				break;
			case "line":
				strokeLine(surface, op);
				break;
			// An unknown op is skipped rather than thrown: a newer plugin drawing something this
			// server doesn't know about should still produce most of the picture.
		}
	}
	return surface;
}

const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let index = 0; index < 256; index++) {
		let value = index;
		for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		table[index] = value;
	}
	return table;
})();

function crc32(data: Buffer): number {
	let crc = -1;
	for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
	return (crc ^ -1) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(body.length);
	const tagged = Buffer.concat([Buffer.from(type, "ascii"), body]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(tagged));
	return Buffer.concat([length, tagged, crc]);
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function encodePng(surface: Surface): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(surface.width, 0);
	header.writeUInt32BE(surface.height, 4);
	header[8] = 8; // bit depth
	header[9] = 6; // truecolour with alpha

	// Every scanline keeps filter type 0. Picking real filters would compress better and matters
	// not at all for a few hundred kilobytes written once.
	const stride = surface.width * 4;
	const raw = Buffer.alloc((stride + 1) * surface.height);
	for (let row = 0; row < surface.height; row++) {
		const at = row * (stride + 1);
		Buffer.from(surface.pixels.buffer, row * stride, stride).copy(raw, at + 1);
	}

	return Buffer.concat([
		SIGNATURE,
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** Width and height from the IHDR, or undefined when the bytes aren't a PNG. */
export function pngSize(png: Buffer): { width: number; height: number } | undefined {
	if (png.length < 24 || !png.subarray(0, 8).equals(SIGNATURE)) return undefined;
	return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** The size of the frame, which comes after segments that can be of any length. */
function jpegSize(jpeg: Buffer): { width: number; height: number } | undefined {
	if (jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8) return undefined;
	for (let at = 2; at + 9 <= jpeg.length && jpeg[at] === 0xff; ) {
		const marker = jpeg[at + 1]!;
		if (marker === 0xff) {
			at++;
			continue;
		}
		// C4, C8 and CC are tables, in the middle of the frames' own numbers.
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: jpeg.readUInt16BE(at + 5), width: jpeg.readUInt16BE(at + 7) };
		at += 2 + jpeg.readUInt16BE(at + 2);
	}
	return undefined;
}

/** Nothing when the bytes aren't what the extension says. */
export function pictureSize(bytes: Buffer, extension: string): { width: number; height: number } | undefined {
	if (extension === ".png") return pngSize(bytes);
	if (extension === ".jpg" || extension === ".jpeg") return jpegSize(bytes);
	// Its height is negative when the rows go down.
	if (extension === ".bmp") return bytes.length < 26 || bytes.toString("latin1", 0, 2) !== "BM" ? undefined : { width: bytes.readInt32LE(18), height: Math.abs(bytes.readInt32LE(22)) };
	return extension !== ".tga" || bytes.length < 18 ? undefined : { width: bytes.readUInt16LE(12), height: bytes.readUInt16LE(14) };
}

const PNG_COLOR_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** Undoes the filter of the row at `at` in place, whose bytes come after the one that names the filter. */
function unfilter(raw: Uint8Array, at: number, stride: number, channels: number): void {
	const filter = raw[at];
	const end = at + 1 + stride;
	// Above the first row counts as empty.
	const up = at > 0 ? stride + 1 : Infinity;
	// Each channel is on its own, which keeps the bytes before the next one at hand.
	for (let first = at + 1; first < at + 1 + channels; first++) {
		let a = 0;
		let c = 0;
		if (filter === 1) {
			for (let i = first; i < end; i += channels) raw[i] = a = (raw[i]! + a) & 255;
		} else if (filter === 2) {
			for (let i = first; i < end; i += channels) raw[i] = raw[i]! + (raw[i - up] ?? 0);
		} else if (filter === 3) {
			for (let i = first; i < end; i += channels) raw[i] = a = (raw[i]! + ((a + (raw[i - up] ?? 0)) >> 1)) & 255;
		} else if (filter === 4) {
			for (let i = first; i < end; i += channels) {
				const b = raw[i - up] ?? 0;
				const pa = Math.abs(b - c);
				const pb = Math.abs(a - c);
				const pc = Math.abs(a + b - 2 * c);
				raw[i] = a = (raw[i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
				c = b;
			}
		}
	}
}

/**
 * Decodes an 8-bit non-interlaced PNG into a Surface. Covers what encodePng and OpenPencil
 * write; palette, 16-bit and interlaced files return undefined rather than a wrong picture.
 */
export function decodePng(png: Buffer): Surface | undefined {
	const size = pngSize(png);
	if (!size) return undefined;
	const depth = png[24];
	const colorType = png[25] ?? -1;
	const channels = PNG_COLOR_CHANNELS[colorType];
	if (depth !== 8 || !channels || png[28] !== 0) return undefined;

	const idat: Buffer[] = [];
	for (let at = 8; at + 8 <= png.length; ) {
		const length = png.readUInt32BE(at);
		const type = png.toString("ascii", at + 4, at + 8);
		if (type === "IDAT") idat.push(png.subarray(at + 8, at + 8 + length));
		if (type === "IEND") break;
		at += 12 + length;
	}
	const raw = inflateSync(Buffer.concat(idat));
	const { width, height } = size;
	const stride = width * channels;
	const surface = new Surface(width, height);
	const out = surface.pixels;
	const grey = channels < 3;
	for (let row = 0, to = 0; row < height; row++) {
		const at = row * (stride + 1);
		unfilter(raw, at, stride, channels);
		for (let from = at + 1; from < at + 1 + stride; from += channels, to += 4) {
			out[to] = raw[from]!;
			out[to + 1] = raw[grey ? from : from + 1]!;
			out[to + 2] = raw[grey ? from : from + 2]!;
			out[to + 3] = channels === 4 ? raw[from + 3]! : channels === 2 ? raw[from + 1]! : 255;
		}
	}
	return surface;
}

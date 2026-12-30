/** The bytes of the first box with this name: each box is its size, its name and its content. */
function boxIn(bytes: Buffer, name: string): Buffer | undefined {
	for (let at = 0; at + 8 <= bytes.length; ) {
		let size = bytes.readUInt32BE(at);
		let head = 8;
		if (size === 1 && at + 16 <= bytes.length) {
			size = Number(bytes.readBigUInt64BE(at + 8));
			head = 16;
		} else if (size === 0) size = bytes.length - at;
		if (size < head) return undefined;
		if (bytes.toString("latin1", at + 4, at + 8) === name) return bytes.subarray(at + head, at + size);
		at += size;
	}
	return undefined;
}

/** How long the video plays, or undefined for a file that has no length and so doesn't play. */
export function mp4Seconds(bytes: Buffer): number | undefined {
	const movie = boxIn(bytes, "moov");
	const header = movie && boxIn(movie, "mvhd");
	if (!header) return undefined;
	const isLong = header[0] === 1;
	if (header.length < (isLong ? 32 : 20)) return undefined;
	const [scale, length] = isLong ? [header.readUInt32BE(20), Number(header.readBigUInt64BE(24))] : [header.readUInt32BE(12), header.readUInt32BE(16)];
	return scale > 0 ? length / scale : undefined;
}

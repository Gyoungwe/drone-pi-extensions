export const TAR_BLOCK_SIZE = 512;
const OCTAL_RE = /^[0-7]+$/;

export function readTarString(buf: Buffer, start: number, len: number): string {
	const slice = buf.subarray(start, start + len);
	const nul = slice.indexOf(0);
	return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8");
}

export function readTarNumber(buf: Buffer, start: number, len: number, allowBase256 = true): number {
	const first = buf[start] ?? 0;
	if (allowBase256 && (first & 0x80) !== 0) {
		if ((first & 0x40) !== 0) throw new Error("Negative tar base-256 numeric field");
		let val = first & 0x3f;
		for (let i = start + 1; i < start + len; i += 1) {
			val = val * 256 + (buf[i] ?? 0);
			if (!Number.isSafeInteger(val))
				throw new Error("Tar base-256 numeric field exceeds safe integer range");
		}
		return val;
	}
	const text = readTarString(buf, start, len).trim();
	if (!text) return 0;
	if (!OCTAL_RE.test(text)) throw new Error(`Invalid tar octal numeric field: ${text}`);
	const parsed = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid tar numeric field: ${text}`);
	return parsed;
}

export function isZeroTarBlock(tar: Buffer, offset: number): boolean {
	return tar.subarray(offset, offset + TAR_BLOCK_SIZE).every((b) => b === 0);
}

export function verifyTarHeaderChecksum(header: Buffer): boolean {
	if (header.length < TAR_BLOCK_SIZE) return false;
	const block = header.subarray(0, TAR_BLOCK_SIZE);
	const raw = readTarString(block, 148, 8).trim();
	if (!OCTAL_RE.test(raw)) return false;
	const checksum = block.reduce((sum, byte, index) => sum + (index < 148 || index >= 156 ? byte : 32), 0);
	return checksum === Number.parseInt(raw, 8);
}

export function nextTarBlockOffset(dataStart: number, size: number): number {
	return dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
}

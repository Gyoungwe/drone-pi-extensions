export const TAR_BLOCK_SIZE = 512;

export function readTarString(buf: Buffer, start: number, len: number): string {
	const slice = buf.subarray(start, start + len);
	const nul = slice.indexOf(0);
	return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8");
}

export function readTarNumber(buf: Buffer, start: number, len: number, allowBase256 = true): number {
	if (allowBase256 && ((buf[start] ?? 0) & 0x80) !== 0) {
		let val = 0;
		for (let i = start + 1; i < start + len; i += 1) val = val * 256 + (buf[i] ?? 0);
		return val;
	}
	const text = readTarString(buf, start, len).trim();
	if (!text) return 0;
	const parsed = Number.parseInt(text, 8);
	if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid tar numeric field: ${text}`);
	return parsed;
}

export function isZeroTarBlock(tar: Buffer, offset: number): boolean {
	return tar.subarray(offset, offset + TAR_BLOCK_SIZE).every((b) => b === 0);
}

export function verifyTarHeaderChecksum(header: Buffer): boolean {
	const checksum = header.reduce((sum, byte, index) => sum + (index < 148 || index >= 156 ? byte : 32), 0);
	return checksum === Number.parseInt(readTarString(header, 148, 8).trim(), 8);
}

export function nextTarBlockOffset(dataStart: number, size: number): number {
	return dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
}

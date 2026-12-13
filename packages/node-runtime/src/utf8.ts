export function boundedUtf8(text: string, maximum: number): string {
	const bytes = Buffer.from(text);
	if (bytes.length <= maximum) return text;
	let end = Math.max(0, Math.trunc(maximum));
	while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) end -= 1;
	return bytes.subarray(0, end).toString("utf8");
}

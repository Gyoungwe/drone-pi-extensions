export function isDisallowedControlOrInvisible(cp: number): boolean {
	if (cp <= 0x08 || cp === 0x0b || cp === 0x0c) return true;
	if (cp >= 0x0e && cp <= 0x1f) return true;
	if (cp >= 0x7f && cp <= 0x9f) return true;
	if (cp === 0x00ad || cp === 0x034f || cp === 0x061c || cp === 0x180e) return true;
	if (cp >= 0x200b && cp <= 0x200f) return true;
	if (cp >= 0x202a && cp <= 0x202e) return true;
	if (cp >= 0x2060 && cp <= 0x206f) return true;
	if (cp === 0xfeff || (cp >= 0xfff9 && cp <= 0xfffb)) return true;
	return cp >= 0xe0000 && cp <= 0xe007f;
}

export function stripControlAndInvisible(raw: string): string {
	let out = "";
	for (const ch of raw) {
		const cp = ch.codePointAt(0);
		if (cp !== undefined && !isDisallowedControlOrInvisible(cp)) out += ch;
	}
	return out;
}

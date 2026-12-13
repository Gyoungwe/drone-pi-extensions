export async function readLimitedText(
	response: Response,
	maxBytes: number,
	message: string,
	preserveBom = false,
) {
	const declared = Number(response.headers.get("content-length"));
	if (declared > maxBytes) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(message);
	}
	const decoder = new TextDecoder("utf-8", { ignoreBOM: preserveBom });
	const reader = response.body?.getReader();
	if (!reader) {
		const buf = await response.arrayBuffer();
		if (buf.byteLength > maxBytes) throw new Error(message);
		return decoder.decode(buf);
	}
	let total = 0;
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return text + decoder.decode();
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error(message);
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

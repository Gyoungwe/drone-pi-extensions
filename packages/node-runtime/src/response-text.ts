export async function readLimitedText(
	response: Response,
	maxBytes: number,
	message: string,
	preserveBom = false,
) {
	const declared = Number(response.headers.get("content-length"));
	if (declared > maxBytes) {
		await response.body?.cancel();
		throw new Error(message);
	}
	const reader = response.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder("utf-8", { ignoreBOM: preserveBom });
	let total = 0;
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return text + decoder.decode();
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new Error(message);
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

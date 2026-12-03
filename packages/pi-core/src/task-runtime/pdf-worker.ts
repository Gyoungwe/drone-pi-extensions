import { parentPort, workerData } from "node:worker_threads";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { WorkerMessageHandler } from "pdfjs-dist/legacy/build/pdf.worker.mjs";

// pdf.js is bundled into dist/pdf-worker.mjs, so plain Pi reads PDFs without a host-provided parser.
// pdf.js has no worker threads in Node; register its handler so it parses in this thread.
(globalThis as { pdfjsWorker?: { WorkerMessageHandler: unknown } }).pdfjsWorker = { WorkerMessageHandler };

const data: { bytes: Uint8Array; maxPages?: number } = workerData;
try {
	const loading = getDocument({
		data: new Uint8Array(data.bytes),
		useSystemFonts: false,
		disableFontFace: true,
		useWorkerFetch: false,
		stopAtErrors: true,
		verbosity: 0,
	});
	const doc = await loading.promise;
	const pages = Math.min(
		doc.numPages,
		Number.isInteger(data.maxPages) ? Math.max(1, Number(data.maxPages)) : 3,
	);
	let text = "";
	for (let page = 1; page <= pages; page++) {
		const content = await (await doc.getPage(page)).getTextContent();
		const pageText = content.items
			.map((item) => ("str" in item ? item.str : ""))
			.join(" ")
			.slice(0, 3e4);
		text += `[[page:${page}]]\n${pageText}\n`;
	}
	await loading.destroy();
	parentPort?.postMessage({ text, pages, partial: doc.numPages > pages });
} catch {
	parentPort?.postMessage({ error: "invalid, encrypted, unsupported or unavailable PDF parser" });
}

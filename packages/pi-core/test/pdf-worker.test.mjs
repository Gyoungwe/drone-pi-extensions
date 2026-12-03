import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";

/** A one-page PDF whose text layer says `text` (Helvetica, no external resources). */
function pdfWith(text) {
	const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
	];
	let body = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = body.length;
		body += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xref = body.length;
	body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
	body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(body, "latin1");
}

function extract(bytes) {
	const worker = new Worker(fileURLToPath(new URL("../dist/pdf-worker.mjs", import.meta.url)), {
		workerData: { bytes },
	});
	return new Promise((resolve, reject) => {
		worker.once("message", (message) => {
			void worker.terminate();
			resolve(message);
		});
		worker.once("error", reject);
	});
}

// The worker is the bundled dist file: plain Pi reads PDF text with pi-core's own pdf.js copy.
// `npm test` runs after `npm run build` in `npm run check`.
it("the bundled PDF worker extracts first-page text without a host parser", async () => {
	const result = await extract(pdfWith("Gut microbiota doi:10.1000/gut.2021.001"));
	expect(result).toMatchObject({ pages: 1, partial: false });
	expect(result.text).toContain("doi:10.1000/gut.2021.001");
	expect(await extract(Buffer.from("%PDF-1.4 not really"))).toHaveProperty("error");
});

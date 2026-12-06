import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { fetchOmicsGuarded } from "../src/bio/omics-url-guard.js";

describe("omics_fetch pinned HTTPS streaming", () => {
	it("streams pinned HTTPS responses without buffering entire body before returning", async () => {
		const lookupImpl = async () => [{ address: "93.184.216.34", family: 4 }];
		let stream: PassThrough | undefined;
		let seenAgent: unknown;
		const requestImpl = ((opts: RequestOptions, cb: (res: IncomingMessage) => void) => {
			seenAgent = opts.agent;
			const req = new PassThrough() as unknown as ReturnType<typeof import("node:https").request>;
			req.destroy = (() => req) as typeof req.destroy;
			queueMicrotask(() => {
				const res = new PassThrough() as unknown as IncomingMessage;
				stream = res as unknown as PassThrough;
				res.statusCode = 200;
				res.headers = { "content-type": "application/octet-stream" };
				cb(res);
				res.write("chunk-1-");
			});
			return req;
		}) as unknown as typeof import("node:https").request;

		const res = await fetchOmicsGuarded({
			url: "https://www.ebi.ac.uk/ena/portal/api/filereport?accession=SRR1",
			headers: { accept: "*/*" },
			fetchFn: globalThis.fetch,
			lookupImpl,
			requestImpl,
		});
		expect(seenAgent).toBe(false);
		stream?.end("chunk-2");
		expect(await res.text()).toBe("chunk-1-chunk-2");
	});

	it("handles 204 null-body status on pinned HTTPS responses", async () => {
		const lookupImpl = async () => [{ address: "93.184.216.34", family: 4 }];
		const emptyReq = ((_opts: RequestOptions, cb: (res: IncomingMessage) => void) => {
			const req = new PassThrough() as unknown as ReturnType<typeof import("node:https").request>;
			req.destroy = (() => req) as typeof req.destroy;
			queueMicrotask(() => {
				const res = new PassThrough() as unknown as IncomingMessage;
				res.statusCode = 204;
				res.headers = {};
				cb(res);
				res.end();
			});
			return req;
		}) as unknown as typeof import("node:https").request;

		const emptyRes = await fetchOmicsGuarded({
			url: "https://www.ebi.ac.uk/ena/portal/api/filereport?accession=SRR2",
			headers: { accept: "*/*" },
			fetchFn: globalThis.fetch,
			lookupImpl,
			requestImpl: emptyReq,
		});
		expect(emptyRes.status).toBe(204);
		expect(emptyRes.body).toBeNull();
	});
});

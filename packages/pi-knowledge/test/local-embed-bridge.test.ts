import { describe, expect, it } from "vitest";
import {
	embedTexts,
	LOCAL_EMBED_EVENT_TOPIC,
	resolveHostLocalEmbedder,
} from "../src/core/semantic-provider.js";

describe("pi-knowledge:local-embed/v1 host bridge", () => {
	it("resolves the host 384d local embedder over pi-knowledge:local-embed/v1 and embeds texts", async () => {
		const calls: Array<{ texts: string[]; role: string; model: string }> = [];
		const vector384 = Array.from({ length: 384 }, (_, idx) => (idx === 0 ? 1 : 0));
		const fakeEvents = {
			emit(channel: string, data: unknown) {
				if (channel !== LOCAL_EMBED_EVENT_TOPIC || !data || typeof data !== "object") return;
				const req = data as { v?: unknown; embedder?: unknown };
				if (req.v !== 1) return;
				req.embedder = async (texts: string[], options: { model: string; role: "query" | "passage" }) => {
					calls.push({ texts, role: options.role, model: options.model });
					return {
						vectors: texts.map(() => vector384),
						dimension: 384,
						model: "multilingual-e5-small",
					};
				};
			},
		};

		const embedder = resolveHostLocalEmbedder(fakeEvents);
		expect(typeof embedder).toBe("function");

		const out = await embedTexts({ enabled: true, provider: "local", dimension: 384 }, ["RNA-seq DESeq2"], {
			role: "query",
			localEmbedder: embedder,
		});
		expect(out.dimension).toBe(384);
		expect(out.model).toBe("multilingual-e5-small");
		expect(out.vectors).toHaveLength(1);
		expect(calls).toEqual([{ texts: ["RNA-seq DESeq2"], role: "query", model: "__local__" }]);
	});

	it("returns null gracefully when running standalone without a host listener", () => {
		const standaloneEvents = { emit: () => undefined };
		expect(resolveHostLocalEmbedder(standaloneEvents)).toBeNull();
		expect(resolveHostLocalEmbedder(undefined)).toBeNull();
	});
});

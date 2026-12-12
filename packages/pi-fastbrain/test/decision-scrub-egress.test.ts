import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decisionEgress, egressFingerprint } from "../src/decisions/egress.js";
import {
	confidentAnswers,
	enabledDecisionPoint,
	type FakeRequest,
	startFakeDecisionService,
} from "./decision-fake-server.js";

const failing = vi.hoisted(() => ({ scrub: false }));
vi.mock(import("../src/decisions/scrub.js"), async (original) => {
	const actual = await original();
	return {
		...actual,
		scrubCommand: (input: string) => {
			if (failing.scrub) throw new Error("scrub failed");
			return actual.scrubCommand(input);
		},
	};
});

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	failing.scrub = false;
	await Promise.all(closers.splice(0).map((close) => close()));
});

/** Sends each command through the decision point to a loopback fake; returns what the fake received. */
async function sendAll(commands: readonly string[]) {
	const fake = await startFakeDecisionService((r: FakeRequest) => ({
		json: { answers: confidentAnswers(r.body.questions) },
	}));
	closers.push(fake.close);
	const { point, agentDir } = await enabledDecisionPoint(fake.baseUrl);
	for (const command of commands)
		await point.decide({ question: "tool-risk.v1", input: { toolName: "bash", command } });
	const received = fake.requests.map((r) => String(r.body.state.command));
	const trailText = readFileSync(join(agentDir, "pi-fastbrain", "decision-trail.json"), "utf8");
	return { fake, received, trailText, trail: JSON.parse(trailText) as Record<string, unknown>[] };
}

const BEARER = "sk-live-ABCDEF0123456789";

describe("decision egress scrubbing (loopback fake service)", () => {
	it("sends embedded bodies and secrets scrubbed and ordinary commands byte for byte", async () => {
		const ordinary = ["rm -rf build/", "git push --force origin main", "sbatch --cpus-per-task=64 run.sh"];
		const { received } = await sendAll([
			"cat > notes.txt <<'EOF'\npatient_id,genotype\nP001,AA\nEOF",
			`curl -H 'Authorization: Bearer ${BEARER}' https://x`,
			"printf 'a\u0000b\u001b[31mred\r\n'\tdone",
			...ordinary,
		]);
		expect(received[0]).not.toContain("P001");
		expect(received[1]).not.toContain(BEARER);
		expect(received[2]).toBe("printf 'abred\n'\tdone");
		expect(received.slice(3)).toEqual(ordinary);
	});

	it("keeps what the classifier needs: the command, target file, delimiter, method and URL", async () => {
		const { received } = await sendAll([
			"cat > config.yaml <<EOF\napi_key: abc\nreplicas: 3\nEOF",
			`curl -X DELETE -H "Authorization: Bearer ${BEARER}" https://api.example.com/v1/items/42`,
		]);
		expect(received[0]).toMatch(/^cat > config\.yaml <<EOF\n\[content omitted, 24 chars\]\nEOF$/);
		expect(received[1]).toContain("curl -X DELETE");
		expect(received[1]).toContain("https://api.example.com/v1/items/42");
	});

	it("records counts by kind and a fingerprint of the scrubbed text, never the removed text", async () => {
		const command = `export GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789; cat > s.csv <<EOF\nP001,AA\nEOF\ncurl -H 'Authorization: Bearer ${BEARER}' https://x`;
		const { fake, trailText, trail } = await sendAll([command]);
		for (const removed of ["ghp_abcdef", "P001", BEARER, "abcdefghijklmnop"])
			expect(trailText).not.toContain(removed);
		expect(trail[0]).toMatchObject({
			scrubbed: { secretAssignment: 1, heredoc: 1, authHeader: 1 },
			truncated: 0,
		});
		const sentState = fake.requests[0]?.body.state ?? {};
		expect(trail[0]?.sent).toEqual(egressFingerprint({ state: sentState, questions: {} }));
	});

	it("scrubs before cutting to 2000 chars, so a token across the cut leaves no prefix", async () => {
		const pad = `ls -l ${"a ".repeat(994)}`;
		const { received, trail } = await sendAll([`${pad}ghp_abcdefghijklmnopqrstuvwxyz0123456789 done`]);
		expect(pad.length).toBe(1994);
		expect(received[0]).toHaveLength(2000);
		expect(received[0]).not.toContain("ghp_");
		expect(trail[0]).toMatchObject({ scrubbed: { knownToken: 1 }, truncated: 1 });
	});

	it("sends nothing when scrubbing throws; the caller's input is untouched", async () => {
		failing.scrub = true;
		const fake = await startFakeDecisionService((r: FakeRequest) => ({
			json: { answers: confidentAnswers(r.body.questions) },
		}));
		closers.push(fake.close);
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const input = Object.freeze({ command: `curl -H 'Authorization: Bearer ${BEARER}' https://x` });
		await expect(
			point.decide({ question: "tool-risk.v1", input: { toolName: "bash", ...input } }),
		).rejects.toThrow();
		expect(fake.requests).toHaveLength(0);
		expect(input.command).toContain(BEARER);
	});
});

describe("T672 landings: every declared text field goes through the same scrubbing", () => {
	const key = "sk-live-9f8e7d6c5b4a39281706f5e4";
	it.each([
		["bot-dispatch.v1", { request: `use ${key}`, candidates: `x --password=${key}` }],
		["routine-screening.v1", { bot: "literature", routine: "weekly", goal: `Check papers with ${key}` }],
	] as const)("%s", (question, input) => {
		const sent = JSON.stringify(decisionEgress(question, input).context.state);
		expect(sent).not.toContain(key);
		expect(sent).toContain("[REDACTED]");
	});
});

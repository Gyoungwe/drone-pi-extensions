import { expect, it } from "vitest";
import { classifyKnowledgeProposalTier, hasK1AutoFrontmatter } from "../src/core/wiki-tier.js";

it("P1-5 security adversarial: blocks YAML multiline scalar, duplicate key, broken quote, alias, comment, and body K3 bypasses", () => {
	const bypassAttempts = [
		"---\norigin: \"drone-auto'\n---\n# Human\n",
		'---\norigin: "drone-auto"\norigin: human\n---\n# Human\n',
		"---\n'Do not put\norigin: \"drone-auto\"\nin core wiki'\n---\n# Human\n",
		"---\nnotes: 'unclosed\norigin: \"drone-auto\"\n'\n---\n# Human\n",
		'---\nNot valid YAML\norigin: "drone-auto"\n---\n# Human\n',
		'---\n# origin: "drone-auto"\ntitle: Human\n---\n# Human\n',
		'---\nx: &a "drone-auto"\norigin: *a\n---\n# Human\n',
		'# Human\norigin: "drone-auto"\n',
	];
	for (const spoofed of bypassAttempts) {
		expect(hasK1AutoFrontmatter(spoofed), `hasK1AutoFrontmatter must reject ${JSON.stringify(spoofed)}`).toBe(
			false,
		);
		expect(
			classifyKnowledgeProposalTier({
				originalContent: spoofed,
				proposedContent: `${spoofed}\nAppended.\n`,
				path: "Wiki/human.md",
				project: "alpha",
			}),
			`K3 guard must block ${JSON.stringify(spoofed)}`,
		).toEqual({ tier: "K3", reason: "core-wiki-modify" });
	}
	expect(
		hasK1AutoFrontmatter('---\norigin: "drone-auto"\nstatus: "draft"\nproposal_id: ""\n---\n# D\n'),
	).toBe(false);
	expect(
		hasK1AutoFrontmatter("---\norigin: 'drone-auto'\nstatus: 'draft'\nproposal_id: ''\n---\n# D\n"),
	).toBe(false);
	expect(
		hasK1AutoFrontmatter('---\norigin: "drone-auto"\nstatus: "draft"\nproposal_id: "prop-42"\n---\n# D\n'),
	).toBe(true);
});

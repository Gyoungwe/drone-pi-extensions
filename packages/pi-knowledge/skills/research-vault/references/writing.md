# Writing, review and maintenance

All writes come from the full entry (`dist/index.mjs`). A read-only or bot session returns
evidence to its parent instead of writing.

## Wiki updates

1. Read the underlying evidence notes and the existing target page first.
2. Call `research_propose_wiki_update` with a Vault-relative `.md` target, a title, the
   proposed Markdown, a rationale and 1–12 distinct `source_paths` read this turn. Invented
   references and a Wiki-only evidence chain are rejected.
   - Shared knowledge: `Wiki/<page>.md`. Project-specific: `Projects/<project>/Wiki/<page>.md`.
     Keep scope and applicability conditions.
3. In `automatic` mode a new page, or a page last written by the agent, is applied at once
   with exact before/after history (`status=applied`). A page with human edits, or any page
   in `strict` mode, stays pending.
4. Pending candidates live outside the Vault and are not searchable knowledge.
   `research_wiki_review_status` lists or previews them; only the user's `/obsidian-review`
   applies, rejects or undoes (`/obsidian-review undo <id>`). A changed binding, target,
   source or preview invalidates an approval.
5. Limits: 24,000 characters per candidate, 12 sources, 100 pending candidates per Vault,
   24 hours before a candidate expires. Prefer small focused changes over truncating
   evidence.

Updates touch only the block between `<!-- pi-agent:managed:start -->` and
`<!-- pi-agent:managed:end -->`; the `Human review` section and all user text outside it
are preserved. Report separately whether the note was applied, a review record was kept,
and the index was updated. An approved candidate is still not scientifically verified.
History entries with `reviewMethod=model` and `humanReviewed=false` came from a retired
model review; never describe them as human-verified.

## Topic memory

`research_update_topic` and `research_archive_topic` change bounded topic metadata with an
explicit `expected_revision`. They never edit notes or evidence.

## Maintenance

Only when the user asks, or a status tool reports work pending:

- `research_knowledge_status`: real index coverage, changed files, pending reviews.
- `research_maintain_knowledge`: `reconcile` (inventory) or `refresh-navigation` (a bounded
  batch of deterministic navigation updates). It never calls a model or rewrites Wiki.
- `knowledge_health_check` → `knowledge_tidy_plan`: stage a tidy plan (frontmatter,
  encoding, link syntax, moves). Applying a plan is the user's decision in the host UI;
  plain Pi has no batch-move port, so moves stay suggestions.
- `knowledge_cloud_sync`: WebDAV `status`, `probe`, `initialize`, `preview`, then
  `pull`/`push` with the previews. It never deletes; overwriting a divergent note asks the
  user first and is refused without a UI.

Do not force a whole-Vault refresh after each write. Large attachments and notes over the
indexing limit are not silently treated as searched.

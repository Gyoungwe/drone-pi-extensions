# Evidence and answer publication

## Reading order

1. A session receives a bounded navigation packet (`Home.md`, `Wiki/Index.md`, the current
   project's context). Call `research_prepare_knowledge` when it is absent, outdated, or the
   binding changed.
2. Read a relevant linked Wiki page with `research_read_knowledge`, including its human
   review, limits, disputes and evidence links. If navigation has no usable topic, find Wiki
   pages with `research_search_knowledge` (`wiki_only=true`). Never create a page just to
   satisfy this order.
3. Search evidence with `research_search_knowledge` (shared knowledge plus the current
   project, one incremental index). `knowledge_search` is the plain search over the bound
   Vault.
4. Read the specific ranges you will cite. The first chunk of `research_read_knowledge`
   also returns outgoing links and backlinks.
5. Successful zero hits, partial indexing, oversized or unreadable files and a failed
   service are different outcomes; check `complete`, `coverage` and `problems` and say which
   one you saw.
6. Pending evidence and Wiki-review jobs (`research_knowledge_status`) mean new evidence may
   not be in the Wiki prose yet; follow the evidence.
7. A cached result is not the same as content still in context; reread when needed.
   `research_restore_evidence` recovers one evicted window once.

Topic memory (`research_topics`, `research_resume_topic`) helps you find where you left
off; sources must be reread this turn before claims.

## Automatic versus strict mode

- **automatic** (default): routine retrieval and answering need no approval. Missing
  citations, unread sources or incomplete coverage become visible reminders on the answer.
  Do not repeat tools only to clear reminders; disclose the limitation.
- **strict**: the final answer is held until the host verifies the current navigation, a
  successful complete evidence search, current Wiki reads when required, and every cited
  source version. Preflight the exact draft with `research_check_answer`; it reports the
  missing path or stale stage, so repair that instead of rerunning everything.

In both modes, a changed binding, invalid scope, cancellation, budget limits and unsafe
writes are hard stops.

## Citing

- Cite `[[Vault/relative/path]]` for notes actually read this turn, at most 12 distinct
  paths. Never invent citations.
- If the last successful search returned zero hits, say the answer is not based on
  matching Vault evidence; that is not proof that none exists.
- A passed check verifies retrieval and citation paths, not that the claim follows from
  the source.
- `research_task_status` reports observed tool facts, files and failures; it is not
  scientific validation.

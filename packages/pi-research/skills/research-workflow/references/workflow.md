# Research workflow: tools, evidence and review

Read this when a task goes beyond the fast path. Tool names below belong to the package in
brackets; a tool that is not loaded in this session is a limitation to report, not a
reason to improvise.

## 1. Local first

| Step | Tool | Package |
|---|---|---|
| Long-term memory | the memory index in the system prompt; `memory_save` (`read`) for one entry | pi-core |
| Knowledge Vault | see skill `research-vault` (`research_search_knowledge`, `research_read_knowledge`) | pi-knowledge |
| Local source folders | `research_search_sources` → `research_read_source` | pi-research |
| Zotero library | `research_zotero_status` first; saving needs the user's approval | pi-research |

Memory and topic notes are navigation, not evidence: reread the underlying source in this
session before relying on it.

## 2. Literature and web

Expand `literature-web`. The retrieval entry is `nature-academic-search` (CrossRef, PubMed,
arXiv, OpenAlex; works without API keys). It is not bundled: if it is not installed, say so,
point the user to Skills & Connections (Drone) or Pi's skill directory, and fall back to the
search tools this session has. Web search and fetch tools are
provided by pi-research once that domain is expanded; if none is loaded, say so. Prefer
primary sources (paper, official documentation, dataset record) over summaries.

## 3. Evidence rules

- Read before you cite. `research_answer_sources` needs at least two distinct sources read
  this session; keep each source's URI, path and SHA-256 read receipt in the answer.
- Search hits, abstracts and titles are discovery, not evidence.
- Zero hits or partial index coverage is not proof that nothing exists.
- `research_deposit_research_note` records a candidate, source-linked note; it never means
  the claim is scientifically verified.
- For tracked multi-step research, `research_loop` records the run and binds claims to the
  sources actually read.
- Report author-reported results separately from anything you measured; do not invent
  measurements.

## 4. Budget and stop

State the budget before deep research (for example 8 sources, 30 tool calls). Stop when
the question is answered with read evidence, the budget is spent, or two rounds add no new
source; then report what is still open.

## 5. Review before delivery

For a report, manuscript, figure or slide deck: if the session has a review bot or a
specialist reviewer (in Drone, delivering files waits for the review bot), hand the draft to
it. Otherwise expand the `writing-review` domain, self-review with its skills, fix or disclose
each finding, and state that the result was not independently reviewed. With a knowledge Vault in
`strict` review mode, also preflight the final draft with `research_check_answer`.
Delivery is a visible reply that links the files produced and lists failures.

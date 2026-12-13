# Evidence and answer publication

## Reading order

1. A session receives a bounded navigation packet (`Home.md`, `Wiki/Index.md`, the current
   project's context). Call `knowledge_status` (`action="prepare"`) when it is absent, outdated, or the
   binding changed.
2. Read a relevant linked Wiki page with `knowledge_read`, including its human
   review, limits, disputes and evidence links. If navigation has no usable topic, find Wiki
   pages with `knowledge_search` (`wiki_only=true`). Never create a page just to
   satisfy this order.
3. Search evidence with `knowledge_search` (shared knowledge plus the current
   project, one incremental index).
4. Read the specific ranges you will cite. The first chunk of `knowledge_read`
   also returns outgoing links and backlinks.
5. Successful zero hits, partial indexing, oversized or unreadable files and a failed
   service are different outcomes; check `complete`, `coverage` and `problems` and say which
   one you saw.
6. Pending evidence and Wiki-review jobs (`knowledge_status`) mean new evidence may
   not be in the Wiki prose yet; follow the evidence.
7. A cached result is not the same as content still in context; reread when needed.
   `knowledge_read` (`receipt_id`) recovers one evicted window once.

Topic memory (`knowledge_topic` `action="list" | "resume"`) helps you find where you left
off; sources must be reread this turn before claims.

## Automatic versus strict mode

- **automatic** (default): new or agent-authored Wiki pages save directly with history;
  human-edited pages stay pending for `/obsidian-review`.
- **strict**: Wiki proposals stay pending for `/obsidian-review`, and evidence search
  requires reading a current linked or discovered Wiki page first.

In both modes, a changed binding, invalid scope, cancellation, budget limits and unsafe
writes are hard stops.

## Citing

- Cite `[[Vault/relative/path]]` for notes actually read this turn, at most 12 distinct
  paths. Never invent citations.
- If the last successful search returned zero hits, say the answer is not based on
  matching Vault evidence; that is not proof that none exists.
- A read receipt verifies retrieval and citation paths, not that the claim follows from
  the source.

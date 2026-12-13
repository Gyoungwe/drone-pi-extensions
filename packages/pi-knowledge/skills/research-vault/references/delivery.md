# Specialists, explainers and literature

## Useful knowledge, not just archived files

A download is a source record. A read and interpreted paper or software note is reusable
knowledge. A reviewed Wiki page is a separate synthesis layer. Report these states
separately; an empty Wiki does not mean the Library is empty.

- **Paper:** explain the research question, main claims, methods, evidence and limits, with
  source links.
- **Software manual:** read the exact-version chapters for commands, options, defaults,
  input/output, installation, examples and errors. Keep the version and source link for
  each important command; mark missing chapters. Command examples go in fenced code blocks
  and do not authorize execution.
- **Performance:** keep author-reported numbers apart from your own. Run only
  user-authorized, bounded tests and record version, hardware, dataset, command and method.
  Without a real test write "not locally tested".

## Zotero versus the Vault

Zotero (pi-research: `research_zotero_status`, `research_zotero_save`,
`research_zotero_update`) owns PDFs, bibliographic identity and annotations. The Vault owns
interpreted notes, evidence and Wiki. Do not dump the Zotero library or PDF bytes into the
Vault.

## Specialists

`knowledge_delegate` sends bounded work to an isolated navigator, evidence curator,
Wiki editor or Show Me explainer, running on the session's model (or
`pi-knowledge.specialistModel`). Each child gets only its task and selected notes: no parent
history, shell, network, raw writes or further delegation. Results are compact, unverified
summaries; they do not count as your own reads, so read the originals you cite. Respect
`specialists.mode` and `subagentPolicy`; do not work around a disabled mode with generic
subagents. A Wiki delegation needs a target and parent-read sources.

## Show Me explainers

When the user asks to understand a paper or software, use the loaded `research-show-me`
skill (or a user-installed `show-me`) to write one focused explainer under the results root
after reading the sources. `knowledge_explainer` (`action="archive"`) files it under
`Library/Explainers/<topic-id>.md` with 1–12 evidence paths read this turn; it needs a host
explainer publisher, and plain Pi reports it as not configured. `knowledge_explainer` (`action="search"`)
finds earlier ones. Explainers are presentation only: never cite one instead of its sources.

## Finishing

End with a visible reply that links the explainer, saved notes and downloads, and lists
partial failures or missing chapters. A file write, progress card or pending Wiki candidate
is not the final reply.

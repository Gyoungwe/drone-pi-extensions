---
name: research-workflow
description: "默认科研工作方式：先查知识库和记忆，再检索文献或上网；结论带证据和来源；交付前审稿。Default method for scientific questions, literature, analysis and research write-ups."
# Transitional: the pre-T768 Drone router pins by alwaysWith; delete in T768e.
alwaysWith: research
metadata:
  pin: true
  domain: research-planning
---

# Research workflow

Answer research questions the research way by default. A simple or read-only question
takes the fast path: one local lookup, then answer. Deep research first states a budget
and a stop condition.

1. **Expand only the domain you need.** The capability directory lists the domains.
   Expand one with `capability_load({domains:[id]})`, or read the domain index file it
   names; do not search for the skills it lists.
   Which domain when: [references/domains.md](references/domains.md).
2. **Local first.** Check the memory index in the prompt and the knowledge Vault
   (skill `research-vault`), then local source folders, before going outside.
3. **Then literature and web.** Expand `literature-web`. Use skill
   `nature-academic-search` if installed; if not, say the retrieval entry skill is not
   installed (install it from Skills & Connections or Pi's skill directory) and use the
   search or web tools this session has.
4. **Evidence with every conclusion.** Cite only sources read this session (Vault
   path, DOI/URL or read receipt). Separate observation, author claim and inference;
   name what is missing. A missing tool is a stated limit, never an invented result.
5. **Review before delivery.** Hand reports, manuscripts and figures to the session's
   review bot or reviewer if there is one. Otherwise expand the `writing-review` domain,
   self-review with its skills and state "not independently reviewed".

Tools, evidence, review: [references/workflow.md](references/workflow.md).

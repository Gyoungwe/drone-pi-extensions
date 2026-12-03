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

Answer research questions the research way by default. A simple factual or read-only
question takes the fast path: one local lookup, then answer. Deep research needs a stated
budget (sources, tool calls) and a stop condition before it starts.

1. **Expand only the domain you need.** The capability directory lists the domains.
   Expand one with `capability_load({domains:[id]})`, or read the domain index file it
   names; skills listed there are already located, do not search for them.
   Which domain when: [references/domains.md](references/domains.md).
2. **Local first.** Check the memory index in the prompt and the knowledge Vault
   (skill `research-vault`), then local source folders, before going outside.
3. **Then literature and web.** Expand `literature-web`; use the retrieval entry skill
   `nature-academic-search` or the web tools that domain activates.
4. **Evidence with every conclusion.** Cite only sources read in this session (Vault
   path, DOI/URL or read receipt). Separate observation, author claim and your
   inference; name what is missing. An unavailable tool is a stated limitation, never
   an invented result.
5. **Review before delivery.** Reports, manuscripts and figures get a review pass from
   `writing-review`; fix or disclose each finding.

Tool order, evidence and review rules: [references/workflow.md](references/workflow.md).

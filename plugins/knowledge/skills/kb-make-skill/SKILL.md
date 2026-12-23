---
name: kb-make-skill
description: Turn a repeated workflow, such as testing, releasing, or deploying, into a reusable skill draft for the ELO Knowledge Base. Use when asked to "make this workflow a skill" or 「把这个流程做成 skill」.
---

# Turn a Workflow into a Skill

The user approves skill drafts in the ELO Knowledge Base before they enter the knowledge layer.

1. If `kb_search_knowledge` is available, check for the same workflow with `kind: "skill"`. Tell the user if a matching skill already exists.
2. Write in the user's conversation language. Cover when to use the skill, prerequisites, steps in order with commands, how to verify success, and common problems. Use placeholders for values that change, such as paths, versions, hosts, and IDs, and explain where to get them. Omit passwords and tokens.
3. Call `kb_propose_entry` with `kind: "skill"`, a lowercase, hyphenated `name` such as `run-full-tests`, and a one-line `title` stating when to use the skill. Pass the Markdown body of `SKILL.md` without its frontmatter in `body`. Include `sources` (session IDs) when known.
4. On the local ELO host, you can provide just `kind: "skill"` and `sessionId` to draft from the session's commands. Remote submissions require restricted write access, `title`, and `body`. For remote submissions, use source session IDs from the connected host.
5. Tell the user the result and point them to Pending Review in the Knowledge Base.

Use `kb-distill` to record a lesson from a specific troubleshooting session.

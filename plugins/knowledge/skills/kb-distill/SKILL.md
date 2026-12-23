---
name: kb-distill
description: Turn a verified solution and its pitfalls into a lesson draft for review in the ELO Knowledge Base. Use when asked to "save this lesson," "write down what worked," or 「把这个记下来」「提炼一下经验」.
---

# Distill a Lesson

The user approves lesson drafts in the ELO Knowledge Base before they enter the knowledge layer.

1. If `kb_search_knowledge` is available, search for the topic with `kind: "experience"`. If a matching lesson exists and `kb_read_entry` is available, read the full entry, merge the new evidence into a complete revision, and submit it with the existing entry's `id`.
2. Write a Markdown note in the user's conversation language. Cover the problem, prerequisites, steps in order with key commands, errors and their root causes or workarounds, and how you verified success.
3. Include only work performed and verified in this session. Replace passwords, tokens, and private keys in commands with placeholders.
4. Call `kb_propose_entry` with `kind: "experience"`, a one-line `title`, and `body`. Include `project` (a Git remote identifier such as `github.com/owner/repo`) and `sources` (session IDs) when known. For an update, include the existing entry's `id`.
5. Tell the user the result and point them to Pending Review in the Knowledge Base.

To draft from another session on the local ELO host, pass `kind: "experience"` and `sessionId`. Remote submissions require restricted write access, `title`, and `body`. For remote submissions, use source session IDs from the connected host.

Use `kb-make-skill` for a workflow that can be run repeatedly.

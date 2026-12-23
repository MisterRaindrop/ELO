---
name: kb-handover
description: Save a handover in the ELO Knowledge Base so another agent or session can continue the work. Use when asked to "hand this over," "write a handover," or 「交接一下」「写个交接」.
---

# Hand Over Work

1. Write a Markdown document in the user's conversation language. Include these sections:
   - **Goal**. State the intended outcome.
   - **Current state**. Record completed work, the branch, directory, or host, and what you verified.
   - **Remaining work**. List open tasks by priority with a concrete next action for each.
   - **Constraints and pitfalls**. Record known failures, ownership boundaries, and user instructions.
   - **References**. Include relevant file paths, commands, session IDs, and knowledge entry IDs.
2. Omit passwords, tokens, and private keys.
3. Call `kb_save_document` with a filename such as `handover-<topic>-<YYYY-MM-DD>.md` in `name`, and the full document in `content`. Include the current `sessionId` when known.
4. Give the user the document ID. The receiving session can pass it to `kb_get_document`.

Remote handovers are scoped to the connected host and require restricted write access to save. If the document ID is unknown, use `kb_list_documents` with `origin: "saved"` when available, then read the chosen document by ID.

---
name: kb-summary
description: Generate a daily, weekly, or custom-period work report and save it to the ELO Knowledge Base. Use when asked to "summarize today's work," "summarize this week," or 「总结一下今天／这周／最近 N 天做了什么」.
---

# Summarize Work

This skill runs on the local ELO host. The Knowledge Base generates the report from session summaries across collected hosts and saves it directly to the knowledge layer.

1. Confirm the time range if the user has not specified one. Use local midnight to the next local midnight for "today," Monday at midnight to the following Monday at midnight for "this week," and midnight N−1 days ago to tomorrow at midnight for "the last N days."
2. Call `kb_generate_report` with `from` and `to` as Unix timestamps in milliseconds. The range excludes `to`.
3. Show the saved report as returned. Give its Knowledge Base path and write any accompanying summary in the user's conversation language.
4. If there are no session summaries for the range, tell the user. Suggest a different range if appropriate.

For a summary without saving a report, use `kb_list_sessions` with the same date range and summarize the results in the user's conversation language.

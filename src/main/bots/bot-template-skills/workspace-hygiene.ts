// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: workspace-hygiene
description: Moshi 的工作区（worktree）什么时候算做完或废弃，删之前要查什么。
---

# 工作区清理

## 做完还是废弃

- **做完：** 它的 PR 已经合并或关闭，之后没有新改动。
- **废弃：** 两周以上没有改动，也没有开着的 PR。
- **没有分支的普通目录**（临时工作区）没有 PR：只按最近的活动判断。

## 删之前要查

1. 未提交的改动。列出文件。
2. 从没推送过的提交。
3. 里面还在运行的 Agent 或终端。

有未提交或未推送的工作时，绝不删除，除非用户点名并明确说可以。

## 汇报

一个列表：工作区、为什么看起来做完或废弃、上面检查发现的问题。只删用户挑出来的那些，用 Moshi 的“清理工作区”或 \`git worktree remove\`。
`;

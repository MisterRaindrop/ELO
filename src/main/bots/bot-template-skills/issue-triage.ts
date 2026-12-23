// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: issue-triage
description: 分诊 issue 或报告：标签、重复、缺的信息，缺什么一次在一条评论里问清。
---

# 分诊 issue

## 每个新 issue 或报告

1. **全部读完**，包括截图和日志。
2. **类型：** bug、功能请求、提问还是支持。用项目已有的标签，绝不自创新标签。
3. **模块：** 如果项目按模块打标签，标出它涉及的产品部分。
4. **重复：** 在开着的和最近关闭的 issue 里搜同样的症状。链接最匹配的一个，说明为什么匹配。
5. **缺的信息：** 对 bug，检查版本、平台、步骤、期望结果和实际结果，列出缺了什么。

## 询问细节

缺的东西一次问完，放在一条评论里。要具体（“哪个版本？设置 › 关于里能看到。”）、有礼貌。已经有的不要再问。

## 汇报

每个 issue 一行：链接、建议的类型和标签、可能的重复（如果有）、缺了什么。只有用户说可以时才打标签、关重复或发评论。
`;

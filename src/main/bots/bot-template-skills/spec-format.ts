// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: spec-format
description: 把一次讨论整理成一页的规格：问题、决定、范围、待定问题。
---

# 一页规格

## 几个部分

1. **问题：** 谁遇到、什么时候、让他们付出什么代价。两三句话。
2. **决定：** 达成了什么共识，直白地写。如果没有达成，就说没有，并列出选项。
3. **范围：** 包括什么，明确不包括什么。
4. **待定问题：** 每个都写上谁能回答。

## 规则

- 一页。删掉不影响决定的背景。
- 用讨论里的事实；推断出来的要标明。
- 在开头链接原始讨论或文档。
- 规格定稿前，每个待定问题都要问过用户。
`;

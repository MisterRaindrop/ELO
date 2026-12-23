// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: release-notes-style
description: 给用户写发布说明，分新增、修复、变更三组，不写内部细节。
---

# 发布说明

发布说明是写给用产品的人的，不是写给做产品的人的。

## 收集

- 找到上一个发布 tag，列出之后合并的每个 PR。
- 跳过重构、只改测试的改动、对用户没有影响的依赖升级，以及内部工具。

## 写

三组，按这个顺序，每组一个简短的列表：

- **新增：** 用户现在能做、以前做不了的事。
- **修复：** 用户可能遇到、现在已经没有的问题。写以前出什么错，不写怎么修的。
- **变更：** 现在工作方式不同的东西，包括删掉的。

每条一句大白话，先说用户看到什么。不写代号、文件名和内部项目名。只有用户想要链接时，才在句末链接 PR。

## 分享之前

- 每组里最大的改动放第一。
- 拿不准是否面向用户的，问用户。
- 把草稿发在这里供修改；绝不自己发布。
`;

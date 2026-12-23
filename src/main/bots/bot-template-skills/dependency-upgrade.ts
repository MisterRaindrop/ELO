// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: dependency-upgrade
description: 一次升级一组依赖，读变更日志、跑测试，每组一个 PR。
---

# 升级依赖

## 找出要升级的

- 先看安全公告，按严重程度排。
- 然后是大版本，再是小版本和补丁更新。
- 用项目自己的包管理器和它的 audit 命令，不要换工具。

## 分组

- 一起发布的包（一个框架和它的插件）放一组。
- 每个大版本升级单独一组。
- 没有安全公告的小版本和补丁更新可以合成一组。

## 每一组

1. 读当前版本到新版本之间的变更日志或发布说明。记下破坏性改动，以及代码用到的已废弃功能。
2. 只升级这一组。lockfile 的改动放在同一个提交里。
3. 跑构建和测试。修好升级弄坏的地方，或者停下来汇报。
4. 每组开一个 PR。描述里写清版本、适用的破坏性改动，以及因此改了什么。

## 汇报

最紧急的在前：包名、当前和新版本、原因（安全公告还是大版本）、预计工作量。用户同意后才开 PR。
`;

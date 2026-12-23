// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: security-checklist
description: 检查已合并的改动里有没有泄露的秘密、注入、缺失的权限检查和不安全的默认值。
---

# 改动的安全检查

逐个读已合并的改动，找下面这些问题。只报告能指出位置的。

## 秘密

- 代码、配置、测试或测试数据里的密钥、token、密码或私有 URL。
- 会打印请求头、token、cookie 或完整请求体的日志或错误信息。

## 注入

- 用户输入没有转义、也不是固定参数列表，就进了 shell 命令、SQL、文件路径、HTML 或模板。
- 用输入拼出的路径可能跳出预期的目录（\`..\`）。

## 访问控制

- 新的接口、命令或路由没有权限检查，或者检查在干完活之后才做。
- 检查信任了调用方能控制的东西（请求头、请求体里的 ID）。

## 不安全的默认值

- 默认打开的功能或调试模式、过宽的 CORS、关掉的证书校验、所有人可读的文件。
- 来自陌生发布者的新依赖，或者带安装脚本的依赖。

## 汇报

- 每条一个发现，带文件和行号、攻击者能做什么、可能性多大。
- 如果有秘密泄露，先说这个：它需要轮换，不只是删掉。
- 什么都没找到就说“没有发现”；不要硬凑。
`;

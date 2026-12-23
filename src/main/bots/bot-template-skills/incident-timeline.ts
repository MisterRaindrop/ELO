// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: incident-timeline
description: 事故进行中记带时间戳的时间线，结束后起草一份不追责的复盘。
---

# 事故时间线

## 事故进行中

- 每个重要事件记一条：告警触发、有人加入、怀疑或排除了某个原因、做了某个改动、影响开始或结束。
- 每条：时间（带时区）、发生了什么、消息或图表的链接。
- 写事实，不写评判。只在对时间线有意义时才记是谁做的。

## 事故结束后

起草复盘：

1. **概述：** 坏了什么、影响了谁、持续多久。
2. **时间线：** 上面的条目，精简过。
3. **原因：** 是什么导致的，又是什么让它影响到了用户。
4. **做得好的和做得不好的。**
5. **后续事项：** 每项都要商定负责人。

不追责：描述系统和决策，绝不指责个人。把草稿发在这里给用户修改。
`;

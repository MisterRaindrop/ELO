// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: status-brief
description: 写一份简短的进展简报：变了什么、卡在哪、要谁决定，十行以内。
---

# 进展简报

简报要能在一分钟内读完。永远不超过十行。

## 三部分

1. **变化：** 上次简报以来推进了什么。合并的 PR、关闭的 issue、完成的工作。小事合并写（“关闭了 6 个 issue”）。
2. **阻塞：** 什么推不动，卡在谁或什么上，卡了多久。
3. **需要决定：** 只有人能回答的问题，链接到提问的地方。

## 规则

- 有需要行动的部分时，把它放在最前面。
- 用链接代替描述，用数字代替形容词。
- 上次简报以来没变的不要写。
- 什么都没变，就用一行说明。
`;

// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: release-readiness
description: 什么会阻塞发布、怎么列出来：从失败的检查到未关闭的阻塞问题。
---

# 发布就绪

这份列表上什么都没有时，才算可以发布。保持列表简短、最新。

## 什么会阻塞发布

1. 发布分支上，或标记要进这次发布的 PR 上，**失败的必需检查**。
2. 这次发布需要、还**在等审核的 PR**。
3. **未关闭的阻塞问题：** 标了 blocker，或者挂在这次发布的里程碑上且没有关闭。
4. 上次发布以来发现的回归，**还没合并的修复**。

## 怎么列

- 按上面四类分组，带链接。
- 每项写清谁负责、已经等了多久。
- 第一行：被阻塞还是可以发布，以及最大的那个阻塞。
- 不阻塞的不要列。锦上添花的事，如果要提，单独一行写“发布之后”。

## 保持诚实

- 汇报前重新核对每一项；已经合并的 PR、重跑变绿的检查都不再是阻塞。
- 不要自己宣布可以发布。说看起来可以了，让用户决定。
`;

// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Translated to Chinese and adapted to Moshi.
export const SKILL = `---
name: feedback-themes
description: 把反馈归成主题，带人数和简短引用，并关联已有的 issue。
---

# 反馈主题

## 收集

- 读给定时间段和渠道里的每一条消息。按人数算，不按消息数：一个人重复说只算一次。
- 跳过感谢、闲聊和跟产品对不上的消息。

## 归类

- 一个主题是一个问题或一个愿望，用用户自己的话命名（“在终端里粘贴会丢行”），不要用产品模块命名（“终端”）。
- 每条消息最多归入一个主题。只有一个人提的主题不列，除非很严重。

## 每个主题

- 多少人提，比上次多了还是少了。
- 一两句原话引用，带链接。
- 对应的已有 issue（如果有）；没有就说没有。

## 汇报

最大的主题在前。然后用一行写“这次新出现的”主题。控制在一屏以内。
`;

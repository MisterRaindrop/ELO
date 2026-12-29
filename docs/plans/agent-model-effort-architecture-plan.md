# ELO 会话模型与思考深度（Model & Effort）架构重构方案（v2 · 定稿）

> **版本说明**：本版基于 **Codex（`gpt-6.2-sol`，`max`）** 与 **Claude（`opus`，`max`）** 对 v1 方案的独立源码级对抗评审，并结合对本机 `agy 1.6.4`（CLI / Headless / ACP）与 `codex 0.180.0` 的实测验证收敛重构。  
> **基线提交**：`f267b0a`  
> **核心变化（v1 → v2）**：
> 1. 砍掉所有过度工程化设计（5 个冗余目录字段收敛为 1 个 `variants` 映射；取消 `settings.json` 探测、取消重复 ACP 队列、取消 `cliArgs`/`acpOps` 通用大对象、暂不动 SQLite schema 与 Codex 传参标志）；
> 2. 补齐双模型共同揪出的 6 类致命坑（Auto 重连固化、切家族 ID 导致 Daily Chat/Floating/iOS 跨供应商静默跳回 Codex、Bot 对话历史 `'auto'` 继承语义被误破、ACP 同模型切回 Auto 不重置、Bot ACP Worker 能力错落到 Codex、Codex 顶层命令拒绝 `--effort`）；
> 3. 调整为 **4 个独立可安全合入的 PR 阶段**：先用零 ID 破坏的启动守卫立即止血，再修 ACP/Chat 状态机，再把「家族目录 + 全量查找函数 + 同供应商兜底」原子合入，最后收口 Handoff / iOS / TS-Rust 一致性。

---

## 1. 问题根因与实测真值

### 1.1 触发场景
桌面端「新建会话」选择 `Antigravity` + `Gemini Neon (XHigh)` 启动终端时，出现：

```text
⚠ Warning
  ⎿  --model gemini-4-neon-xhigh conflicts with --effort=high. Using "Gemini Neon (XHigh)"
     instead.
```

同一套输入 `{ agent: "antigravity", model: "gemini-4-neon-xhigh", effort: "high" }` 在当前代码库的 4 条执行路径中表现出 4 种分裂故障：

| 链路 | 代码位置 | 实际故障形态 |
|---|---|---|
| 终端启动 | `src/main/sessions/agent-launch.ts:393-402` | 同时发射 `--model gemini-4-neon-xhigh --effort high`，TUI 报 Warning |
| Headless（Bot Brain / Daily Chat） | `src/main/executions/AntigravityBrain.ts:78-82`、`src/main/daily-chat/adapters/headless-cli-adapter.ts:160-165` | **RC=1 硬失败**；且 `AntigravityBrain.test.ts:93-96` 反而把 `--model gemini-4-neon-high --effort xhigh` 写死为正确预期 |
| Structured Chat（ACP） | `src/main/structured-chat/acp-chat.ts:1079-1084, 1191-1243` | 先写 `model=gemini-4-neon-xhigh`（生效为 Neon+XHigh），再写 `thought_level=high` → **静默降级为 High** |
| Bot ACP Worker | `src/main/agents/acp-backend.ts:221-229`、`src/main/executions/BotSupervisor.ts:2982-2984` | 本地校验 `configOptions` 只含基础名 `gemini-4-neon`，传入 `gemini-4-neon-xhigh` **直接抛「没有可用的模型」**；且 `backend.id.startsWith("acp:")` 永远不命中，能力错落为 Codex |

### 1.2 本机实测真值（`agy 1.6.4`、`codex 0.180.0`）

| 探测项 | 实测结果 | 架构裁决依据 |
|---|---|---|
| `agy models`（stdout TSV） | 23 行展平变体 ID（`gemini-4-neon-{high,xhigh,medium,low}`、`gemini-4-carbon-{medium,high,low}`、`gemini-helium-*`、`gemini-4-hydrogen-*`、`gemini-pro-orchestrator*`、`claude-{opus,sonnet}-5-5-{low,medium,high}`） | 变体 ID 已内嵌思考档位；`agy models --output-format json` 不存在（RC=1） |
| `agy --model gemini-4-neon --effort xhigh` | RC=0（`available: ["low","medium","high","xhigh"]`） | 基础家族 ID + `--effort` 合法 |
| `agy --model gemini-4-neon`（无 `--effort`） | RC=0（使用模型默认 `high`） | 基础家族 ID 单独传参合法 |
| `agy --model gemini-4-neon-xhigh`（无 `--effort`） | RC=0（生效 `xhigh`） | 变体 ID 单独传参合法 |
| `agy --model gemini-4-neon-xhigh --effort high` | TUI Warning；Headless `-p` **RC=1 硬失败** | 变体 ID 与不同 `--effort` 互斥 |
| `agy --model gemini-pro-orchestrator-neon --effort high` | **RC=1 硬失败**（`--effort is not supported for model`） | 固定预算模型严禁传 `--effort` |
| `agy --effort low`（不传 `--model`） | RC=0（即使 `settings.json` 存了 `"Gemini Neon (XHigh)"` 也覆盖生效为 `low`） | 无 `--model` 时透传 `--effort` 合法（保留 `AntigravityBrain.test.ts:125-129` 行为） |
| `agy acp` `session/new` & `set_config_option` | `configOptions` 返回基础家族名 + 动态 `thought_level`；传入 `gemini-4-neon-xhigh` 被归一为 `gemini-4-neon + xhigh`；**重发相同模型不会重置 `thought_level`**（仍为 `xhigh`），切不同模型会重置为目标模型默认值 | ACP 同模型切回 `Auto` 不能靠“不写”或“重发同模型”，必须写回进入该模型时观察到的初始默认档位 |
| `codex 0.180.0` | `codex`、`codex resume`、`codex app-server` 均**拒绝** `--effort`；仅 `codex exec` / `codex review` 支持 `--effort`；本地缓存模型已支持 `max`（及 `ultra`） | **严禁**把终端/`app-server` 切到 `--effort`，统一保留 `-c model_reasoning_effort=...`；放开 Codex `max` 无需改 SQLite |

---

## 2. 双模型对抗评审裁决总表（v1 → v2）

| 议题 | Codex（`max`）意见 | Claude（`opus`/`max`）意见 | v2 最终架构裁决 |
|---|---|---|---|
| **Q1：Antigravity CLI 传参形式** | 有目录变体时优先发精确变体 ID（不带 `--effort`），兼容老版 `agy`；无变体时发家族 + `--effort` | 发家族 + `--effort`，老变体原样发且不带 `--effort`；匹配 ACP 且面向未来 | **融合最优**：持久层与 UI 统一存规范家族 ID + effort；历史变体 ID 原样发且省略 `--effort`；家族 + 显式 effort 时，若目标目录显式提供了 `variants[effort]` 则发 `--model <variant>`（无 `--effort`，兼容旧版且零冲突），否则（未来无变体新版 / SSH 无本地映射）发 `--model <family> --effort <level>`；家族 + `auto` 发 `--model <family>` |
| **Q2：`agy` 默认模型 `""` 与 SSH** | 禁止读本地 `settings.json`；默认行隐藏 effort 选择器，不拿 Mac 目录裁剪远程 SSH | 同左；且保留已保存的 `model=""` + `effort` 可见并允许清除/透传，不静默降级 | **完全采纳**：删除 `settings.json` 读取；Antigravity 默认行（`id: ""`）新选时不提供 effort 列表（已有历史值时显示并允许切回自动）；CLI 无 model 时仍透传合法 effort；绝不用本机目录拦截远程 SSH 启动 |
| **Q3：`agy models` 分组规则** | 至少 2 个一致兄弟档位才聚合，避免单行误拆 | 必须 ID 后缀与 Label 括号档位双一致；单行可按双一致判 | **严格交集**：仅当**同时满足**① ID 匹配 `-(low|medium|high|xhigh|max)$`、② Label 匹配一致的 `(Low|Medium|High|XHigh|Extra|Max)`、③ 同一家族拥有 **≥2 个不重复档位** 且无字面基础行冲突时才聚合为家族行；单行模型保持原 ID 与 `supportedEfforts: []`，杜绝误猜不存在的基础 ID |
| **Q4：Codex 传参与枚举扩展** | 保留终端/app-server `-c`；放开 `max`；`ultra`/`persistent` 不入库，无需改 SQLite | 全部保持 `-c`；放开 `max`；统一 ~14 处硬编码枚举常量；无需改 SQLite | **完全采纳**：全链路保持 `-c model_reasoning_effort=...`；在 `agent-catalog.ts:95` 放开 Codex `max`；收拢全仓重复的 effort 常量为单一定义；`ultra`/`persistent` 暂不入持久枚举，目录解析继续过滤未知 token；**不改 SQLite schema** |
| **Q5：三态语义与 Wire 协议** | 保留标量字段；区分一次性请求与存量 Bot `'auto'` 继承语义 | 一次性请求：`absent=inherit`，`""`/`"auto"=CLI 默认`；存量 Bot `'auto'` 保持继承；iOS 仍发 `""` 兼容老 Mac | **极简兼容协议**：一次性请求（start / create / handoff / messageOverride）中 `undefined` = 继承、explicit `""`（model）或 `"auto"`/`""`（effort）= 显式 CLI 默认；`parseStartSessionInput` 接受 `"auto"`；iOS 继续发 `""` 兼容老 Mac；Bot SQLite 对话行 `'auto'` 继承语义**保持不变** |
| **Q6：精简砍削与遗漏补齐** | 砍掉 5 个冗余目录字段、重复 ACP 队列、大一统 `cliArgs`/`acpOps`；补齐 Daily Chat/Autopilot/Bot ACP/Ledger/Floating/Handoff/iOS | 同左，提炼 3 个纯函数；额外揪出：Chat 启动竞态、Side-chat fork 串味、`acp-chat` `minimal` 误匹配 `low`、`antigravity.permissions` 漂移、Auto 重连固化 | **全部吸收**：目录仅增 1 个可选 `variants`；共享层精简为 3 个核心纯函数 + 判别联合返回；复用 `withChatLock` + generation 守卫；全部遗漏路径纳入 PR 2–4 显式清单 |

---

## 3. 目标架构与不可违反的不变量（Invariants）

```mermaid
flowchart TB
  subgraph Catalog["1. 目录层（单一扩展字段 variants）"]
    C1["agy models (TSV) → 严格双一致且 ≥2 兄弟档位聚合成家族行"]
    C2["Codex models_cache / Claude catalog / Live ACP configOptions"]
    C1 & C2 --> OPT["BrainModelOption\n{ id, label, supportedEfforts, variants? }"]
  end

  subgraph Pure["2. 共享纯逻辑层（src/shared/agent-launch-selection.ts）"]
    P1["fixedEffortForModel(agent, model)"]
    P2["findModelOption(options, provider, model)"]
    P3["resolveLaunchSelection(agent, input, options)"]
  end

  subgraph State["3. 意图与观测严格分离"]
    ST1["持久层 / Record：仅存用户显式选择（User Intent）"]
    ST2["运行态 / Snapshot：后端上报值仅用于展示（Observed State），绝不回灌启动"]
  end

  subgraph Adapters["4. 各传输适配器各自编码（不越权互猜）"]
    A1["Terminal: agent-launch.ts + new-session.ts"]
    A2["Headless: AntigravityBrain.ts + headless-cli-adapter.ts"]
    A3["Structured Chat: acp-chat.ts / codex-chat.ts / claude-chat.ts"]
    A4["Bot Worker: acp-backend.ts + BotSupervisor.ts + BotLaunchResolver.ts"]
    A5["Handoff / Autopilot / Mobile / iOS"]
  end

  OPT --> Pure
  ST1 --> Pure
  Pure --> Adapters
  Adapters -.->|"仅更新展示态，不覆盖 Auto 意图"| ST2
```

### 六条硬性不变量

1. **零矛盾传参**：任何终端、Headless、ACP、Bot、Handoff、Mobile 启动在发射前**必须**经过 `resolveLaunchSelection`；已编码固定档位的变体 ID 或固定预算模型（Orchestrator）绝不同时附加 `--effort`；无 effort 能力的 Agent 绝不发射 effort 标志；用户 `commandOverride`/`extraArgs`（`configuredArgs`）已显式指定 `--model`/`--effort` 时，不再重复注入。
2. **UI 与发射同源**：UI 绝不向用户展示启动规则会静默丢弃或导致 CLI 报错的思考档位；当目录明确命中某模型且 `supportedEfforts` 为 `[]` 时，**绝不**退回 `spec.efforts` 补全选项。
3. **意图（Intent）与观测（Observed）分离**：Chat 持久层（`record` 与用于恢复的意图字段）**只保存用户经后端接受的选择**；后端自主上报的默认档位仅用于 UI 展示，**绝不**写入重启/重连的启动参数，确保 `Auto` 跨重连和重启永远保持为 `Auto`。
4. **三态作用域清晰**：
   - 在一次性请求（create / start / handoff / messageOverride）中：`undefined` 表示继承默认值，`model: ""` / `effort: "auto"`（或兼容端 `""`）表示显式使用 CLI 默认、阻止被 saved defaults 回填；
   - 在存量 Bot SQLite 对话表（`conversations.reasoning_effort NOT NULL DEFAULT 'auto'`）中，保持历史 `'auto'` 允许向下回退到 Bot/Host 默认的既有语义，不破坏老对话配置。
5. **同供应商查找与安全降级**：所有按模型 ID 查找目录项的代码统一走 `findModelOption(options, provider, model)`（同时匹配家族 `id` 与历史 `variants` 值）；未命中时仅允许在**同一 `provider`** 内回退，绝不跨供应商跳回 Codex/默认其他厂商。
6. **状态按 Agent 隔离**：新建会话偏好、Handoff、Side-chat fork、跨 Agent 切换绝不把 Agent A 的 `model`/`effort`/`accountId` 泄漏给 Agent B；同 Agent 切换模型时，不兼容的旧 `effort` 立即重置为 `auto`。

---

## 4. 精简核心设计（5 大模块）

### 模块 1：共享纯选择层（`src/shared/agent-launch-selection.ts`）

全仓收敛为 **3 个零依赖纯函数**（不再引入冗余的 `LaunchTransport`/`cliArgs`/`acpOps`）：

```ts
export type KnownEffort = NewSessionEffort; // "low" | "medium" | "high" | "xhigh" | "max"
export type EffortInput = KnownEffort | "auto";

/**
 * 仅依据模型 ID 本身的确定性语义判断其内嵌档位（不依赖外部目录，离线 / SSH / 老数据行为完全一致）：
 * - 对 Antigravity：
 *   - 命中固定预算模型（/orchestrator/i）→ "none"（不支持 --effort）
 *   - 命中已知变体 ID 规范（如 gemini-4-neon-xhigh、claude-opus-5-5-high）→ 返回内嵌档位（如 "xhigh"）
 *   - 否则 → undefined（基础家族或未知模型）
 * - 对其他 Agent：若 spec 无 effort 支持 → "none"，否则 undefined。
 */
export function fixedEffortForModel(agent: TerminalAgentId, model?: string): KnownEffort | "none" | undefined;

/**
 * 统一目录查找：按 (provider, model) 精确匹配：
 * 1. 先匹配 option.id === model；
 * 2. 再匹配 Object.entries(option.variants ?? {}) 中 rawId === model，并同步返回 embeddedEffort。
 * 绝不跨 provider 匹配。
 */
export function findModelOption<T extends Pick<BrainModelOption, "provider" | "id" | "variants">>(
  options: readonly T[],
  provider: string,
  model: string | undefined,
): { option: T; embeddedEffort?: KnownEffort } | undefined;

export interface LaunchSelectionInput {
  model?: string;          // "" 表示显式 CLI 默认
  effort?: EffortInput | ""; // "auto" 或 "" 表示显式自动
  /** 目标目录命中项（可选；SSH 远程或离线时可不传）。 */
  option?: Pick<BrainModelOption, "id" | "supportedEfforts" | "variants">;
  /** 用户 commandOverride/extraArgs 词表，用于跳过重复标志。 */
  configuredArgs?: readonly string[];
  /** "normalize"（默认，兼容老数据/老端）或 "strict"（显式新矛盾直接返回 error）。 */
  mode?: "normalize" | "strict";
}

export type LaunchSelectionResult =
  | {
      ok: true;
      /** 发射给 CLI/Headless 的最终模型参数（undefined 表示不传 --model）。 */
      model?: string;
      /** 发射给 CLI/Headless 的最终思考深度（undefined 表示不传 effort 标志）。 */
      effort?: KnownEffort;
      /** 规范化后的用户意图（用于记录/ACP，如 gemini-4-neon-xhigh → { family: "gemini-4-neon", effort: "xhigh" }）。 */
      canonicalModel?: string;
      canonicalEffort?: KnownEffort;
      /** 发生归一、丢弃冲突或跳过重复标志时的结构化提示。 */
      notices: Array<{ code: string; message: string }>;
    }
  | { ok: false; code: string; error: string };

export function resolveLaunchSelection(
  agent: TerminalAgentId,
  input: LaunchSelectionInput,
): LaunchSelectionResult;
```

**`resolveLaunchSelection` 核心规则**：
1. **显式清理**：`model === ""` → `model = undefined`；`effort === "auto" || effort === ""` → `effort = undefined`。
2. **Agent 能力拦截**：若 `spec` 不支持 effort（如 `gemini`、`opencode`、`cursor` 等）：`normalize` 模式下丢弃 `effort` 并记录 notice；`strict` 模式下返回 `{ ok: false }`。
3. **固定预算 / 历史变体处理（Antigravity）**：
   - `fixed === "none"`（Orchestrator）：`normalize` 丢弃 `effort` 并记 notice；`strict` 阻断报错；
   - `fixed` 为已知内嵌档位（如 `model = "gemini-4-neon-xhigh"`）：
     - CLI 侧：**原样保留 `model = "gemini-4-neon-xhigh"`，强制省略 `effort = undefined`**（永不触发 `--model`/`--effort` 冲突）；
     - `canonical` 侧：若能通过 `option` 或已知前缀还原，给出 `canonicalModel` + `canonicalEffort = fixed`（若输入 `effort` 与 `fixed` 冲突，在 `normalize` 下以变体优先并记 `LEGACY_VARIANT_PRECEDENCE` notice，在 `strict` 下报错）。
4. **基础家族 + 显式档位（Antigravity）**：
   - 若 `option` 存在且 `option.supportedEfforts` 已知：
     - `supportedEfforts.length === 0` 或不含 `effort` → `strict` 报错、`normalize` 省略 `effort` 并记 notice；
     - 合法且 `option.variants?.[effort]` 存在 → CLI 发射 `{ model: option.variants[effort], effort: undefined }`（同时兼容旧版 `< 1.3.4` 与 `1.6.4`、零冲突），`canonical` 保留 `{ canonicalModel: option.id, canonicalEffort: effort }`；
     - 合法但无 `variants`（如未来无变体新版 `agy` 或 SSH 远程）→ CLI 发射 `{ model, effort }`。
5. **用户自带参数避让**：检查 `configuredArgs`（解析 `--flag`、`--flag=val`、短旗标、Codex `-c model_reasoning_effort=...`、`--` 边界），用户已显式指定时跳过对应生成标志并记 notice。
6. **模型 ID 字符集统一**：统一 `agent-launch.ts:195` 与 `agent-launch-defaults.ts:56` 的模型 ID 校验规则（均允许 `@`），消除设置能存却启动报错的割裂。

---

### 模块 2：目录重构（`BrainModelCatalog.ts` + `bot-contracts.ts`）

1. **`BrainModelOption` 仅新增 1 个可选字段**：
   ```ts
   /** 该家族各档位对应的原始 CLI 变体 ID（如 Antigravity 的 { xhigh: "gemini-4-neon-xhigh" }）。 */
   variants?: Partial<Record<NewSessionEffort, string>>;
   ```
   - 保持 `id`、`label`、`supportedEfforts` 既有契约完全兼容；
   - **修复明确空数组被覆盖的 bug**：删除 `BrainModelCatalog.ts:237` 中 `option.supportedEfforts.length ? option.supportedEfforts : antigravityEfforts(option.id)` 的回退逻辑，保留 `[]` 表示“不支持调档”。
2. **Antigravity 严格分组器**：
   - 解析 `agy models` TSV 行 `(rawId, rawLabel)`；
   - 仅当某行**同时满足** ID 尾部匹配 `^(.+)-(low|medium|high|xhigh|max)$` 且 Label 尾部匹配同档位 `^(.+?)\s*\((Low|Medium|High|XHigh|Extra|Max)\)$` 时，记入候选桶 `groups[idStem]`；
   - 仅当该桶内有 **≥2 个不同档位**、共享同一规范 `labelStem`、每个档位仅对应唯一 `rawId`、且原始列表不存在同名冲突基础行时，合并为一条家族行：
     - `id = idStem`（如 `gemini-4-neon`）
     - `label = labelStem`（如 `Gemini Neon`）
     - `supportedEfforts` = 桶内按标准顺序排列的实际档位（如 Neon → `["low","medium","high","xhigh"]`，Opus 5.5 → `["low","medium","high"]`）
     - `variants` = `{ low: "...", ..., xhigh: "..." }`
   - 其余所有行（Orchestrator、单档位模型、带日期后缀 `-20260101`、带 `-high-speed` 等）**原样保留**，且 `supportedEfforts: []`；
   - **默认行 `id: ""`**（`Antigravity（默认）`）：`supportedEfforts: []`，**不读取 `~/.gemini/antigravity-cli/settings.json`**；
   - 失败、空输出或畸形输出不写入缓存；同时在 `DailyChatModelCatalogService` 刷新时同步失效缓存。
3. **单一 Effort 常量**：在 `src/shared/contracts.ts` 导出 `NEW_SESSION_EFFORTS`（5 档），收拢全仓 ~14 处硬编码拷贝（`PluginModelSettings` 保留其独立的 API 枚举不变）。

---

### 模块 3：ACP / Structured Chat / Bot ACP Worker 状态机修复

1. **意图与观测彻底分离**（`src/main/structured-chat/structured-chat-service.ts` + `structured-chat-ledger.ts`）：
   - `chat.record.model` / `chat.record.effort` 仅存**用户显式选择且后端已接受**的值（`undefined` = 默认/Auto）；
   - 新增运行态字段 `chat.observedModel` / `chat.observedEffort`（或明确分离展示字段）：`sink.model` / `sink.effort` 回调只更新观测展示态，**绝不覆盖 `record`，也绝不在重连时替代 `record.effort`**；
   - 修正 `structured-chat-service.ts:1860-1872, 2400-2406`：启动/重连只从 `chat.record` 读取意图，显式清空后不被旧 ledger 复活；
   - 修正 `structured-chat-service.ts:1313-1356`：活跃连接下先等待 `connection.setOptions(...)` 返回确认态再写 `record`/`store`/`ledger`；失败时不污染持久化意图并把错误返回给 UI；不再过滤掉 `model: ""`（明确转发或提示需新建会话重置默认模型）；
   - 修正 `structured-chat-service.ts:2443-2449` 启动竞态：在 spawn 前同时重读最新的 `chat.record.model` 和 `chat.record.effort`；
   - 复用现有 `withChatLock` + `chat.generation` 检查，**不引入第二套队列**；丢弃过时 generation 的晚到回调。
2. **ACP 选项同步与 Auto 重置**（`src/main/structured-chat/acp-chat.ts`）：
   - 启动时不再 `.catch(() => undefined)` 静默吞错：若初始选项设置失败或被部分拒绝，必须向 `sink` 上报明确 notice，且在首条 prompt 发送前完成状态对账；
   - 先用 `resolveLaunchSelection` 归一化变体 ID（`gemini-4-neon-xhigh` + `high` → `model: "gemini-4-neon", effort: "xhigh"`），绝不发生“先设 XHigh 再覆盖成 High”；
   - 记录 `initialDefaultEffortByModel: Map<string, string>`（首次进入该模型且未做显式写入前观察到的 `thought_level.currentValue`）：
     - 切换模型后先等待并刷新 `configOptions`；
     - 目标 `effort === "auto"` 时：若同模型且已知 `initialDefaultEffortByModel`，写回该初始默认 raw value（**彻底修复此前写 `options[0]`=`low` 以及不写导致残留旧 `xhigh` 的两个 bug**）；若未知（例如恢复的会话本来就停在覆盖态），向 UI 返回提示（无法原地重置为默认，需新建会话），绝不谎报成功；
     - 匹配 `effortConfig.options` 时**先按精确 `opt.value === target` 匹配**，再走归一化匹配（修复 `low` 误命中 `minimal` 的 bug，并保留原始 token 区分 `none`/`default`/`minimal`）；
     - 目标模型无 `effortConfig`（如 Orchestrator）时，省略 `optionState.effort` 并同步清除旧 effort。
3. **Native Chat 补齐**（`codex-chat.ts`、`claude-chat.ts`）：
   - `codex-chat.ts:578-580`：断线期间修改过的 `model`/`effort` 在重连后通过下一次 `turn/start` 发送，不再在 resume 时悄悄丢弃。
4. **Bot ACP Worker 修复**（`src/main/executions/BotSupervisor.ts`、`src/main/bots/runtime/session-transition-policy.ts`、`src/main/agents/acp-backend.ts`）：
   - 修复 `BotSupervisor.ts:2982-2984`：非 `codex`/`claude` 后端统一回退到 `DEFAULT_BACKEND_CAPABILITIES.acp`（不再因 `acp:` 前缀判断失效落入 `codex`）；
   - 将 `DEFAULT_BACKEND_CAPABILITIES.acp.effortChange` 设为 `"session_control"`；
   - `acp-backend.ts` 的 `selectModel` 与新增 `selectEffort` 先经 `resolveLaunchSelection` 将变体 ID 归一到基础家族名后再匹配 `configOptions`；若会话无 `thought_level` 配置项且用户请求了非 `auto` 档位，发出清晰提示并降级为默认继续运行，且向 `TurnRunStore` 记录真实生效态；
   - `BotCore`（`src/main/bots/bot-core.ts:53-57`）Memory Upkeep 的低成本偏好 `effort: "low"` 同样经过 `resolveLaunchSelection`（对 Orchestrator 或固定变体自动省略，不再导致后台 upkeep 崩溃）。

---

### 模块 4：UI / 偏好持久化 / 跨面收口

1. **新建会话偏好按 Agent 隔离**（`src/renderer/src/session/NewSessionPage.tsx`）：
   - 升级 `localStorage` 结构至 `version: 2`（保留读取旧 `v1` 能力并保留旧 key 供回滚）：
     - `models: Partial<Record<TerminalAgentId, string>>`
     - `efforts: Partial<Record<TerminalAgentId, Effort>>`（按 Agent 隔离！）
   - 迁移 `v1` 时仅将旧标量 `effort` 迁给 `v1.agent`（且对 Antigravity 历史变体用 `findModelOption` 拆解为 `{ family, embeddedEffort }`），其余 Agent 缺省继承；
   - 切换模型时，若旧 `effort` 不在新模型 `supportedEfforts` 内，**直接把 state 重置为 `"auto"`**（不再 mask 隐藏脏值）；
   - `NewSessionPage` 命中目录条目时严格使用该条目的 `supportedEfforts`（含 `[]`），仅当完全未命中目录且处于未知/手填模型时才允许谨慎处理，绝不展示启动器会拒绝的档位。
2. **修复「新建会话 Agent 菜单」底部思考深度 UI**（`src/renderer/src/session/NewSessionAgentMenu.tsx` + `new-session.css`）：
   - 仅当 `efforts.length > 1`（除 `auto` 外至少有可选档位）时渲染 `.new-session__thinking`；
   - 去掉 `思考深度` 标题右侧容易误解的 `模型名 >` 跳转按钮（避免出现 `思考深度   Gemini Neon (XHigh) >`），右侧改为纯当前档位标签（如 `极高` / `自动`）；如需快捷定位当前模型，移至「模型」标题栏右侧；
   - 检查弹窗 flex 高度分配，确保小视口下档位按钮不被底部裁切。
3. **全量精确查找替换 + 同供应商兜底**（必须与家族目录变更在同一 PR 合入！）：
   - 统一接入 `findModelOption` 并限定未命中时只在**同一 `provider`** 内回退：
     - `src/renderer/src/daily-chat/DailyChatWorkspace.tsx`（:114-161, :248）
     - `src/main/daily-chat/daily-chat-service.ts`（:454-466, :725-737）
     - `src/renderer/src/floating-chat/FloatingChatWindow.tsx`（:152, :260-264, :301, :419）
     - `src/renderer/src/chat/StructuredChatComposerControls.tsx`（:131-206：按 `findModelOption` 去重，有 live ACP 列表时不再叠加变体行；切模型/跨 Agent 时清理不兼容 effort）
     - `src/renderer/src/forms/AgentDetailSubpage.tsx` + `agent-launch-models.ts`（不再裁掉 Codex `max`；对不兼容已保存 effort 显式标出警告而不是伪装成「默认」）
     - `src/renderer/src/bot/BotWorkspace.tsx`、`BotAgentSettings.tsx`、`BotDialogs.tsx`、`workspace-helpers.ts`（移除把非法旧 effort 重新塞回下拉列表的逻辑；改 `brainProvider` 时清不兼容 `brainModel`）
     - `src/main/cli/desktop-control-adapter.ts`（:367-368）
4. **Handoff & Side-chat & Autopilot 止漏**：
   - `src/main/ipc/register-handoff-ipc.ts`（:294-372, :453-456）：跨 Agent 交接/Side-chat 一律不继承旧 `model`、`effort`、`accountId`；同 Agent 保留并经 `resolveLaunchSelection` 校验；`rememberTerminalOrigin`（及 `register-ipc.ts:995-996`）只记录实际发射的规范化结果；
   - `src/main/autopilot/AutopilotEngine.ts` + `crates/elo-autopilot/src/engine.rs`：项目级 `defaultModel`/`defaultEffort` 仅在运行后端与默认后端一致时继承。

---

### 模块 5：跨 Agent 一致性（TS / Rust）与 iOS 对齐

1. **TS ↔ Rust 目录统一与行为测试**：
   - `src/shared/agent-catalog.ts:95` 将 Codex `efforts` 补齐为 `["low", "medium", "high", "xhigh", "max"]`；
   - 先核实并统一 `antigravity.permissions` 漂移（`agent-catalog.ts:230` 含 `read-only`/`auto`/`full`，`crates/elo-agents/src/builtin_agents.json:490-494` 仅含 `full` → 对齐两者），再加 CI 目录 parity 断言；
   - 新增 TS 与 Rust 共享 JSON fixture 行为测试，对 Bot 优先级解析（保留 `'auto'` 继承）和 Codex argv 构造做双端同输入同输出验证。
2. **iOS 对齐**（`ios/Moshi/Features/` + `ios/Packages/MoshiCore/`）：
   - `DualWorldContracts.swift`：
     - `MinimalEffortLevel` 补齐 `.max`（`"最高"`），修正 `max` 被有损映射成 `xhigh` 以及 `none` 被映射成 `low` 的问题（对齐 TS：`none`→`auto`）；
     - 为 `MinimalAgentOption` 区分 `launchModelID`（真实 CLI 模型 ID）与 `dailyChatModelID`，并附带 `supportedEfforts`；
   - `MinimalComposerAdapter.swift` + `MinimalCapsuleComposer.swift` + `NewWorkEngine.swift`：
     - 将 `effort` 持久化改为按 Agent/Provider 隔离；
     - 无可选档位的模型隐藏思考深度条，提交时对不支持的 Agent 发 `""`（继续保持 `""` 代表 Auto 以兼容老 Mac）；
     - Daily Chat 查找接入同供应商匹配与同供应商兜底，不再跨供应商跳回 Codex；
     - `NewWorkEngine` 将新加的可选诊断字段（`notices`）与 `launchError` 区分，避免非致命迁移提示被当作启动失败；
   - `RemoteBotViews.swift:445-453`：查找模型能力时按 `(provider, id)` 联合匹配，杜绝跨供应商同名碰撞。

---

## 5. 分阶段实施计划（4 个独立安全 PR）

每个 PR 单独可合入、单独可回滚、不破坏线上老数据与老客户端：

| 阶段 | 核心交付物 | 解决的问题 | 风险与门禁 |
|---|---|---|---|
| **PR 1：启动边界守卫（零 ID 变更，立刻止血）** | 1. 新增 `src/shared/agent-launch-selection.ts`（3 个纯函数）<br>2. 接入 `agent-launch.ts`、`new-session.ts`、`AntigravityBrain.ts`、`headless-cli-adapter.ts`、`bot-core.ts`、`mobile-server.ts`、`configuredArgs` 避让、`@` 字符统一<br>3. `BrainModelCatalog.ts:37-39` 变体行 `supportedEfforts` 暂改为 `[]`（保留原 ID 不动），删 `237` 行覆盖空数组逻辑<br>4. 修正 `AntigravityBrain.test.ts:93-96` 冲突断言，沉淀 `agy 1.6.4` TSV/CLI fixtures | **立刻彻底消除**终端 Warning、Headless RC=1 崩溃、Bot Upkeep 崩溃、Orchestrator 传 `--effort` 报错 | 零 ID 变更，老 Daily Chat / Floating / iOS 零冲击 |
| **PR 2：ACP & Structured Chat & Bot Worker 状态机** | 1. `structured-chat-service.ts` 意图与观测态分离 + 确认态落盘 + 启动竞态重读 `model`/`effort` + 显式三态（不回填显式 `auto`/`""`）<br>2. `acp-chat.ts` 初始错误上浮 + `initialDefaultEffortByModel` 实现同模型 `Auto` 真实重置 + 精确值优先匹配（修 `minimal` 误中）<br>3. `codex-chat.ts` 补齐断线改模型后 `turn/start` 应用<br>4. `BotSupervisor.ts` 修复 ACP 能力回退 + `acp-backend.ts` 归一化并支持 `thought_level` | 彻底消除 ACP 静默降级、Auto 重连固化、同模型切回 Auto 无效、Bot ACP 本地拒启 | 覆盖 ACP `Neon→Opus→Orchestrator→Neon`、`xhigh→Auto`、断线重连、连接中改选项全量单测 |
| **PR 3：家族目录 + 全量查找函数 + 桌面 UI / 偏好 v2（原子合入）** | 1. `BrainModelCatalog.ts` 上线严格双一致 ≥2 兄弟档位分组 + `variants` 字段，默认行 `supportedEfforts: []`<br>2. 全量接入 `findModelOption` + 同供应商兜底（Daily Chat / Floating / StructuredChatControls 去重 / BotWorkspace / BotAgentSettings / BotDialogs / AgentDetailSubpage / desktop-control-adapter）<br>3. `NewSessionPage.tsx` 偏好升级 v2（按 Agent 隔离 `efforts`）+ `NewSessionAgentMenu.tsx` 去掉误导性模型名按钮 | 模型列表彻底收敛为正交单行（1 个 `Gemini Neon` + 4 档思考深度），解决跨 Agent 串味、Chat 列表 5 重重复、菜单 UI 误导 | **目录切家族 ID 与所有 lookup + 同供应商兜底必须在同一 PR 合入**，配旧保存绑定兼容测试 |
| **PR 4：Handoff / Autopilot / TS-Rust Parity / iOS 对齐** | 1. 修复 `register-handoff-ipc.ts`（含 side-chat fork 与 `rememberTerminalOrigin`）与 Autopilot 后端作用域默认<br>2. 放开 Codex `max`（TS `agent-catalog.ts`），对齐 `antigravity.permissions`，加 TS/Rust 目录 parity + Bot/Codex 行为 fixture 测试<br>3. 修复 iOS `DualWorldContracts` / `NewWorkEngine` / `MinimalComposerAdapter` / `MinimalCapsuleComposer` / `RemoteBotViews` | 全端（桌面 / Bot / Handoff / Autopilot / iOS / Rust）语义一致，Codex `max` 全链路可用 | 覆盖老 iOS↔新 Mac、新 iOS↔老 Mac、SSH 无本地 `agy`、TS/Rust 同构测试 |

---

## 6. 必过验收测试矩阵（Release Gate）

**北极星验收标准**：用户在任意端选定的 `(agent, model, effort)`，要么以可验证的无冲突编码准确抵达目标后端并在首轮生效，要么在发送首条 prompt 前给出清晰可操作的错误——绝不静默降级、绝不跨供应商跳走、绝不跨重连复活脏值。

1. **真实 `agy 1.6.4` TSV & ACP Fixture 回归**：
   - `gemini-4-neon-xhigh + high` → CLI 仅发 `--model gemini-4-neon-xhigh`（无 `--effort`），ACP 设 `gemini-4-neon` + `xhigh` 并带迁移提示；
   - `gemini-4-neon + xhigh` → 有 `variants` 时发 `--model gemini-4-neon-xhigh`，无 `variants`（如 SSH）发 `--model gemini-4-neon --effort xhigh`；
   - `gemini-4-neon + auto` → 仅发 `--model gemini-4-neon`；
   - `gemini-pro-orchestrator-neon + high` → 禁止 `--effort`；
   - `"" + low` → 允许透传 `--effort low`（兼容现有 `AntigravityBrain.test.ts`）；
   - 分组边界用例：`-20260101`、`-high-speed`、单档位变体、重复行、发现超时/失败。
2. **ACP / Native 状态机反例测试**：
   - `Neon (xhigh) → Auto` 同模型写回初始默认 `high`，重连/重启后仍保持 `Auto`；
   - `Neon → Opus 5.5 → Orchestrator → Neon` 选项动态刷新且不残留非法 effort；
   - 连接启动过程中修改 model/effort 不丢失；后端拒写不污染 `record`；
   - Codex 断线改模型后在下一轮 `turn/start` 生效。
3. **升级兼容与跨端测试**：
   - 老 `localStorage v1`、老 Daily Chat/Floating/iPhone 存量变体 ID 升级后命中同供应商家族，绝不跳到 Codex；
   - Bot 对话历史 `'auto'` 在 TS 与 Rust 双端继续继承 Bot/Host 默认；
   - 跨 Agent Handoff 与 Side-chat fork 零串味；
   - 老 iOS 发 `""` 给新 Mac、新 iOS 选非 effort Agent 不触发错误；
   - SSH 远端在 Mac 未安装 `agy` 时仍可正常工作。

---

## 7. 待用户确认的 2 项产品抉择（不影响 PR 1–2 启动）

1. **终端新建会话是否应继承「设置 › Agent Client」中保存的默认模型与思考深度？**
   - 现状：`NewSessionPage` 打开 UI 时会把已保存默认填入表单，但程序化/API 调用 `startNewSession` 省略 `model`/`effort` 时目前不自动补填（而 Structured Chat 会补填）。
   - 推荐：**保持 `startNewSession` 不在省略时隐式补填**（避免老脚本/老 iOS 行为突变），统一由 UI 表单显式带入并在需要默认时发显式 `""`/`"auto"`；Structured Chat 则通过显式 `""`/`"auto"` 阻止被 saved defaults 覆盖。
2. **老版本未升级的 iPhone App 面对新家族 ID 时的降级体验**：
   - 服务端无法区分老 iPhone App 版本号；升级 Mac 到 PR 3 后，老 iPhone 的本地缓存模型 ID 若仍存旧变体，会在首次打开时做一次默认模型重选（升级 iPhone 到 PR 4 后完全无感）。
   - 推荐：接受该一次性重选，在 Release Notes 中说明建议同步更新 iOS。

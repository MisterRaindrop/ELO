# RFC 0004 · Bot 运行时架构重构：四平面 Bot OS 与单写者状态契约（Frozen · Phase 0–3A）

| Field | Value |
| --- | --- |
| Status | **Accepted / Frozen (Phase 0–3A Scope)** — Phase 4+ 保持路线图与子 RFC 演进 |
| Authors | Moshi Hub Core |
| Discussion | 3-round architecture review completed |
| Final Comment Period closes | 2026-12-19 |
| Decision | **Frozen for Phase 0–3A (D1–D10, Invariants I1–I10, 5 P0 Fixes & Simplification Cuts Applied)** |

> **v2.1 → Frozen 定稿收敛说明（吸收 Round 3 `claude-fable-5-2 xhigh` 全量审计的 5 项 P0 修复与减法决策）**：
> 1. **收缩冻结边界，停止方案膨胀**：仅冻结 **Phase 0–3A 契约与不变量 `I1–I10`**；放弃一次性 16 张新表的大 v43，回归仓库“每阶段一个小迁移”传统；飞书 WS、Bot FTS、远程 Worker（`worker.job.v1`）、独立无头运行时均拆为对应阶段开工前的短子 RFC；
> 2. **修复 5 项直接卡住实现的硬伤（A1/A3/A4/A5/F1）**：
>    - **A1**：`bots` / `mobile` / `voice-control` 钉死 TS 改用真实开关 **`legacyOnly: true`**（而非含义相反的 `fallbackOnUnavailable: false`）；
>    - **A3**：物理写锁独立为 **`checkout_writers(host_identity, checkout_root)`**，与 `workspace_leases`（只管 worktree 归属）解耦，覆盖关闭 worktree 的项目目录、临时目录与 Bot Home；
>    - **A4**：在 `checkout_writers` / `turn_runs` 落盘 `writer_pid / writer_pgid / writer_started_at`，使 `detached` Claude 子进程在重启后可验证退出；
>    - **A5**：审批/提问/选择/计划确认一律**带外送达**，严禁作为 FIFO 队列项（消除“追加消息 M1 阻塞回答 A1”的死锁）；
>    - **F1**：保持 **`executions` 为权威表**（`turn_runs` 子表、`task_runs` 同主键扩展表），旧列 `mode/state/waiting_for` 只写现有字面量，防止 Rust `elo-bots/store.rs:376-410` 严格枚举解析崩溃；
> 3. **核心做减法**：7 级锁收口为 **4 级**（OS 内核文件锁 + DB 单调 `owner_epoch`、进程内槽位串行、进程内带超时仓库元数据锁、持久化 `checkout_writers`）；`channel_inbox` 仅限外部渠道；复用现有清理服务证据模型（删掉 `workspace_lease_includes`）；线程游标直接落在 `agent_sessions`（首期只做 `full_thread_summary`）；D9 首期交付 `conversation` + `ephemeral_fresh` + 计划级熔断；D10 降为“接入成功后一键重试原消息”；
> 4. **Phase 0 立刻开工并纳入两项在线安全止血**：`moshi-lease` 凭证 + `parseWorktree` 放开 + `!1485` 一键认领卡片 + 补齐 worktree 未建出窗口写互斥 + 异步 `evictSession` + `sameWorkspacePath` + 欢迎文案 + **非 Owner 唤醒不带 Owner 最近 12 条消息且 Full Access 不自动启可写任务** + **`bots/mobile/voice-control` 标 `legacyOnly: true`**。

---

## 1. Summary

本 RFC 重新设计 Moshi Hub（ELO）的 Bot 运行时架构。

当前主进程 Bot 运行时（以 5,385 行的 [BotSupervisor.ts](../../src/main/executions/BotSupervisor.ts) 为中心）将三代范式耦合在同一个类中，缺乏清晰的状态所有权、单写者并发协议与外部会话隔离。本方案在不破坏现有历史数据、且明确列出所有端（Desktop / Mobile / iOS / Voice / Rust）演进契约的前提下，将 Bot 运行时重构为**无环、单写者责任明确的四平面架构**：

1. **Plane 1 · Channel Gateway & Binding Plane**：基于现有 `chat_threads` 演进统一绑定与持久化 `Inbox / Outbox / DeliveryReceipt`，外部渠道独占独立对话与 `ext:<bindingId>` 会话槽位，统一覆盖 App、iOS、Voice、看板分配、Slack、Discord、Linear、GitHub PR、自托管 GitLab MR、全新飞书 WebSocket 与 Webhook。
2. **Plane 2 · Bot Home & Commitment Plane**：以 SQLite（`bot_souls` / `bot_memories` / `bot_items`）为校验权威，新建 Bot 默认采用 Orca 式 `Bot Home + 并行 Worker`（Home 位于 profile 隔离的 `~/<appName>/bots/<botId-short>-<slug>`），用 `BotItems` + 独立 `bot_waits` + 持久 `bot_action_budgets` 长期并发跟进多件事，后台默认静默，仅在需要人决策时升级 `needs_you`。
3. **Plane 3 · Session & Turn Orchestration Plane**：借鉴 T3 Code 分离逻辑 `BotSession`、物理 `ProviderSession` / `ProviderThread`、每线程 `ProviderThreadCursor`、单轮 `TurnRun`（兼容投影 `ExecutionRecord(mode="chat", run_kind="turn")`）与长任务 `TaskRun`（替代 `supervised`）；用纯函数 `SessionTransitionPolicy`、持久化 `TurnSecurityContext`、统一 `RunControl` CAS 与分区严格 FIFO 队列收敛全部执行路径。
4. **Plane 4 · Workspace & Worker Execution Plane**：引入持久化 `workspace_leases` 与磁盘不可变归属凭证（`<git_admin_dir>/moshi-lease`），完全容忍合法租约内的切分支 / 建分支 / rebase / detached HEAD；通过仓库级 + Checkout 级互斥锁、机械任务 `reset_policy` / Pre-Run Preflight 与 `WorkerJob / WorkerAttempt` 状态机支撑本机与远程多机隔离执行。

---

## 2. 术语表与核心实体关系

### 2.1 冻结术语表（消除跨章节混用）

| 术语 | 唯一定义 | 权威存储 |
| --- | --- | --- |
| **RuntimeOwner** | 同一 profile 在任一时刻唯一有权调度 Bot 执行、恢复、队列排水与副作用提交的运行时实例租约（带单调 `owner_epoch` 与心跳） | `runtime_owners` |
| **Bot** | 具备独立身份（SOUL / Memory / Journal / Skills）与职责的 AI 协作者 | `bots`, `bot_souls`, `bot_memories`, `bot_journal` |
| **BotRuntimeMode** | 对话运行模式枚举：`home`（新建 Bot 默认，Home + Worker）\| `project`（高级单仓直聊 / 历史本地项目对话）\| `linked_session`（关联原生会话）\| `legacy`（历史未选项目临时目录或待迁移旧会话） | `conversations.workspace_json` |
| **BotSession** | 逻辑会话槽位，由 `(conversation_id, bot_id, session_slot)` 唯一标识，持有目标运行配置（`target_provider/model/effort`）、配置版本与活跃线程代际 | `bot_sessions` |
| **SessionSlot** | 逻辑槽位枚举（穷举）：<br>• `workspace`：Owner 主对话（Home 或单仓）<br>• `ext:<bindingId>`：外部渠道线程/用户隔离会话（绑定独立对话）<br>• `worker:<jobId>`：独立代码 Worker 会话<br>• `schedule:<scheduleId>`（或 `schedule-run:<runId>` 一次性）：定时任务会话<br>• `parallel:<id>`：显式只读并行调研会话 | `bot_sessions.session_slot`, `bot_queued_messages.session_slot`, `messages.session_slot` |
| **ProviderSession** | 进程内或远程存活的 CLI 暖进程句柄（`ClaudeBackend` / `CodexBackend`），带 `epoch` 并支持具备退出证明的异步 `evictSession` | 进程内存池（绑定 `bot_sessions.epoch`） |
| **ProviderThread / Cursor** | Provider 侧可恢复线程 ID（`native_session_id`）及其独立水位线（`last_delivered_seq`、`last_completed_seq`、`context_boundary_seq`、`retention_generation`），支撑跨 Provider 双向回切 | `agent_sessions`, `agent_session_owners`, `provider_thread_cursors` |
| **TurnRun** | 单次对话轮次执行账本（记录实际生效的 `provider/model/effort`、`acceptance_state`、`model_switch_json`），兼容投影为 `ExecutionRecord(mode="chat", run_kind="turn")` | `turn_runs` + `executions` 投影 |
| **TaskRun** | 替代 `mode="supervised"` 的长任务执行实体：持有统一 `RunControl`（`generation/version/pause_reason/checkpoint_id`）、多轮 `TurnRun`、验收（`VerificationRun`）、交叉审核与幂等看板结算（`Settlement`），投影为 `ExecutionRecord(run_kind="task")` | `task_runs` + `executions` 投影 |
| **WorkerJob / WorkerAttempt** | 由 Bot Home 或群聊异步派发的隔离代码作业及其单次尝试，持有独立 `WorkspaceLease` 与 `BotSession(worker:<jobId>)`，投影为 `ExecutionRecord(run_kind="worker")` | `worker_jobs`, `worker_attempts`, `executions` 投影 |
| **WorkspaceLease** | 某个 `owner_kind/owner_id` 对特定 Git Worktree 目录的持久所有权、复位策略与写锁租约，通过 `<git_admin_dir>/moshi-lease` 与 `lease_nonce` 防原地重建冒充 | `workspace_leases`, `workspace_lease_includes` |
| **BotItem** | Bot 长期负责的一件事，6 状态枚举：`planned \| working \| waiting \| needs_you \| done \| canceled` | `bot_items`, `bot_item_links`, `bot_item_events` |
| **BotWait** | 挂在 `BotItem` 上的一次性事件/截止时间等待器，携带持久 `budget_id` | `bot_waits`, `bot_action_budgets` |
| **ChannelBinding** | 外部渠道对象（线程 / PR / MR / Issue）到 `(bot_id, dedicated_conversation_id, ext:<bindingId>)` 的路由绑定，基于现有 `chat_threads` 演进 | `chat_threads`, `channel_inbox`, `channel_outbox`, `delivery_receipts` |
| **TurnSecurityContext** | 持久化到每轮的不可伪造安全与审计上下文（具体 `principal_id`、`principal_kind`、`binding_id`、`has_untrusted_context`、允许工具、可读范围、`grant_epoch`）；与临时 `bot_sessions` 生命周期解耦 | `turn_security_contexts` |
| **PendingConnectorIntent** | 由服务端基于 Owner 原始消息 URL 签发的一次性外部 Forge 接入与续跑意图（`offer_id` + `instance_id` + `expected_head_sha` + `expires_at`），禁止由 LLM 直接构造 host 或 `turnId` | `pending_connector_intents` |

### 2.2 核心实体关系图

```mermaid
erDiagram
    RUNTIME_OWNERS ||--o{ BOT_SESSIONS : "authorizes_by_epoch"
    BOTS ||--o{ BOT_ITEMS : "owns"
    BOTS ||--o{ BOT_SESSIONS : "runs"
    BOTS ||--o{ BOT_SCHEDULES : "schedules"
    CONVERSATIONS ||--o{ BOT_SESSIONS : "hosts"
    CONVERSATIONS ||--o{ MESSAGES : "contains_scoped_by_slot"
    CONVERSATIONS ||--o{ BOT_QUEUED_MESSAGES : "queues"

    BOT_SESSIONS ||--o{ PROVIDER_THREAD_CURSORS : "tracks_per_provider_thread"
    BOT_SESSIONS ||--o{ TURN_RUNS : "executes"
    BOT_SESSIONS ||--o{ BOT_QUEUED_MESSAGES : "drains_fifo"

    TURN_RUNS ||--|| TURN_SECURITY_CONTEXTS : "authorized_and_audited_by"
    TURN_RUNS }o--o| TASK_RUNS : "belongs_to"
    TURN_RUNS }o--o| WORKER_ATTEMPTS : "executes_for"
    TURN_RUNS ||--o{ PENDING_CONNECTOR_INTENTS : "holds_offer"

    BOT_ITEMS ||--o{ BOT_WAITS : "armed_with"
    BOT_ITEMS ||--o{ BOT_ITEM_LINKS : "links"
    BOT_ITEMS ||--o{ WORKER_JOBS : "delegates"
    BOT_ITEMS ||--o{ TASK_RUNS : "tracks"
    BOT_ACTION_BUDGETS ||--o{ BOT_WAITS : "caps"
    BOT_ACTION_BUDGETS ||--o{ WORKER_JOBS : "caps"
    BOT_ACTION_BUDGETS ||--o{ TASK_RUNS : "caps"

    WORKER_JOBS ||--o{ WORKER_ATTEMPTS : "retries"
    WORKSPACE_LEASES ||--o{ WORKER_JOBS : "isolates"
    WORKSPACE_LEASES ||--o{ CONVERSATIONS : "leased_by_project_mode"
    WORKSPACE_LEASES ||--o{ BOT_SCHEDULES : "active_schedule_lease"
    WORKSPACE_LEASES ||--o{ WORKSPACE_LEASE_INCLUDES : "manifests"

    CHAT_THREADS ||--o{ CHANNEL_INBOX : "receives"
    CHAT_THREADS ||--o{ CHANNEL_OUTBOX : "publishes"
    CHANNEL_OUTBOX ||--o{ DELIVERY_RECEIPTS : "reconciles"
    CHAT_THREADS }o--|| CONVERSATIONS : "owns_isolated_conv"
```

---

## 3. Motivation：源码核验基线（四类分级）

依据当前工作树（`HEAD 4ed12e0b`，App `0.22.2`）的静态核查与内存 SQLite 复现，将现状问题严格分为四类，避免把“安全策略”或“未证实推断”混同为普通 Bug：

### 3.1 已复现 / 源码证实的缺陷

| 缺陷 | 精确源码依据 | 实际后果 |
| --- | --- | --- |
| **1. Worktree 复用强绑定初始分支名** | `src/main/executions/Worktrees.ts:161,169,404,410`; `src/main/executions/supervisor/workspace.ts:178-179,361-364` | 如 MR `!1485` 真实故障：Agent 在对话 worktree 内 `git checkout -b moshi/92410527-mr1485` 并 rebase 后，下轮消息报「已存在但不是这个对话的 worktree」，对话锁死。 |
| **2. `.worktreeinclude` 拷贝文件导致误判脏工作树** | `src/main/executions/Worktrees.ts:216-229,453`（`git status --ignored=matching`） | 当 `.worktreeinclude` 实际拷贝出被 `git status --ignored=matching` 报告的文件或目录时，worktree 被判 `dirty: true`，`removeCleanWorktree` 长期拒绝清理。 |
| **3. `startConversationWorktree` 裸字符串路径比较** | `src/main/executions/supervisor/workspace.ts:585`（未调用同文件 `L65-77` 已实现的 `sameWorkspacePath`） | macOS `/var` vs `/private/var` 等符号链接差异会导致 `workspace.worktree` 回写丢失。 |
| **4. 终端接管不驱逐暖进程** | `BotSupervisor.ts:4389-4415`; `agent-backend.ts:125-131`; `native-backends.ts:129-147,862-877` | `continueInTerminal` 交出 session ID 后，后台暖进程仍存活长达 10 分钟，违反单写者不变量；`returnFromTerminal` 可能命中旧内存。 |
| **5. 外部渠道进入 Owner 私聊上下文** | `connectors/chat-turns.ts:181,240`; `connectors/linear-connector.ts:280`; `BotSupervisor.ts:1682-1694` | 外部 Slack/Discord/Linear 唤醒落到 `bots.openDirect(bot.id)`，与 Owner 共用对话消息与上下文；`replyCaptures` 按 `${conversationId}/${botId}` 建键（注：`BotSupervisor.ts:1425-1435,1541` 对带 `onReply` 路径有串行与分流，并发覆盖属架构隐患而非必然竞争，但按 `turnId` 建键与隔离槽位仍是刚需）。 |
| **6. 队列 `claimNext` 越过队首 `paused/unconfirmed`** | `BotMessageQueue.ts:153-162` | 队首为 `paused`/`unconfirmed` 时直接领取后续 `queued` 消息，破坏 FIFO（注：`BotMessageQueue.test.ts:228-234` 现存用例期望跳过 `unconfirmed`，修改属于显式契约升级）。 |
| **7. `steer` 静默退化为 `queue`** | `BotMessageRouter.ts:115-117`; `BotSupervisor.ts:1030-1037` | 路由器返回 `steer`，但执行层与 `queue` 走同一分支（`structured-chat/codex-chat.ts:300` 已有 `turn/steer`，但 Bot Backend 抽象层尚未暴露）。 |
| **8. 暖池/Resume 边界缺陷与水位线截断** | `native-backends.ts:280-339,646-650,756`; `native-events.ts:89-91`; `acp-backend.ts:176-186`; `BotSupervisor.ts:2589-2591,2698-2708,4634,4653` | Codex 暖 RPC 失效缺安全回退；Claude `system/init` 映射为 `turn_started` 提前置 `accepted=true` 且同步 `onSession` 掩盖 `startup_stalled`；ACP 建新会话丢 `freshPrompt`；`images_sent` 在 `backend.run()` 启动前记录；`lastSessionMessageId` 仅驻内存且在最近 30 条里扫描、还写入了会被过滤的 system `turn_receipt`。 |
| **9. 定时任务缺 Direct Preamble 且泄漏 `agent_sessions`** | `src/main/schedules/BotScheduler.ts:113-127`; `BotSupervisor.ts:2573-2586` | `sessionId = "schedule-run:<runId>"` 不走 `WORKSPACE_SESSION`，缺少 `buildDirectBotPreamble`，且每次运行永久写入 `agent_sessions` 与 `agent_session_owners`。 |
| **10. 过时欢迎文案 & `BotRepository` 白名单丢字段** | `BotRepository.ts:381,772,1133-1137` | 欢迎文案仍称「你确认后才开始」；`parseWorktree` 仅保留 5 字段，会丢弃扩展元数据。 |

### 3.2 源码确认的现行架构行为（重构必须尊重的硬约束）

1. **TS / Rust 双引擎共享 SQLite（`user_version = 42`）**：`src/main/core/database.ts:748-752,841-853` 与 `crates/elo-core-db/src/migrations.rs:579-584` 均在 v42；Rust 拒绝未来版本库在 `crates/elo-core-db/src/open.rs:204-248`（并有迁移前自动备份 `open.rs:260-263` 与逐版本 SHA-256 catalog 测试 `crates/elo-core-db/src/tests.rs:60-78`）；Rust `crates/elo-bots/src/store.rs:232-264` 另有附加建表初始化。桌面端 `ipc-routing-table.ts:167` 支持 `fallbackOnUnavailable: false`，但 **Rust `crates/elo-core/src/ports/mobile.rs:585-628` 与 `voice.rs:260-306`** 均可独立创建 execution 并触发 `supervisor.dispatch()`。
2. **`directAgentChat: true` 为全局硬编码**：`index.ts:1215`，在 `BotSupervisor.ts` 中有 3 处逻辑分支（`L1541, 1731, 2573`）；队列排水可复用活跃 execution（`L1271-1278, 2714-2722`），创建时可通过 `requestTick()` 立即调度。
3. **暖池指纹涵盖 `model` / `effort` / `readOnly` / MCP**：`native-backends.ts:44-58` 将 `model`、`effort`、`readOnly`、权限及 MCP 均纳入 `warmSessionFingerprint`；Codex `turn/start` 目前只传 `threadId + input`（`:348`），Claude 通过 CLI 启动参数传 `--model`/`--effort`（`:962-963`），ACP 无暖池、每轮启新进程并用 `session/set_config_option` 选模型（`acp-backend.ts:199-208`）且当前不传 effort。
4. **看板 / Mobile / iOS / 共享终端强耦合旧契约**：`AssignToBotDialog.tsx:138-145` 省略 `mode` 默认走 `supervised`；`BotItemStore.ts:637-643` 另有 `bot_item_board_completions` 用户决策表；`BotWorkspace.tsx:976`、`bot-activity.ts:275`、`bot-chat-tree.ts:94`、`workspace-helpers.ts:196`、`register-execution-ipc.ts:101`、`RemoteBotViews.swift:501-544,738`、`BotMonitor.swift:140-169`、`BotChatCards.swift:303-371` 均依赖旧字段；`AgentTerminal`（`SessionBackendId = "tmux" | "moshi"`）被 `mobile-session-chat`、`voice`、`PrWatchService` 共同依赖。
5. **仓库已具备部分 Forge / 规则事件基础**：`src/shared/bot-items.ts:169-175` 已有 `parseMergeRequestRef()` 支持自托管 GitLab 与多层组；`connectors/repo-rule-store.ts:188-214` 与 `repo-rule-poller.ts:243-259` 已有持久化待消费事件表 `repo_rule_pending_events`；飞书/Telegram 仅存在于 Rust `elo-connectors-mcp` 的 HTTP Webhook；`session-search` 仅索引外部 CLI 会话；Rust `crates/elo-bots/src/worktree.rs` 为每任务新建 `elo-<execId>`，无 TS 的复用切分支缺陷；远程守护进程构建基线在 `scripts/remote-daemon/node-runtime-pin.json` 固定为 **Node 24.22.3**。

### 3.3 有意设计的既有安全/产品策略（须独立评审，不可当普通 Bug 顺手放开）

1. **`MoshiMcpServer.test.ts:779-783, 922-925`**：明确要求有限范围调用者排除 `list_tasks / get_task / list_executions / get_execution / tasks_overview`（因 `MoshiLookup` 未按 Bot/Conversation 隔离），且明确要求 `canAutoApprove(itemWriter, "item_add", false) === false`。
2. **`Worktrees.test.ts:110-125, 184-233`**：明确要求拒绝接管同仓、同名路径上无归属证明的其他分支 worktree、主 checkout 与 Git 登记冲突。
3. **`BotSupervisor.ts:1213-1228`**：队列在非 chat 任务遇到权限升级、工作区变更、主机或专属主机切换时暂停等待确认，属于有意安全护栏。
4. **`SecretRequestService.ts:152-159, 303-320, 362-397`**：`request_secret` 设计为向 Agent 交付短期明文临时文件路径（`ephemeral-secrets/<uuid>.secret`）且跳过本机原生审批（`MoshiMcpServer.ts:207-208`）——**严禁用于 Connector 凭据（PAT）采集**。

### 3.4 尚未实测但存在明确路径的设计风险

- 聊天（`sessionId: "workspace"`）与定时任务（`sessionId: "schedule-run:<id>"`）同时排队创建同一 worktree 时，`writesShared` 返回 `false` 且 `workspaceOwnerBlocking` 跳过 `chat`（`BotSupervisor.ts:2334,4089,4106-4108`），存在并发写同一目录窗口。
- `BotSupervisor.ts:1982-1988` 对群聊 `after` 无效依赖会发出提示，但乱序声明仍会被忽略；`summarized` 仅驻内存且在总结完成前设置。
- `executions/ConclusionInspector.ts:32` 与 `CrossReviewer.ts:36` 直接调用 `backend.run()`，尚未纳入统一执行管道与权限审计。

---

## 4. 参考实现基线与差距矩阵（Moshi 已有 vs 目标）

本机核查参考仓版本：**Orca `87e3d6ca3e5`**、**T3 Code `71469b0f91`**。外部产品（Type.com / Cursor Automations / ChatGPT Dots / OpenClaw / Hermes / Conductor / Factory Droid / Happy Coder）仅作为产品体验对标，**不充当数据库或并发正确性证明**。

| 能力维度 | 参考来源（及不可直接继承的边界） | Moshi 现有基础 | 目标差距与本 RFC 方案 |
| --- | --- | --- | --- |
| **Bot Home + 并发 Worker** | Orca `bot-home-workspace.ts`、`bot-chat-session.ts`（Orca 仅靠提示词约束 Home 不改代码，不等同于系统强制隔离） | `bot_souls`、`bot_memories`、`bot_skills`、`bot_journal`（SQLite 权威） | 建立 profile 隔离的 `BotHome` 投影 + 异步 `WorkerDispatcher` + `WorkerJob/Attempt` 状态机，新建 Bot 默认启用（先经 Feature Flag 灰度验证） |
| **多事项 + 一次性等待** | Orca `bot-waits.ts`、`bot-preamble.ts` + Dots（需独立设计 Moshi 原子 CAS 与崩溃恢复） | `bot_items`、`bot_item_links`、`forge_watches`、`forge-events-poller.ts`、`repo_rule_pending_events` | 落地独立 `bot_waits` + `bot_action_budgets` CAS 状态机，统一收敛 `forge-events-poller`、`repo-rule-poller` 与 deadline |
| **会话迁移与分支同步** | T3 Code `ProviderSwitchService.ts`、`selectionTransition.ts`、`ContextHandoffService.ts`、`WorktreeBranchSync.ts` | `native-backends.ts` 暖池、`agent_sessions`、`Worktrees.ts` | 持久化 `workspace_leases`（含磁盘 nonce 凭证）+ 7 级锁层级 + 按能力协商的 `SessionTransitionPolicy` + 每线程 `ProviderThreadCursor` |
| **双 Forge 接入与外部渠道** | Orca `connector-connect.ts`、`external-conversation-links.ts` + Cursor / OpenClaw / Hermes | TS `chat_threads`（Slack/Discord/Linear）、`github-cli.ts`、`gitlab-cli.ts`、`gitlab-client.ts`、`bot-items.ts:parseMergeRequestRef` | 独立对话隔离的 `ext:<bindingId>` + 持久化 Inbox/Outbox/Receipt + 零云依赖安全 `connector_offer` 原生卡片 + 全新飞书 WS Connector |
| **长期机械任务 & 7×24 常驻** | Factory Droid / Cursor Automations / OpenClaw | `src/main/schedules/BotScheduler.ts`、`bot_schedules`、`scripts/remote-daemon/`（Node 24.22.3） | 计划级 `reset_policy` + 安全 Preflight + `bot_schedules` 持久熔断器 + 统一 `RunControl` CAS + 纯 Node 24.22.3 无 Electron 运行时 + 远程 `worker.job.v1` 子 RFC |
| **Bot 历史搜索** | Hermes FTS5 `session_search` | `session-search` 仅索引外部 CLI 会话 | 新建按 `(conversation_id, session_slot, principal_id)` 隔离的 `bot_messages_fts` |

---

## 5. Architecture Design：无环四平面 + 单写者职责

### 5.1 四平面唯一写入责任表（消除循环依赖与双路径）

| 平面 | 唯一拥有并可写入的状态 | 明确禁止直接修改 | 对外交互边界 |
| --- | --- | --- | --- |
| **P1 · Channel Gateway** | `chat_threads`（Binding）、`channel_inbox`、`channel_outbox`、`delivery_receipts`、`chat_marks`、`pending_connector_intents` | `bot_items` 生命周期、`ProviderSession`、`workspace_leases` | 产生标准化 `InboundTurnEnvelope` 投递给 P3；监听 Outbox 异步外发；托管原生 Connector 认证回调 |
| **P2 · Bot Home & Commitments** | `bot_souls`、`bot_memories`、`bot_journal`、`bot_items`、`bot_waits`、`bot_action_budgets`、Bot Home 导出投影、`bot_messages_fts` | 直接操作外部 Forge/IM 外发、直接启动/驱逐 `ProviderSession` | 仅通过 **MCP 守护工具** 与 **只读 ContextBuilder** 对 P3 暴露；Wait 触发通过持久化 `channel_inbox` 异步唤醒 P3 |
| **P3 · Session & Turn Orchestration** | `runtime_owners`、`bot_sessions`、`provider_thread_cursors`、`agent_sessions`、`turn_runs`、`task_runs`、`turn_security_contexts`、`bot_queued_messages`、`approvals`、Runtime Events | `workspace_leases` 物理所有权、渠道绑定 | **唯一执行管道 `SessionExecutionPipeline`**（直聊、群聊成员、`TaskRun`、`Worker`、`ConclusionInspector`、`CrossReviewer` 全部经由此管道调用 Backend） |
| **P4 · Workspace & Worker Execution** | `workspace_leases`、`workspace_lease_includes`、`worker_jobs`、`worker_attempts`、Repo Common-Dir 锁与 Checkout 物理写锁 | `bot_items` 状态、外部渠道回复 | 向上提供 Lease 租约与异步 `WorkerJob` 生命周期；`worker_start` 仅落库返回 `jobId`，独立调度器异步执行，完成经 `channel_inbox` 回报 P3 |

### 5.2 严格无环四平面架构图

> **消除循环约束**：`BotMcpGrantManager` 调用 `worker_start` 时，仅通过命令接口向 P4 持久化一条 `worker_jobs(state='requested')` 并立即返回 `jobId`，**严禁父轮次在持有会话或工作区锁期间同步等待子 Worker 完成**；独立 `WorkerDispatcher` 异步领取并经 `SessionExecutionPipeline` 执行隔离 `worker:<jobId>` 槽位，完成后通过 `channel_inbox` 异步唤醒父会话。

```mermaid
flowchart TD
    subgraph P1["Plane 1 · Channel Gateway"]
        Ingress["App / iOS / Voice / BoardAssign / Slack / Discord / Linear / Feishu WS / GitHub / GitLab / Cron"]
        Inbox["channel_inbox (Persist-Before-ACK)"]
        Bindings["chat_threads (ChannelBinding + Fence)"]
        Outbox["channel_outbox + delivery_receipts"]
        ConnAuth["ConnectorCredentialService (Native UI -> IPC -> Keychain, No MCP Secret Leak)"]
        Ingress --> Inbox --> Bindings
    end

    subgraph P2["Plane 2 · Bot Home & Commitments"]
        Identity["SQLite Authority (bot_souls / bot_memories / skills) -> Home Export"]
        Items["bot_items + bot_item_links"]
        Waits["WaitEngine (bot_waits + bot_action_budgets)"]
        BotFts["bot_messages_fts (Scoped Bot Search)"]
        CtxRead["Read-Only Scoped ContextBuilder (conversation_id + session_slot)"]
        Identity --> CtxRead
        Items --> CtxRead
    end

    subgraph P3["Plane 3 · Session & Turn Orchestration"]
        Owner["RuntimeOwner Lease (Profile-Level Single Writer)"]
        Facade["BotSupervisor Facade (Preserves PausableBotSupervisor Hooks)"]
        Recovery["RuntimeRecoveryCoordinator + RunControl CAS"]
        Router["Unified MessageRouter -> SessionQueue (Partitioned Strict FIFO)"]
        Direct["DirectChatEngine (Event-Driven)"]
        TaskEng["TaskRunEngine (Plan / Verify / CrossReview / Checkpoint / Settle)"]
        Group["GroupOrchestrator (DAG + Best-of-N)"]
        Legacy["LegacySupervisedEngine (@deprecated · Sunset in Phase 6)"]
        Pipe["Unified SessionExecutionPipeline (7-Level Lock -> TurnSecurityContext -> TransitionPolicy -> Backend -> Ledger)"]
        Inter["InteractionCoordinator (Approvals / Questions / Choices)"]
        Mcp["BotMcpGrantManager (Turn-Bound Context + Scoped Tools)"]

        Owner --> Recovery
        Bindings --> Facade
        Facade --> Router
        Router --> Direct
        Router --> TaskEng
        Router --> Group
        Router --> Legacy
        Direct --> Pipe
        TaskEng --> Pipe
        Group --> Pipe
        Pipe --> Inter
        Pipe --> Mcp
    end

    subgraph P4["Plane 4 · Workspace & Worker Execution"]
        Lease["WorkspaceLeaseManager (workspace_leases + Disk Nonce + Repo/Checkout Locks + Preflight)"]
        JobQueue["worker_jobs / worker_attempts (Async Persistent Command Queue)"]
        Worker["WorkerDispatcher (Async Consumer · Local -> Remote worker.job.v1)"]
        Backends["AgentBackends (Claude / Codex / ACP / API-Only · Proven-Exit evictSession)"]

        Pipe --> Lease
        Pipe --> Backends
        JobQueue --> Worker
        Worker --> Lease
    end

    Mcp --> Items
    Mcp --> Waits
    Mcp --> BotFts
    Mcp -. "async enqueue jobId only (no sync wait)" .-> JobQueue
    Mcp -. "offer request (sourceMessageId + linkIndex)" .-> ConnAuth
    ConnAuth -. "CAS resume via channel_inbox" .-> Inbox
    CtxRead -. "read-only scoped snapshot" .-> Pipe
    Waits -. "async wake via channel_inbox" .-> Inbox
    Worker -. "async worker_report via channel_inbox" .-> Inbox
    Worker -. "execute isolated worker slot" .-> Pipe
    Pipe -. "async publish (operation_key)" .-> Outbox
```

### 5.3 核心状态机（Lease / Wait / Outbox / WorkerJob / TaskRun）

> 注：`WorkspaceLease` 表中 `state` 为 `active | quarantined | superseded | archived | released | orphaned`；物理写锁占用（`writer_held`）由 `writer_turn_id IS NOT NULL` 派生，避免与隔离/替代状态冲突。

```mermaid
stateDiagram-v2
    state "WorkspaceLease (state + writer_turn_id)" as WL {
        [*] --> active
        active --> quarantined : "remote_disconnect / unknown_writer / diverged_preserved"
        quarantined --> active : "reconciled_writer_exited"
        quarantined --> superseded : "schedule_allocates_overflow_lease"
        superseded --> archived : "user_reviewed_or_expired"
        active --> released : "conversation_unbound_or_ephemeral_done"
        archived --> released : "user_confirmed_cleanup"
        released --> orphaned : "unreferenced_on_disk"
        orphaned --> [*] : "removeCleanLease(verified)"
    }

    state "BotWait" as BW {
        [*] --> armed
        armed --> firing : "CAS(event_or_deadline, version+1)"
        firing --> fired : "tx(wake_delivery_persisted)"
        firing --> expired : "tx(deadline_wake_persisted)"
        armed --> cancelled : "item_closed_or_user_cancel"
        fired --> [*]
        expired --> [*]
        cancelled --> [*]
    }

    state "ChannelOutbox" as CO {
        [*] --> pending
        pending --> sending : "claim(fence_gen_ok & auth_ok)"
        pending --> cancelled : "fence_changed_or_auth_revoked"
        sending --> confirmed : "external_id_recorded"
        sending --> unconfirmed : "timeout_or_crash_unknown"
        unconfirmed --> reconciled : "verified_on_platform_or_manual"
    }

    state "WorkerJob" as WJ {
        [*] --> requested
        requested --> assigned
        assigned --> starting
        starting --> failed : "start_rejected_or_preflight_failed"
        starting --> running
        running --> cancelling
        running --> disconnected : "ssh_or_uplink_lost"
        cancelling --> disconnected : "lost_while_cancelling"
        disconnected --> reconciling : "host_reconnected"
        reconciling --> running : "attempt_alive"
        reconciling --> succeeded : "reconciled_completed_ok"
        reconciling --> failed : "reconciled_completed_err"
        reconciling --> unknown : "cannot_verify_exit"
        running --> succeeded
        running --> failed
        cancelling --> cancelled
    }
```

**统一 `TaskRun / RunControl` 状态机**（单一 `RunControl` CAS 控制器吸收所有恢复源，避免并发重入）：

```mermaid
stateDiagram-v2
    [*] --> created
    created --> ready
    ready --> running
    running --> compacting : "context_threshold_no_pending_approval"
    compacting --> running : "checkpoint_persisted_new_thread"
    running --> checkpointing : "stage_limit_reached"
    checkpointing --> waiting_user : "release_writer_lock_emit_needs_you"
    running --> waiting_usage_limit : "provider_limit_hit"
    running --> waiting_event : "armed_bot_wait"
    running --> waiting_approval : "interactive_or_unattended_timeout"
    running --> waiting_connector : "pending_connector_intent_issued"
    running --> reconciling : "crash_or_acceptance_unknown"
    waiting_user --> resume_claimed : "CAS(out_of_band_continue, ver+1)"
    waiting_usage_limit --> resume_claimed : "CAS(reset_or_account_switch, ver+1)"
    waiting_event --> resume_claimed : "CAS(wait_wake_delivery, ver+1)"
    waiting_approval --> resume_claimed : "CAS(approval_decision, ver+1)"
    waiting_connector --> resume_claimed : "CAS(offer_id_consumed, ver+1)"
    reconciling --> resume_claimed : "CAS(reconciled_safe, ver+1)"
    resume_claimed --> running : "reconcile_workspace_start_turn"
    running --> verifying : "work_complete"
    verifying --> reviewing : "checks_passed"
    verifying --> running : "checks_failed_budget_open"
    reviewing --> accepted : "cross_review_passed"
    reviewing --> running : "review_changes_requested"
    accepted --> settling : "claim_unique_board_settlement"
    settling --> completed
    running --> cancelled
    running --> failed
    running --> quarantined
```

---

## 6. 双引擎与 SQLite Schema 演进契约（解决 P0-1）

当前 TS（`src/main/core/database.ts:748-752,841-853`）与 Rust（`crates/elo-core-db/src/migrations.rs:579-584`）共享同一份 `moshi-core.sqlite`，均已推进到 **`PRAGMA user_version = 42`**，且两端均存在 `rejectFutureVersion` 保护（Rust 位于 `crates/elo-core-db/src/open.rs:204-248`）。同时 Rust 端 `crates/elo-core/src/ports/mobile.rs:585-628` 与 `voice.rs:260-306` 存在独立于 Electron IPC 的 Bot 写入口。

因此，本 RFC 冻结以下 **5 条不可违背的数据库与双引擎规则**：

1. **所有编号迁移双端全量镜像 + 迁移前备份**：任何 `v43+` 迁移必须**在同一个 PR 中同时更新**：
   - `src/main/core/database.ts`（并补齐与 Rust `open.rs:260-263` 对等的**迁移前自动备份**）；
   - `crates/elo-core-db/src/migrations.rs`（含 `LATEST_SCHEMA_VERSION`）；
   - `crates/elo-core-db/src/tests.rs` 与 `crates/elo-core-db/tests/fixtures/legacy-schema-sha256.txt`（在现有逐版本 SHA-256 catalog 校验上扩展 v43，并覆盖 `core-launcher.real-binary.test.ts` 与 `elo-core/tests/support/mod.rs` 的版本断言）；
   - `crates/elo-bots/src/store.rs` / `store/schema.sql` 与运行时 `BotMessageQueue.ts` 建表脚本（防止附加初始化写出过时列约束）。
   - 自动化 Parity 测试必须覆盖“TS 先升级 → Rust 打开”、“Rust 先升级 → TS 打开”、“无旧 `bot_queued_messages` 表老库升级”与“含存量 `supervised`/`chat_threads` 数据升级”。
2. **四步可回滚迁移协议（`Expand → Backfill → Switch → Contract`）**：
   - `Expand`：默认只增表、增可空列/带默认值列、增索引，不删旧列、不收紧旧约束；**仅允许显式批准的“放宽型拷贝重建”**（援引仓库 v24 `database.ts:589-635` 先例，如移除 `chat_threads` 旧 `UNIQUE (source, connection_id, external_id)` 并放宽 `source CHECK`）；
   - `Backfill`：幂等回填历史数据（含 `executions.run_kind = 'legacy_supervised'`、`messages.session_slot = 'workspace'`、补齐旧 `bot_queued_messages.bot_id`）；
   - `Switch`：所有新运行时行为受持久化 Feature Flag 控制（默认关 → 灰度 → 默认开）；
   - `Contract`：至少跨越一个稳定小版本后才删除废弃表/列。
3. **跨引擎单写者 + `legacyOnly: true` 锁死桌面域路由（修正 A1）**：
   - 使用 OS 内核文件锁作为进程存活证明（崩溃由内核自动释放），配合数据库 `runtime_owners(profile_key, owner_epoch)` 单调代际（不再依赖易受 5s `busy_timeout` 与 PID 复用影响的心跳/TTL 判活）；
   - 桌面端在 Phase 0–5 期间于 `ipc-routing-table.ts` 将 `bots` 域及会派发 Bot 的 `mobile`、`voice-control` 路由一律标记 **`legacyOnly: true`**（而非含义相反的 `fallbackOnUnavailable: false`），拒绝把这些域切到 Rust；升级时对存量 `rustResumes`（`mobile-bot-runtime.ts:35-37,73-88`）排空收尾。
4. **TS vs Rust 能力矩阵（实事求是）**：

| 能力 | TS BotRuntime（桌面与 Headless 权威） | Rust `elo-bots`（旧 Headless 路径） | 重构期策略 |
| --- | --- | --- | --- |
| Schema v43+ 表结构 | 完整读写 + Pre-migration 备份 | 镜像迁移 + Catalog 校验 + 只读兼容 | 同 PR 镜像 + Parity 测试 |
| Claude / Codex / ACP | 完整支持（Claude/Codex 本机暖池；ACP 无暖池、按轮协商） | 仅 `codex exec -c approval_policy=never`（`ports/agent.rs:57-68`） | 桌面及新 Headless 统一走 TS Runtime，关闭 Rust Bot 写入口 |
| Worktree 复用与分支同步 | 持久化 `workspace_leases` + 磁盘 nonce | 每执行新建 `elo-<execId>`（保留新建校验，不改 `worktree.rs`） | 保留 Rust 独立只读/新建路径不互相干扰 |
| `PausableBotSupervisor` 暂停与恢复 | 保留 `pausedAll` / `setPausedAll` / `drivesExecution` 钩子 | `resumeRustExecution` | 在 `BotSupervisor` 门面保留受保护钩子或组合 `RuntimePauseController` |

5. **行为回滚不变量**：关闭任何新 Feature Flag 退回旧行为路径时，已创建的 `TaskRun`、`WorkerJob`、`channel_outbox(unconfirmed)` 与 `workspace_leases` 必须保持可读可恢复状态，不得成为孤儿记录或触发重复副作用。

---

## 7. 权威数据模型与完整 v43 DDL 规格

### 7.1 单一真相源对照表

| 领域 | 权威表 | 投影 / 派生 |
| --- | --- | --- |
| 全局执行权 | **`runtime_owners`** | 内存持有 `currentOwnerEpoch` |
| Worktree 租约与写锁 | **`workspace_leases`** + **`workspace_lease_includes`** + 磁盘 `<git_admin_dir>/moshi-lease` | `conversations.workspace_json.worktree`（只读快照；修复 `BotRepository.ts:1133` 保留未知字段） |
| 渠道绑定、消息与接入意图 | **`chat_threads`**（演进）+ **`channel_inbox`** + **`channel_outbox`** + **`delivery_receipts`** + **`pending_connector_intents`** | `chat_marks` 与 `repo_rule_pending_events` 逐步收敛至 `channel_inbox` |
| 长期事项、等待器与周期熔断 | **`bot_items`** + **`bot_waits`** + **`bot_action_budgets`** + **`bot_schedules`**（含熔断列） | `bot_items.wait_event`、`forge_watches`、`bot_item_board_completions` |
| Bot 身份与记忆 | **`bot_souls`** + **`bot_memories`** + **`bot_journal`**（SQLite 权威） | `~/<appName>/bots/<botId-short>-<slug>/` 为版本化导出/校验导入投影（非双主） |
| 会话、线程游标、轮次与长任务 | **`bot_sessions`** + **`provider_thread_cursors`** + **`turn_runs`** + **`task_runs`** + **`turn_security_contexts`** | `executions`（新增 `run_kind`、`parent_run_id`、`item_uid`、`worker_job_id`、`pause_reason`、`requires_user_decision` 供多端投影） |
| 隔离代码作业 | **`worker_jobs`** + **`worker_attempts`** | 投影至 `executions(run_kind="worker")` 与 `bot_item_links` |

### 7.2 冻结 v43 完整 DDL（TS & Rust 同 PR 镜像基准）

#### A. 全局执行权 `runtime_owners`
```sql
CREATE TABLE IF NOT EXISTS runtime_owners (
  profile_key TEXT PRIMARY KEY,          -- canonical profile/appName identifier
  owner_instance_id TEXT NOT NULL,
  owner_engine TEXT NOT NULL CHECK (owner_engine IN ('ts-desktop', 'ts-headless', 'rust-core')),
  owner_pid INTEGER NOT NULL,
  owner_host TEXT NOT NULL,
  owner_epoch INTEGER NOT NULL DEFAULT 1,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  lease_expires_at INTEGER NOT NULL
);
```

#### B. `workspace_leases`、`workspace_lease_includes` 与 `bot_schedules` 扩展
```sql
CREATE TABLE IF NOT EXISTS workspace_leases (
  lease_id TEXT PRIMARY KEY,
  lease_key TEXT NOT NULL UNIQUE,        -- conv:<id> | member:<conv>:<bot> | worker:<job> | attempt:<conv>:<bot>:<grp> | schedule:<id>:<slot>
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('conversation', 'member', 'worker', 'attempt', 'schedule')),
  owner_id TEXT NOT NULL,
  host_identity TEXT NOT NULL,           -- 'moshi-core' or canonical remote host id
  repo_common_dir TEXT NOT NULL,         -- canonical shared .git dir
  source_cwd TEXT NOT NULL,
  checkout_root TEXT NOT NULL,           -- canonical worktree root
  git_admin_dir TEXT NOT NULL,           -- canonical <common>/worktrees/<name>
  lease_nonce TEXT NOT NULL,             -- immutable proof also written to <git_admin_dir>/moshi-lease
  creation_generation INTEGER NOT NULL DEFAULT 1,
  initial_branch TEXT NOT NULL,
  current_branch TEXT,                   -- NULL when detached HEAD
  detached INTEGER NOT NULL DEFAULT 0,
  head_oid TEXT,
  original_base_oid TEXT NOT NULL,       -- immutable task audit baseline
  comparison_base_oid TEXT NOT NULL,     -- re-anchored after rebase for diff display
  upstream_ref TEXT,
  state TEXT NOT NULL CHECK (state IN ('active', 'quarantined', 'superseded', 'archived', 'released', 'orphaned')),
  superseded_by_lease_id TEXT REFERENCES workspace_leases(lease_id) ON DELETE SET NULL,
  reset_policy TEXT NOT NULL DEFAULT 'sticky_branch'
    CHECK (reset_policy IN ('sticky_branch', 'reusable_clean_reset', 'ephemeral_fresh')),
  writer_turn_id TEXT,                   -- non-NULL == writer_held
  writer_owner_instance TEXT,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_leases_active_path
  ON workspace_leases (host_identity, checkout_root) WHERE state IN ('active', 'quarantined');
CREATE INDEX IF NOT EXISTS workspace_leases_by_state ON workspace_leases (state, updated_at);
CREATE INDEX IF NOT EXISTS workspace_leases_by_repo ON workspace_leases (host_identity, repo_common_dir, state);

CREATE TABLE IF NOT EXISTS workspace_lease_includes (
  lease_id TEXT NOT NULL REFERENCES workspace_leases(lease_id) ON DELETE CASCADE,
  creation_generation INTEGER NOT NULL,
  rel_path TEXT NOT NULL,
  file_type TEXT NOT NULL CHECK (file_type IN ('file')), -- symlinks explicitly rejected
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  copied_at INTEGER NOT NULL,
  PRIMARY KEY (lease_id, creation_generation, rel_path)
);

-- Expand bot_schedules (熔断与复位策略权威归属计划实体，不放 workspace_leases!):
-- ALTER TABLE bot_schedules ADD COLUMN reset_policy TEXT NOT NULL DEFAULT 'ephemeral_fresh'
--   CHECK (reset_policy IN ('sticky_branch', 'reusable_clean_reset', 'ephemeral_fresh'));
-- ALTER TABLE bot_schedules ADD COLUMN active_lease_id TEXT REFERENCES workspace_leases(lease_id) ON DELETE SET NULL;
-- ALTER TABLE bot_schedules ADD COLUMN overflow_lease_count INTEGER NOT NULL DEFAULT 0;
-- ALTER TABLE bot_schedules ADD COLUMN breaker_state TEXT NOT NULL DEFAULT 'closed'
--   CHECK (breaker_state IN ('closed', 'open', 'half_open'));
-- ALTER TABLE bot_schedules ADD COLUMN breaker_epoch INTEGER NOT NULL DEFAULT 0;
-- ALTER TABLE bot_schedules ADD COLUMN consecutive_run_failures INTEGER NOT NULL DEFAULT 0;
-- ALTER TABLE bot_schedules ADD COLUMN consecutive_preflight_failures INTEGER NOT NULL DEFAULT 0;
-- ALTER TABLE bot_schedules ADD COLUMN breaker_reason TEXT;
-- ALTER TABLE bot_schedules ADD COLUMN breaker_alerted_epoch INTEGER NOT NULL DEFAULT 0;
```

#### C. `chat_threads`（隔离演进）、`channel_inbox`、`channel_outbox`、`delivery_receipts`、`pending_connector_intents`
```sql
-- Expand chat_threads (授权的放宽型拷贝重建，参照 v24 先例):
-- 1. 放宽 source CHECK IN ('slack', 'discord', 'linear', 'feishu', 'github', 'gitlab')  -- telegram 暂不列入交付范围
-- 2. 移除旧的 UNIQUE (source, connection_id, external_id)，改为下方含 principal_scope 的部分唯一索引
-- 3. 新增列:
--    principal_scope TEXT NOT NULL DEFAULT ''       -- '' thread-shared | 'user:<extUserId>' per_user
--    dedicated_conversation_id TEXT                 -- 外部绑定强制使用独立对话，与 Owner openDirect 物理隔离
--    session_slot TEXT NOT NULL DEFAULT ''          -- 回填为 'ext:' || id，严禁使用 'workspace'
--    item_uid TEXT REFERENCES bot_items(uid) ON DELETE SET NULL
--    workspace_lease_id TEXT REFERENCES workspace_leases(lease_id) ON DELETE SET NULL
--    reply_policy TEXT NOT NULL DEFAULT 'active_thread' CHECK (reply_policy IN ('mention_only', 'active_thread', 'per_user'))
--    binding_state TEXT NOT NULL DEFAULT 'active' CHECK (binding_state IN ('active', 'unlinked'))
--    fence_generation INTEGER NOT NULL DEFAULT 1
-- CREATE UNIQUE INDEX IF NOT EXISTS chat_threads_active_route
--   ON chat_threads (source, connection_id, external_id, principal_scope) WHERE binding_state = 'active';
-- CREATE INDEX IF NOT EXISTS chat_threads_by_conv ON chat_threads (dedicated_conversation_id);
-- CREATE INDEX IF NOT EXISTS chat_threads_by_item ON chat_threads (item_uid) WHERE item_uid IS NOT NULL;
-- 同步放宽 bot_access_requests.source CHECK 并给 messages 新增 session_slot TEXT NOT NULL DEFAULT 'workspace'。

CREATE TABLE IF NOT EXISTS channel_inbox (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,       -- e.g. feishu:ev_xxx | slack:T1:ev_xxx | forge:gh:host:o/r#42:comment-123 | wait:<id>:<gen> | worker:<attemptId>:<seq>
  source TEXT NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  external_key TEXT NOT NULL,
  binding_id TEXT REFERENCES chat_threads(id) ON DELETE SET NULL,
  actor_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('received', 'accepted', 'dispatched', 'completed', 'rejected')),
  consumer_epoch INTEGER,
  turn_id TEXT,
  error TEXT,
  received_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channel_inbox_pending
  ON channel_inbox (state, received_at) WHERE state IN ('received', 'accepted');

CREATE TABLE IF NOT EXISTS channel_outbox (
  id TEXT PRIMARY KEY,
  operation_key TEXT NOT NULL UNIQUE,    -- 稳定业务幂等键 (如 forge_comment:<subject>:<headSha>:<sha256> | breaker:<sched>:<epoch>)
  binding_id TEXT REFERENCES chat_threads(id) ON DELETE SET NULL,
  expected_fence_generation INTEGER NOT NULL DEFAULT 0,
  expected_auth_epoch INTEGER NOT NULL DEFAULT 0,
  turn_id TEXT NOT NULL,
  action_kind TEXT NOT NULL CHECK (action_kind IN (
    'reply', 'card_update', 'forge_comment', 'forge_review', 'forge_push', 'forge_pr_mutate', 'needs_you'
  )),
  target_snapshot_json TEXT NOT NULL,    -- immutable reply/forge target + expected headSha
  payload_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'confirmed', 'unconfirmed', 'reconciled', 'cancelled')),
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channel_outbox_pending
  ON channel_outbox (state, created_at) WHERE state IN ('pending', 'sending', 'unconfirmed');

CREATE TABLE IF NOT EXISTS delivery_receipts (
  id TEXT PRIMARY KEY,
  outbox_id TEXT NOT NULL REFERENCES channel_outbox(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  external_message_id TEXT,
  platform_url TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('confirmed', 'unconfirmed', 'reconciled_present', 'reconciled_absent', 'cancelled')),
  recorded_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_receipts_platform_ext
  ON delivery_receipts (platform, external_message_id) WHERE external_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS pending_connector_intents (
  offer_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_link_index INTEGER NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab')),
  instance_id TEXT NOT NULL,             -- canonical scheme + host + port + subfolder
  subject_key TEXT NOT NULL,
  original_grant_epoch INTEGER NOT NULL,
  session_epoch INTEGER NOT NULL,
  expected_head_sha TEXT,
  requested_scopes_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'connected', 'consumed', 'expired', 'cancelled')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pending_connector_one_per_turn
  ON pending_connector_intents (turn_id) WHERE state IN ('pending', 'connected');
```

#### D. `bot_action_budgets` + `bot_waits`
```sql
CREATE TABLE IF NOT EXISTS bot_action_budgets (
  id TEXT PRIMARY KEY,
  root_kind TEXT NOT NULL CHECK (root_kind IN ('item', 'schedule_run', 'webhook')), -- 周期任务按 schedule_run 计，防永久耗尽
  root_id TEXT NOT NULL,
  max_turns INTEGER NOT NULL DEFAULT 20,
  used_turns INTEGER NOT NULL DEFAULT 0,
  max_fix_attempts INTEGER NOT NULL DEFAULT 2,
  used_fix_attempts INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('open', 'exhausted', 'closed')),
  updated_at INTEGER NOT NULL,
  UNIQUE (root_kind, root_id)
);

CREATE TABLE IF NOT EXISTS bot_waits (
  id TEXT PRIMARY KEY,
  wait_generation INTEGER NOT NULL DEFAULT 1,
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  item_uid TEXT NOT NULL REFERENCES bot_items(uid) ON DELETE CASCADE,
  budget_id TEXT NOT NULL REFERENCES bot_action_budgets(id),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('event', 'deadline', 'either')),
  subject_key TEXT NOT NULL DEFAULT '',  -- '' for deadline-only
  event_kind TEXT NOT NULL DEFAULT '',   -- '' for deadline-only
  after_event_seq INTEGER NOT NULL DEFAULT 0,
  deadline_at INTEGER,
  expected_item_version INTEGER,
  prompt TEXT NOT NULL,
  reply_place_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('armed', 'firing', 'fired', 'expired', 'cancelled')),
  fired_event_id TEXT,
  wake_delivery_id TEXT UNIQUE REFERENCES channel_inbox(id) ON DELETE SET NULL,
  cancel_reason TEXT,
  last_error TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS bot_waits_dedupe_armed
  ON bot_waits (item_uid, trigger_kind, subject_key, event_kind) WHERE state = 'armed';
CREATE INDEX IF NOT EXISTS bot_waits_armed_deadline
  ON bot_waits (deadline_at) WHERE state = 'armed' AND deadline_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS bot_waits_armed_subject
  ON bot_waits (subject_key, event_kind) WHERE state = 'armed' AND subject_key <> '';
```

#### E. `bot_sessions`、`provider_thread_cursors`、`turn_runs`、`task_runs`、`turn_security_contexts`、`worker_jobs`、`worker_attempts` 与 `bot_queued_messages`
```sql
CREATE TABLE IF NOT EXISTS bot_sessions (
  session_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  session_slot TEXT NOT NULL,
  target_provider TEXT,
  target_model TEXT,
  target_effort TEXT,
  config_version INTEGER NOT NULL DEFAULT 1,
  host_id TEXT NOT NULL DEFAULT 'moshi-core',
  cwd TEXT,
  active_continuation_key TEXT,          -- points into provider_thread_cursors
  context_boundary_seq INTEGER NOT NULL DEFAULT 0,
  ephemeral INTEGER NOT NULL DEFAULT 0,
  owner_instance_id TEXT,
  owner_epoch INTEGER NOT NULL DEFAULT 1,
  epoch INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  UNIQUE (conversation_id, bot_id, session_slot)
);

CREATE TABLE IF NOT EXISTS provider_thread_cursors (
  session_id TEXT NOT NULL REFERENCES bot_sessions(session_id) ON DELETE CASCADE,
  continuation_key TEXT NOT NULL,        -- hash(provider, account_fp, host_id, cwd, principal_id, session_slot)
  provider TEXT NOT NULL,
  provider_thread_generation INTEGER NOT NULL DEFAULT 1,
  native_session_id TEXT NOT NULL,
  last_delivered_seq INTEGER NOT NULL DEFAULT 0,  -- 已发送/已接受（含失败）下界，防重放用户指令
  last_completed_seq INTEGER NOT NULL DEFAULT 0,  -- 已成功提交轮次水位
  context_boundary_seq INTEGER NOT NULL DEFAULT 0,
  retention_generation INTEGER NOT NULL DEFAULT 1,
  preamble_revision TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, continuation_key)
);

CREATE TABLE IF NOT EXISTS turn_runs (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,              -- intentionally NO CASCADE for audit retention
  execution_id TEXT UNIQUE,              -- compatibility projection to executions.id
  task_run_id TEXT,
  worker_attempt_id TEXT,
  owner_epoch INTEGER NOT NULL,
  session_epoch INTEGER NOT NULL,
  effective_provider TEXT NOT NULL,
  effective_model TEXT,
  effective_effort TEXT,
  read_only INTEGER NOT NULL DEFAULT 0,
  model_switch_json TEXT,                -- optional { from, to } persisted for timeline divider
  acceptance_state TEXT NOT NULL CHECK (acceptance_state IN ('not_sent', 'sent_unknown', 'accepted', 'completed')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'completed', 'failed', 'cancelled', 'unknown')),
  pause_reason TEXT CHECK (pause_reason IN ('user', 'approval', 'usage_limit', 'checkpoint', 'event', 'connector', 'unknown')),
  requires_user_decision INTEGER NOT NULL DEFAULT 0,
  input_message_seq INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS turn_runs_by_session ON turn_runs (session_id, started_at);

CREATE TABLE IF NOT EXISTS task_runs (
  task_run_id TEXT PRIMARY KEY,
  execution_id TEXT UNIQUE,              -- compatibility projection to executions.id (run_kind='task')
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  item_uid TEXT REFERENCES bot_items(uid) ON DELETE SET NULL,
  board_task_id TEXT,                    -- non-NULL only for formal AssignToBot assignment (not chat attachment!)
  is_formal_board_assignment INTEGER NOT NULL DEFAULT 0,
  root_budget_id TEXT NOT NULL REFERENCES bot_action_budgets(id),
  schedule_run_id TEXT,
  state TEXT NOT NULL CHECK (state IN (
    'created', 'ready', 'running', 'compacting', 'checkpointing',
    'waiting_user', 'waiting_usage_limit', 'waiting_event', 'waiting_approval',
    'waiting_connector', 'reconciling', 'resume_claimed',
    'verifying', 'reviewing', 'accepted', 'settling', 'completed',
    'cancelled', 'failed', 'quarantined'
  )),
  pause_reason TEXT,
  resume_at INTEGER,
  checkpoint_id TEXT,
  checkpoint_summary_json TEXT,
  verification_status TEXT CHECK (verification_status IN ('pending', 'passed', 'failed', 'skipped')),
  review_status TEXT CHECK (review_status IN ('pending', 'passed', 'changes_requested', 'skipped')),
  settlement_state TEXT NOT NULL DEFAULT 'none' CHECK (settlement_state IN ('none', 'claimed', 'settled', 'skipped')),
  unattended INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  owner_epoch INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_runs_active ON task_runs (state, resume_at);

CREATE TABLE IF NOT EXISTS turn_security_contexts (
  turn_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,              -- 刻意不设 ON DELETE CASCADE，防止 ephemeral 会话 GC 删光安全审计！
  generation INTEGER NOT NULL,
  principal_id TEXT NOT NULL,            -- 具体身份 ID，不与 principal_kind 混淆
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('owner', 'teammate', 'external', 'automation')),
  binding_id TEXT,
  session_slot TEXT NOT NULL,
  source TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  workspace_lease_id TEXT,
  has_untrusted_context INTEGER NOT NULL DEFAULT 0,
  read_only INTEGER NOT NULL DEFAULT 0,
  allowed_tools_json TEXT NOT NULL,
  readable_scopes_json TEXT NOT NULL,
  grant_epoch INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_jobs (
  job_id TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,     -- idempotent worker_start key
  parent_turn_id TEXT NOT NULL,
  parent_conversation_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  item_uid TEXT REFERENCES bot_items(uid) ON DELETE SET NULL,
  budget_id TEXT NOT NULL REFERENCES bot_action_budgets(id),
  host_id TEXT NOT NULL DEFAULT 'moshi-core',
  repo_cwd TEXT NOT NULL,
  lease_id TEXT REFERENCES workspace_leases(lease_id) ON DELETE SET NULL,
  locked_provider TEXT,                  -- 启动时锁定配置，不受主对话中途切模型中断
  locked_model TEXT,
  locked_effort TEXT,
  prompt TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'requested', 'assigned', 'starting', 'running', 'cancelling',
    'disconnected', 'reconciling', 'succeeded', 'failed', 'cancelled', 'unknown'
  )),
  active_attempt_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_attempts (
  attempt_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES worker_jobs(job_id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  attempt_generation INTEGER NOT NULL DEFAULT 1,
  host_id TEXT NOT NULL,
  remote_job_handle TEXT,
  execution_id TEXT UNIQUE,              -- projection to executions(run_kind='worker')
  last_event_seq INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN (
    'starting', 'running', 'cancelling', 'disconnected', 'reconciling',
    'succeeded', 'failed', 'cancelled', 'unknown'
  )),
  result_summary_json TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (job_id, attempt_number)
);

-- bot_queued_messages (同步更新运行时建表脚本 BotMessageQueue.ts:45-68):
-- 新增列:
--   bot_id TEXT, session_slot TEXT NOT NULL DEFAULT 'workspace',
--   source TEXT NOT NULL DEFAULT 'app', dedupe_key TEXT,
--   control_kind TEXT NOT NULL DEFAULT 'message'
--     CHECK (control_kind IN ('message', 'slash_new', 'slash_model', 'approval_reply', 'answer')),
--   explicit_pin_json TEXT,              -- 用户显式指定的 provider/model/effort/readOnly/replyToExecutionId
--   attachment_delivery_state TEXT NOT NULL DEFAULT 'pending'
--     CHECK (attachment_delivery_state IN ('pending', 'dispatching', 'accepted', 'consumed', 'unknown'))
-- 兼容性处理:
--   放宽历史 target_execution_id / target_agent_id 为可空（或保留过渡默认值）；
--   回填 bot_id = (SELECT bot_id FROM executions WHERE id = target_execution_id)，
--   无法回填的历史活跃行置 bot_id = '__legacy_unknown__', state = 'unconfirmed', pause_reason = 'legacy_bot_unknown'，
--   确保 UNIQUE 索引不含 NULL 值绕过（SQLite UNIQUE 允许多个 NULL）。
-- 分区索引:
--   CREATE INDEX IF NOT EXISTS bot_queued_slot_head
--     ON bot_queued_messages (conversation_id, bot_id, session_slot, queue_order, id)
--     WHERE delivered_at IS NULL AND state <> 'cancelled';
--   CREATE UNIQUE INDEX IF NOT EXISTS bot_queued_one_sending_per_slot
--     ON bot_queued_messages (conversation_id, bot_id, session_slot)
--     WHERE delivered_at IS NULL AND state = 'sending';
```

- **GC、审计保留与 `executions` 投影回填**：
  - `ephemeral = 1` 的定时/探索会话完成后可删除 `bot_sessions` 与进程池句柄，但 **`turn_security_contexts`、`turn_runs` 与 `agent_session_owners` 归属记录保留 30 天**（不因 `bot_sessions` 删除而丢失审计，且未完成对账/审批/副作用确认的记录禁止 GC）。
  - `bot_waits`（终态）、`channel_inbox`（`completed`/`rejected`）、`channel_outbox`（`confirmed`/`reconciled`/`cancelled`）、`delivery_receipts`、`pending_connector_intents`（终态）保留 30 天（保留 `unconfirmed` 直至对账完成）。
  - `executions` 新增只读投影列 `run_kind TEXT NOT NULL DEFAULT 'turn' CHECK (run_kind IN ('turn', 'task', 'worker', 'legacy_supervised'))`、`parent_run_id TEXT`、`item_uid TEXT`、`worker_job_id TEXT`、`pause_reason TEXT`、`requires_user_decision INTEGER NOT NULL DEFAULT 0`；**v43 Backfill 必须执行 `UPDATE executions SET run_kind = 'legacy_supervised' WHERE mode = 'supervised'`**，杜绝老任务被错误投影为 `turn`。

---

## 8. 关键子系统工程规格

### 8.1 `WorkspaceLeaseManager`：不可变归属证明、安全复用矩阵与清理协议

#### A. 不可变磁盘归属凭证（解决原地删除重建防伪）
新建任何 `WorkspaceLease` 时，在完成 `git worktree add` 后立即向 `<git_admin_dir>/moshi-lease`（位于 Git 管理的 `<common>/worktrees/<name>/` 内，不被工作树 `git status` 污染）原子写入 `{ lease_id, lease_nonce, creation_generation, owner_kind, owner_id }`。复用校验必须**同时满足**：
1. SQLite 存在匹配租约记录；
2. 磁盘 `linked && owner === repo_common_dir && git_admin_dir 匹配`；
3. `<git_admin_dir>/moshi-lease` 存在且 `lease_id + lease_nonce + creation_generation` 精确一致。
不再依赖易被 APFS 复用或 NFS/overlayfs 缺失的 inode/btime。

#### B. Worktree 归属复用矩阵（保护 `Worktrees.test.ts:110-125`）

| 场景 | 是否允许自动复用 | 处理规则 |
| --- | --- | --- |
| 满足三重要素（DB 租约 + Git 双向登记 + `<git_admin_dir>/moshi-lease` 一致），用户/Agent 切到了新分支（如 `moshi/92410527-mr1485`） | **✅ 允许** | 直接复用；静默同步 `current_branch`、`head_oid`、`detached = 0` |
| 同上，但处于 `detached HEAD` | **✅ 允许（带保护）** | 检测全套中间态（`rebase-merge` / `rebase-apply` / `MERGE_HEAD` / `CHERRY_PICK_HEAD` / `REVERT_HEAD` / `sequencer` / `BISECT_LOG` / 未合并索引 / 子模块中间态）；处于未完成操作时拒绝盲跑并提示 `WORKSPACE_MID_REBASE`；清理前对无分支提交打保护 ref |
| 历史存量兼容（升级前已有 `conversations.workspace_json.worktree.path` 但尚无 `moshi-lease` 文件） | **🟡 仅在首次确认或满足严格锚点后补签** | 若 `path === saved.path`、位于 `worktreeRoot`、不被其他对话引用且当前分支等于 `saved.branch`：一次性写入 `moshi-lease` 并建租约；若历史目录**分支已漂移且无 `moshi-lease` 凭证**（如已卡死的旧 MR `!1485`）：弹出一次性「确认认领该工作区」操作卡片（或显式 CLI/按钮），确认后再签发 `moshi-lease`（宁可多点一次确认，绝不误接管用户目录） |
| 磁盘存在同仓、同名候选目录但无租约与 `moshi-lease` 凭证 | **❌ 拒绝** | 抛出 `LEASE_OWNERSHIP_UNPROVEN`（确保 `Worktrees.test.ts:110-125` 全绿） |
| 原租约路径被删后原处重建新 worktree（`moshi-lease` 缺失或 `lease_nonce` 不匹配） | **❌ 拒绝** | 抛出 `LEASE_OWNERSHIP_UNPROVEN`，禁止自动复用、提交或复位 |
| 属于休眠/归档对话、主仓库 checkout（`!linked`）、异仓目录、locked-missing 或 Git 登记冲突 | **❌ 拒绝** | 严格拒绝并给出操作指引 |
| 群聊 `attempt` 租约切换到了其他分支 | **❌ 禁止自动提交** | `commitAttempt()` 强校验当前分支仍等于 `initial_branch`，不匹配拒绝 `git add -A` |

#### C. 缺失重建、双基线重锚与 `.worktreeinclude` 完整清理
- **目录被删后重建**：仅对有明确租约记录的 `sticky_branch` 按 `current_branch` 重建；若原分支已删且 `head_oid` 仍可达则以 detached 恢复并明确告知，不可达则转人工确认。**只读轮次绝不触发自动 fetch、abort、checkout 或清锁**。
- **双基线分离**：区分 `original_base_oid`（任务最初审计基线，永不覆盖）与 `comparison_base_oid`（每次 `reconcile` 检测到 rebase/上游前进时按 `git merge-base HEAD <upstream_or_default_branch>` 更新，用于准确 Diff 展示）。
- **`.worktreeinclude` 精确清理**：拷贝时拒绝符号链接，写入 `workspace_lease_includes(lease_id, creation_generation, rel_path, sha256, size_bytes)`。由于 `git status --ignored=matching` 会把整个被忽略目录折叠为单条目录项（如 `Worktrees.test.ts:250-276` 的 `local/`），清理器必须**递归枚举实际普通文件**，逐文件校验相对路径、非符号链接、大小与 SHA-256 全部与清单一致，并在删除前二次核验 `moshi-lease` 与无活跃引用；无法完整枚举或存在未知文件时保守拒绝。统一接入 Desktop、`mobile-worktree-cleanup.ts` 以及现有 `worktree-cleanup/worktree-cleanup-service.ts:427-502` / `worktree-cleanup-script.ts`。

---

### 8.2 四级互斥锁层级与崩溃恢复协议（精简收敛 · 修正 A2/A3/A4/A5）

**强制加锁顺序（7 级收口为 4 级，严禁反向加锁）**：
```text
1. Runtime Owner (OS 内核文件锁证明进程存活 + DB runtime_owners.owner_epoch 单调代际)
   ↓
2. Slot Serialization (进程内按 (conversation_id, bot_id, session_slot) 串行 + 持久化 Queue Claim)
   ↓
3. Repo Metadata Mutex (进程内按 host_identity + repo_common_dir，带显式超时，仅包住 fetch / worktree / ref 操作)
   ↓
4. Checkout Writer Lock (持久化 checkout_writers(host_identity, checkout_root) + fencing_token + writer_pid/writer_pgid/writer_started_at；与 workspace_leases 解耦，覆盖关闭 worktree 的项目目录、临时目录与 Bot Home)
```

- **交互回复一律带外（修正 A5）**：审批、提问、选择、计划确认与 Checkpoint「继续」**绝不进入 FIFO 队列**（从 `control_kind` 删除 `approval_reply` / `answer`），直接带外送达当前等待的轮次，彻底消除“用户追加消息 M1 阻塞回答 A1”的自锁。
- **持久化进程身份（修正 A4）**：启动 Claude/Codex 子进程（含 `detached` 进程）时，在 `checkout_writers` / `turn_runs` 落盘 `writer_pid`、`writer_pgid`、`writer_started_at`，确保重启恢复可独立核验旧进程是否真正退出。
- **区分「续接」与「重放」（修正 A8）**：支持在 `resumeWorkOnRestart` 开启时对可恢复原生会话做至多 1 次受控续接（恢复原生线程并发继续提示），但严禁盲目重放原始写指令。
- **保持 `executions` 权威 + 旧列兼容硬约束（修正 F1）**：`executions` 继续作为核心执行权威表（`turn_runs` 作其 1:N 子表去 `UNIQUE`，`task_runs` 作同主键扩展表）；`executions.mode / state / waiting_for` **只写现有字面量**（防 `crates/elo-bots/src/store.rs:376-410` 严格枚举解析崩溃），新语义一律写入新增列（`run_kind / pause_reason / requires_user_decision`）。

- **绝不跨异步 I/O 持有 SQLite 事务**：每步状态推进都是短事务 CAS。
- **物理写入与长暂停分离**：
  - 交互轮次 `waiting_approval` 且进程仍存活时保持 Checkout Writer Lock；无头任务（`unattended = 1`）按 Fail-Fast 或 60s 超时释放锁并转 `needs_you`；
  - **长程 `Checkpoint` 暂停与 `waiting_usage_limit` / `waiting_connector` 必须先确认写入进程安全停止并释放 Checkout Writer Lock**（工作区继续保留，恢复时由 `reconcile()` 重新核验 `head_oid` 与脏状态）；
  - Mobile Git 写操作（`mobile-git-actions.ts:174-205`）、桌面 Git 操作、清理服务与 `continueInTerminal` 接入同一 Checkout Writer Lock 查询，冲突返回 `WORKSPACE_WRITER_BUSY`。
- **崩溃与重启恢复（`RuntimeRecoveryCoordinator`）**：
  - 启动先竞夺 `runtime_owners` 租约（若旧实例租约未过期且 PID 仍存活，拒绝抢占并报错/只读退出，**严禁仅凭 `owner_instance_id !== currentInstanceId` 断定旧实例已死**）；
  - 接管成功后扫描孤儿状态：本机确认旧进程已退出的租约释放 `writer_turn_id`；远程 `WorkerAttempt` 置 `quarantined` + `disconnected → reconciling`；队首 `sending` 标 `unconfirmed`（Owner 阻塞，带 `dedupe_key` 外部/自动化按幂等策略对账）。

```mermaid
sequenceDiagram
    participant O as RuntimeOwner
    participant Q as SessionQueue
    participant S as BotSessionPool
    participant R as RepoMetaLock
    participant L as WorkspaceLease
    participant B as AgentBackend
    participant Rec as RuntimeRecovery

    O->>Q: 1. 校验 owner_epoch -> CAS claimHead(slot) = sending
    Q->>S: 2. acquireSessionOwner(sessionId, epoch+1)
    S->>R: 3. short critical section: fetch / ensure worktree
    R-->>S: release RepoMetaLock
    S->>L: 4. acquireWriter(leaseKey, turnId, fencingToken+1)
    L->>B: 5. run(turn, securityContext, fencingToken)
    Note over B,Rec: 假设此处主进程崩溃重启
    Rec->>O: 校验旧实例退出/租约过期 -> 升迁 owner_epoch+1
    Rec->>Q: sending -> unconfirmed (Owner阻塞 / 外部dedupe对账)
    Rec->>L: 本机确认进程已退 -> 释放 writer_turn_id; 远程失联 -> quarantined
```

---

### 8.3 `TurnSecurityContext`、跨主体隔离与安全威胁模型（解决 P0-3 / R2-P0-3）

1. **持久化且不可级联丢失的 `TurnSecurityContext`**：
   - 每轮创建 `TurnRun` 时在同事务写入 `turn_security_contexts`（含具体 `principal_id`、`principal_kind`、`binding_id`、`session_slot`、`has_untrusted_context`、`read_only`、`allowed_tools_json`、`readable_scopes_json`、`grant_epoch`），彻底取代内存 `nonUserDirectExecutions` Set，且不随 `ephemeral` 会话 GC 级联删除。
2. **严格按 `(conversation_id, session_slot)` 物理隔离外部渠道与 Owner 私聊**：
   - 每个外部 `ChannelBinding`（`chat_threads`）拥有独立 `dedicated_conversation_id` 与 `session_slot = "ext:" + bindingId`（历史存量拆出或按 `messages.session_slot` 严格过滤）。
   - **所有数据读取路径统一强制按 `(conversation_id, session_slot, principal_id)` 过滤**：包括 ContextBuilder 最近消息、附件/图片列表、活跃 `BotItem`、`bot_messages_fts` 检索以及跨 Provider 上下文交接。
   - 外部线程严禁注入 Owner 私有 `MEMORY.md` 或跨对话历史；`replyCaptures` 改按 `turnId` 建键；**跨安全主体（不同 `principal_id` 或 Owner ↔ 外部）默认禁止上下文交接**，若需引入外部/Forge 原文必须走资料包装（`MATERIAL_NOTE`）并置 `has_untrusted_context = 1`（且历史已混入外部文本的会话后续轮次持续继承 `has_untrusted_context = 1` 直至显式 `/new` 边界）。
3. **杜绝稳定 MCP Token 跨轮/跨主体越权**：
   - 稳定 Session Token **仅允许在相同 `principal_id`（不仅 `principal_kind`!）、相同 `session_slot`、相同 `read_only` 边界且单进程串行执行**的轮次间复用（最大 TTL 1 小时，在 `evictSession` / 进终端 / 权限变化时立即轮换）；
   - `tools/list` 返回当前槽位超集，每次工具调用前与审批返回后**二次校验 `TurnSecurityContext`**，越权返回 `-32001 SCOPE_DENIED_THIS_TURN`。
4. **安全策略独立评审（不混入 Phase 0）**：
   - `memory_*` / `item_*` / `kb_*` 的 `auto` 模式放行仅限 `principal_kind === "owner"` 且 `has_untrusted_context === 0`；
   - `tasks_overview / list_tasks / list_executions` 必须先在 `MoshiLookup` 补齐 `botId / conversationId / principal` 强制作用域过滤后再评审开放；
   - 外部 `needs_you` 与 `elo://run/<id>` 深链默认仅对已鉴权 Owner 展示完整工具输出与 Diff，外部线程只返回脱敏摘要。

---

### 8.4 `SessionTransitionPolicy`、中途切换体验与下一任务衔接（吸收 T3 Code · 修正 D10）

#### A. 按真实后端能力协商的纯函数决策表（修正 R2-P0-4）
`SessionTransitionPolicy.decide(current, requested, capabilities)` 保持**纯函数**（绝不在决策中回调异步 adapter）。新增 `SessionSelectionCapabilities` 实事求是刻画各后端能力：

```ts
export interface SessionSelectionCapabilities {
  modelChange: "per_turn" | "session_control" | "restart_resume" | "unsupported";
  effortChange: "per_turn" | "session_control" | "restart_resume" | "unsupported";
  resume: "supported" | "negotiated" | "unsupported";
  enforcesReadOnly: boolean;
  warmPool: boolean;
  images: boolean;
  reportsContextUsage: boolean;
}
```

- **当前仓库实测基线与演进**：
  - **Codex**：目前 `model`/`effort` 均在 `warmSessionFingerprint`（`native-backends.ts:47-48`），默认走 `evict_and_resume`；待 Phase 3B 对 app-server 探测验证支持 `turn/start` 按轮覆盖并把 `model`/`effort` 移出指纹后，可升级为 `per_turn`（`apply_on_next_turn`）；支持 `images`（仅本机）。
  - **Claude**：当前通过 CLI 启动参数传 `--model` / `--effort`（`native-backends.ts:962-963`），默认走 `restart_resume`（`evict_and_resume`，保留 `native_session_id`），不虚构零重启承诺。
  - **ACP**：每轮新进程 + `session/set_config_option` 切模型（`acp-backend.ts:199-208`），`modelChange = "session_control"`、`enforcesReadOnly = false`、`images = false`；`effort` 仅当目标 Agent 声明 `thought_level` 配置选项时启用，否则声明 `unsupported` 并在 UI 置灰。

| 变更场景 | 纯函数决策动作 | 边界处理规则 |
| --- | --- | --- |
| 目标后端不可用 / `readOnly && !capabilities.enforcesReadOnly` / 含图片且 `!capabilities.images`（无明确降级确认） | `reject` | 返回 `BACKEND_CAPABILITY_UNSUPPORTED`，保留原配置 |
| `inTerminal === true` | `reject` | 返回 `SESSION_IN_TERMINAL` |
| 上一轮 `acceptance_state === "sent_unknown"` | `reconcile_required` | 禁止启动新轮次或静默重放 |
| 同主体 `principal_id`、同 `continuationKey`、同权限与非泄露运行时版本指纹（含 `mcpGrantEpoch` / `envVersion`）、同 `model/effort` | `reuse` | 命中暖进程；若 `preambleRevision` 变化，前置紧凑增量补丁 |
| 仅改 `effort` 或同 Provider 改 `model` | 查 `capabilities.effortChange / modelChange`：<br>• `per_turn` → `apply_on_next_turn`<br>• `session_control` → `switch_model_in_session`<br>• `restart_resume` → `evict_and_resume`<br>• `unsupported` → `reject` | 诚实按能力执行，覆盖 `effort` 切回 `auto` 与目标模型不支持原 effort 时的降级提示 |
| `readOnly` / `autoMode` / `fullAccess` / `mcpToken` 轮换 / `returnFromTerminal` | `evict_and_resume` | **保留同一 `cwd` 与 `native_session_id`**；异步驱逐确认旧进程退出后冷启 resume；**取消旧进程上失效的挂起服务端审批并在 resume 提示中明确告知 Agent 该操作未执行** |
| 同主体跨 Provider / 跨账号 / 切主机 / 切项目 `cwd` | `evict_and_fresh_with_handoff`（若目标 `continuationKey` 有有效旧游标则 `evict_and_resume_with_delta`） | 异步驱逐旧进程，按下方双策略预算受控交接 |
| **跨安全主体（不同 `principal_id` 或不同 `session_slot`）** | `evict_and_isolated_fresh` | **新建完全隔离线程，默认不传递任何私有历史上下文** |

#### B. 中途切换与「下一个任务 / 排队消息 / 后台 Worker」的 5 条衔接规则
1. **运行中不误杀（安全降级除外）**：执行中修改 `model` / `effort` / 权限升级，不强杀当前运行轮次，新配置写入 `bot_sessions.target_*` 应用于下一轮；**安全降级（切为 `readonly`）立即吊销写权限、关闭挂起审批并中止违规写操作**。
2. **排队消息安全跟随（保留原始意图与现有安全护栏）**：
   - 仅允许**非扩权**的默认配置变更（普通消息的默认 `model` / `effort` 或降为 `readonly`）在出队时自动跟随 `bot_sessions.target_*`；
   - **显式保留原始意图**：单条消息显式 Pin 的 Agent/模型/只读要求、`replyToExecutionId`、审批/提问回答、task/stage 附件、以及排队的斜杠控制项（`/new`、`/model`）均按 FIFO 原位置与原意图执行；
   - **保留既有安全暂停（`BotSupervisor.ts:1213-1228`）**：发生权限扩大、换主机、换账号或换项目 `cwd` 时，排队项暂停等待用户确认；图片附件记录 `attachment_delivery_state (pending → dispatching → accepted → consumed | unknown)`，禁止在 `unknown` 态盲目重发或丢弃。
3. **后台 Worker 独立完结 + 新模型接手回报（Phase 5A 验收）**：Bot Home 主对话中途切模型/思考深度时，已在运行的 `WorkerJob` 按 `locked_provider/model/effort` 跑完不被打断；`worker_report` 经 `channel_inbox` 唤醒主对话时，由切换后的新配置接手决策下一个任务。
4. **时间线显式分割线（`modelSwitch`）**：基于 `turn_runs` 持久化的**实际生效** `(effective_provider, effective_model, effective_effort)` 与上一条有效可见轮次比较，按 `turn_id` 唯一生成可选展示字段 `modelSwitch: { from, to }`（与图片/引用/审批元数据共存；未实际启动的配置改动不产生分割线）。
5. **`RestartBackgroundNote` 与 `/new` 上下文边界**：中断续接时明确区分「已确定停止 / 仍在运行 / 已失联 / 状态未知 / 已确认完成 / 含未知外部副作用」，严禁把未知状态误报为“已停止”；`/new` 推进 `bot_sessions.context_boundary_seq` 并废弃旧线程恢复资格。

#### C. 每线程 `ProviderThreadCursor` 与作用域隔离双策略交接（修复 R2-P0-3）
- 每个可恢复 `(session_id, continuation_key)` 在 `provider_thread_cursors` 独立维护 `last_delivered_seq`（含已接收但失败的轮次，作为下界防重放指令）与 `last_completed_seq`（已成功提交轮次）。
- **所有历史提取一律按 `(conversation_id, session_slot)` 过滤**，绝不跨槽位读取。
- **缺口检测修正**：因 `messages.seq` 是全库全局自增（`database.ts:222`），同对话内序号天然不连续，**废弃 `MIN(seq) > last + 1` 公式**；改为检查 `last_delivered_seq` 对应的消息行在本 `(conversation_id, session_slot)` 是否仍存在且 `retention_generation` 未递增。
- **双策略受控交接**：
  1. **`delta_since_target_last_seen`**：仅当恢复已有目标线程（如 `Claude → Codex → 切回 Claude` 且目标游标仍在最新 `context_boundary_seq` 之后且无裁剪缺口）时，提取 `seq > target.last_delivered_seq` 的本槽位可见增量；
  2. **`full_thread_summary`**：首次切到新 Provider、超过 `/new` 边界或检测到历史裁剪时，从 `context_boundary_seq` 起生成受 Token/Byte 双预算上限截断的结构化摘要（超大工具输出按上限截断）。含外部/Forge 原文时按资料注入并强制置 `has_untrusted_context = 1`。

---

### 8.5 原生 Backend 副作用安全与具备退出证明的异步 `evictSession`（解决 P0-6）

1. **异步 `evictSession` 契约**：
   ```ts
   evictSession?(key: { sessionId: string; cwd?: string }, expectedEpoch: number): Promise<{
     state: "exited" | "not_in_pool" | "unknown";
     exitCode?: number | null;
   }>;
   ```
   - 明确区分 `"exited"`（等待 OS 进程实际退出回调 / exitCode 确认）与 `"not_in_pool"`（仅表示内存池未命中，调用方须叠加检查 DB 中无同 session 活跃运行记录后才可判定无旧写者）；返回 `"unknown"` 时严禁交出终端或启动第二写者。
2. **Codex / Claude / ACP 失败分类矩阵（禁止未知态盲重放）**：

| 失败阶段 | 可否自动重试/新建 | 规则 |
| --- | --- | --- |
| `ready()` / 进程启动前失败（确认未发送用户指令） | ✅ 可冷重试 1 次 | 销毁坏暖条目后重建 |
| `thread/resume` / `session/resume` 明确拒绝（尚未发送 `turn/start`） | ✅ 可受控新建线程 | 发送 `input.freshPrompt ?? input.prompt`（修复 `acp-backend.ts:186` 丢 Preamble） |
| `turn/start` 或 Claude 用户输入已发出但超时/断线（**即便尚未收到首个非 `system/init` 事件**） | ❌ **严禁自动重放** | `acceptance_state = "sent_unknown"`，返回 `TURN_ACCEPTANCE_UNKNOWN`，进入对账或人工确认 |
| 收到首个非 `system/init` 事件后失败 | ❌ **严禁自动重放** | 修复 `native-events.ts:89-91` 不把 `system/init` 误判为 `turn_started`（修复 `startup_stalled` 漏报），`acceptance_state = "accepted"` |
| ACP 请求 `readOnly: true` | ❌ **明确拒绝** | 保持 `enforcesReadOnly: false` 诚实声明 |

3. **内部审核统一入管**：`executions/ConclusionInspector.ts:32` 与 `CrossReviewer.ts:36` 全部改为经由 `SessionExecutionPipeline` 执行，受同一 `TurnSecurityContext`、`owner_epoch` 与成本/审计账本约束。

---

### 8.6 双 Forge（GitHub + GitLab）、安全本地一键接入与飞书 WebSocket 协议

1. **统一结构化 `ForgeSubject`（复用既有 `parseMergeRequestRef`）**：
   - 统一封装 `src/shared/bot-items.ts:169-175` 已有的 `parseMergeRequestRef` 与 `parsePullRequestRef`，保留完整实例身份：
   ```ts
   export interface ForgeSubject {
     provider: "github" | "gitlab";
     instanceId: string;        // canonical "https://git.example.test" or "https://corp.example:8443/gitlab" (含端口与子路径!)
     webBaseUrl: string;
     apiBaseUrl: string;
     repositoryId?: string;
     repositoryPath: string;    // "owner/repo" | "acme/platform/demo-service"
     number: number;
   }
   ```
2. **版本化 Forge 事件与防过时修改**：
   - 扩展 `forge-snapshot.ts` 的 `ForgeEventKind` 增加 `head_changed`、`check_completed`、`pipeline_completed`、`review_thread_created/updated/resolved`、`mergeability_changed`，所有事件携带 `headSha`；同时纳入既有 `repo_rule_pending_events`（`repo-rule-store.ts:188-214`）的可靠消费与重校验语义。
   - Worker 恢复或执行外发前强制复核远端当前 `headSha` 与 `state`，发生 force-push 或已合并时旧授权作废。支持 **1 PR/MR → N Items** 独立游标。
3. **D6 外部写操作细分授权矩阵**：

| 操作 | 默认授权策略 | `channel_outbox.operation_key` 防重放锚点 |
| --- | --- | --- |
| 拉取 Diff / CI / 评论 / Checks | 读取授权（自动放行） | — |
| 隔离 Worktree 内本地修改与测试 | 项目写入授权 | `workspace_lease_id` |
| 在 GitHub / GitLab 发表评论 | **显式确认**（除非该 Bot/仓库显式开启自动回复；与 `forge-replies.ts` 走同一 `channel_outbox`） | `forge_comment:<subject>:<headSha>:<content_sha256>` |
| 提交 Review / Approve / Request Changes | **独立显式确认**（不可由评论授权推导） | `forge_review:<subject>:<headSha>:<verdict>` |
| `git push`（常规分支）/ 创建或更新 PR/MR | **外部写授权**（受仓库/分支白名单或单次确认约束） | `forge_push:<repo>:<branch>:<headSha>` |
| `git push --force` / 改写受保护分支 | **高风险硬确认**（Auto 不可跳过） | `forge_force:<repo>:<branch>:<oldSha>:<newSha>` |

4. **Orca 风格本地一键接入 GitHub / 自托管 GitLab（安全加固版 · 解决 R2-P0-1 / R2-P0-2）**：
   - **最小工具入参 & 服务端决定 Host（杜绝提示词注入钓鱼）**：
     - `connector_offer` MCP 工具**只接受 `{ provider, sourceMessageId, linkIndex }`**；服务端严格从当前对话中 Owner 本人发送的 `sourceMessageId` 原文重新解析 `ForgeSubject`，**忽略任何模型传入的 `host` 或 `pendingTurnId`**；挂起轮次取自服务端 `TurnSecurityContext.turn_id`（每轮最多 1 张未决卡片）。
     - **仅当 `principal_kind === "owner"` 且来源为 App 或 iOS 时**才渲染可交互 Connect 卡片；外部线程（Slack/飞书/PR 评论等）只回复“需要 Owner 接入”，并升级为 Owner 的 `needs_you` 事项（严禁把 Owner 本机凭据暴露给外部请求）。
     - 对**首次出现的自托管 Host**，必须在 Moshi 原生 UI 显式弹出主机信任确认（展示 ASCII/punycode 主机名、完整 `webBaseUrl` + `subfolder`，对与已知主机拼写近似的域名给出高危告警），用户确认后才允许打开浏览器或发送任何校验请求。
   - **三层安全认证路径（严禁使用 `request_secret`！）**：
     1. **Tier 1 · 本机已登录 CLI 一键收编**：
        - **GitHub**：探测 `gh auth status`（明确告知会联网校验）并列出账号；点击「一键接入」后在 `AS_ACCOUNT` 下通过 **`gh api user`** 验证身份并展示 Token 权限 scope，严格保持 `github-cli.ts:3-6`“Token 不进 Moshi 内存”的不变量（不改用 `fetch` 拿 Token）。
        - **GitLab**：沿用 `gitlab-cli.ts:1-10,463-485` 离线解析 `glab config.yml`/Keyring，命中后通过受控 `GitLabClient`（`redirect: "error"` HTTPS）校验。
     2. **Tier 2 · 零凭据泄漏原生引导**：
        - **GitHub**：新增**流式、可取消命令执行器**（克服现有 `host-command.ts:50-64` 仅退出后返回且 30s 超时的限制），固定 argv 执行 `gh auth login --web --hostname=<normalizedHost>`（主机名先经严格正则校验并防 `-` 选项注入），实时把 8 位 Device Flow 码展示在原生卡片上；若系统 Keyring 不可用可能回退明文文件，必须显式提示并按策略拒绝不安全降级。
        - **GitLab（含自托管如 `git.example.test`）**：**统一走原生 PAT 卡片（不调用违反 `gitlab-cli.ts:6-10` 离线不变量且可能写明文 `config.yml` 的 `glab auth login`）**。生成带 `subfolder` 与版本回退的预填 PAT 创建深链——**默认最小权限 `scopes=read_api,read_repository`**（仅当该 Bot 开启 D6 写能力时申请 `api`）。PAT 输入框为 **Moshi 原生组件 → IPC → `ConnectorCredentialService` / `gitlabHostSave` → `GitLabClient.saveHost`**，直写 `referenceForConnector("gitlab", baseUrl)`；**PAT 的值、临时文件路径、句柄绝不落盘、绝不返回 MCP 结果或进入 Agent 环境**。
     3. **Tier 3 · 一次性 `PendingConnectorIntent` 校验与续跑**：
        - 接入成功后自动发现可访问 Org/Group（须用户确认后才扩大 Bot 可达范围）；
        - 服务端通过 CAS 消费 `pending_connector_intents(offer_id)`（校验 `state='pending'`、未过期、主体一致、`session_epoch` 与 `expected_head_sha` 有效、原轮次未取消且无未知副作用），重签发新 `grant_epoch` 且置 `has_untrusted_context = 1` 后经 `channel_inbox` 续跑原轮次；**账号接入本身绝不附赠 D6 任何写操作授权**。

5. **全新飞书 WebSocket Connector 协议边界（Phase 5E 独立交付）**：
   - 基于飞书开放平台长连接 SDK（免公网 Webhook），区分 `tenant_key / app_id / chat_id / root_id / open_id`，以 `event_id` 写入 `channel_inbox.dedupe_key` 去重，过滤 `sender_type === "app"` 防回环；
   - 断线重连后基于已验证的飞书历史拉取 API 按线程窗口补拉并按 `event_id` 幂等合并；流式卡片失败降级为最终文本；本轮 `QUIET` 静默撤回占位；交互按钮绑定 `outbox_id + fence_generation` 一次性消费。

#### 关键端到端时序图（完整 4 张）

> 时序图 1（7 级锁与崩溃恢复）见 §8.2；下方补齐时序图 2（外部渠道收发）、时序图 3（多事项与 WaitEngine）与 **时序图 4（远程 Worker 断线、重连与对账）**。

**时序图 2：外部渠道崩溃安全收发 + 独立对话隔离**
```mermaid
sequenceDiagram
    participant Ext as Slack / Feishu / GitHub / GitLab
    participant GW as ChannelGateway (Inbox/Outbox)
    participant Pipe as SessionExecutionPipeline
    participant Lease as WorkspaceLeaseManager
    participant W as WorkerJob (Home) / Direct (Project)

    Ext->>GW: 事件到达 (dedupe_key)
    GW->>GW: Tx1: 写 channel_inbox(received) + 查/建 chat_threads(dedicated_conv, ext:<id>)
    GW-->>Ext: 落库成功后才 ACK
    GW->>Pipe: Tx2: inbox(dispatched) + TurnRun + TurnSecurityContext(ext, has_untrusted=1)
    Pipe->>W: Home模式异步写 worker_jobs; 单仓直连 Lease
    W->>Lease: acquireWriter(lease_id, fencingToken) + 校验 moshi-lease nonce
    W-->>Pipe: 完成回报 (outcome / QUIET)
    Pipe->>GW: Tx3: 写 channel_outbox(operation_key, expected_fence_gen)
    GW->>Ext: 校验 fence_gen 与 headSha 授权 -> 发布
    alt 发布成功
        GW->>GW: outbox=confirmed + delivery_receipt(external_id)
    else 超时/崩溃结果未知
        GW->>GW: outbox=unconfirmed (严禁盲重发，进入对账)
    end
```

**时序图 3：多事项并发 + WaitEngine 原子唤醒 + `needs_you` 决策升级**
```mermaid
sequenceDiagram
    participant Owner as Owner (Desktop / iOS)
    participant Bot as Bot Home Session
    participant Items as BotItems & WaitEngine
    participant W1 as Worker 1 (Local)
    participant W2 as Worker 2 (Remote)

    Owner->>Bot: 盯 PR #42 的 CI，同时修 iOS 断线重连
    Bot->>Items: item_add(#1) + armWait(subject=pr:gh#42, budget=B1)
    Bot->>W2: worker_start(op_id) -> 立即返回 jobId (非同步等待!)
    Bot-->>Owner: 一行确认已开始

    Note over Items: check_completed(failed) 与 deadline 竞态到达
    Items->>Items: Tx: CAS bot_waits(armed->firing->fired, ver+1) + 唯一 wake_delivery + 扣减 B1(1/2)
    Items->>Bot: 经 channel_inbox 异步唤醒
    Bot->>W1: worker_start(fix) + 重挂 Wait(继承同一 budget_id=B1)
    Bot-->>Items: outcome=QUIET (不打扰 Owner)

    Note over W2: 远程 Worker 需方案拍板
    W2->>Bot: 异步 worker_report 经 channel_inbox 唤醒
    Bot->>Items: item_set(#2, status='needs_you', ask+options)
    Items-->>Owner: 推送 Needs You 卡片至 Desktop & iOS
```

**时序图 4：远程 Worker 托管、断线离线、重连对账与恢复（Phase 5F 前置协议）**
```mermaid
sequenceDiagram
    participant Ctrl as Control Plane (Mac / Headless TS)
    participant Lease as workspace_leases (SQLite)
    participant RD as Remote Executor (worker.job.v1)

    Ctrl->>Lease: 预留租约 (host=remote-linux, state=active)
    Ctrl->>RD: submit(jobId, attemptId, operationId, gen, policy)
    RD->>RD: 远端落盘记录 + 启动受管进程 + 写事件日志(seq=1..N)
    RD-->>Ctrl: ACK accepted

    Note over Ctrl,RD: MacBook 合盖 / VPN 断开 30 分钟
    Ctrl->>Lease: 连接断开 -> state=quarantined, attempt=disconnected
    RD->>RD: 已授权本地编译/测试继续运行; 若需 Owner 审批则远端暂停等待
    RD->>RD: 进程结束 -> 远端落盘最终结果(seq=1..M, exitCode=0)

    Note over Ctrl,RD: MacBook 重新连上 Uplink / SSH
    Ctrl->>RD: getStatus(jobId, attemptId) (严禁直接建新 Attempt!)
    RD-->>Ctrl: status=succeeded, lastSeq=M
    Ctrl->>RD: readEvents(jobId, attemptId, afterSeq=lastSyncedSeq)
    RD-->>Ctrl: 补齐增量事件 + 产物摘要
    Ctrl->>Ctrl: 幂等写入 channel_inbox(dedupe=worker:<attemptId>:<seq>) + ackEvents(M)
    Ctrl->>Lease: 确认远端进程已退 -> quarantined -> active / released
```

---

### 8.7 长期运行、周期机械任务自愈与 7×24 常驻保障（修正 D9）

#### A. 工作区复位策略三级分离（权威挂在 `bot_schedules.reset_policy` 与 `workspace_leases.reset_policy`）

| `reset_policy` | 适用场景 | 每周期启动前行为 | 分支分叉 / 脏状态自愈规则 |
| --- | --- | --- | --- |
| **`ephemeral_fresh`** | 机械巡检、只读扫描、常规 Cron（默认） | 先拿 **Repo Common-Dir Lock** 做 `git fetch` 固定 `resolved_base_oid`；只读任务优先用 detached checkout，写任务用唯一分支 `moshi/job-<scheduleId>-<runKey>`（杜绝同日多次撞名）；**`fetch` 失败不得静默使用过期本地基线** | 必须先交付产物（Push / 报告 / 备份 ref）且确认无活跃子进程与未知副作用后才回收目录 |
| **`reusable_clean_reset`** | 重编译/大依赖仓库周期任务（C/C++ 数据库、Arrow 等需保留构建缓存） | 复用 `bot_schedules.active_lease_id`；大构建缓存默认放受控目录外（`WorkspaceCachePolicy` 声明 `managedPaths`/`maxBytes`/`retentionDays`）；工作树内仅在无未保存人工改动时执行安全复位：`git reset --hard <resolved_base_oid> && git clean -fd`（**不用 `-x`**，保留被忽略的构建缓存） | 见下表全状态矩阵：任何未提交改动 / `ahead > 0` / `diverged` **绝不静默丢弃**；最多允许创建 **1 个**溢出隔离 worktree（`overflow_lease_count <= 1`），若再次分叉直接触发计划级熔断并报 `needs_you`，防止磁盘与目录无限膨胀 |
| **`sticky_branch`** | 交互式对话、持续修同一个 PR/MR（D1） | 保留当前分支、本地提交与未提交改动，绝不自动 reset；只读轮次绝不触发 fetch/abort/checkout | 仅静默同步 `current_branch` / `head_oid`；遇中间态报 `WORKSPACE_MID_REBASE` |

**`reusable_clean_reset` 完整 Git 状态决策矩阵**：
- `clean + behind` → 固定 OID 快进或安全 reset；
- `clean + ahead` / `diverged` / `dirty` / `staged` / 非缓存未跟踪文件 / 子模块改动 → 先对已提交对象打唯一保护 ref `refs/moshi/backup/<leaseId>/<opId>`（如含未提交改动则**完整保留原目录**并将其置 `quarantined → superseded`，不自动覆盖）；在 `overflow_lease_count < 1` 时为新周期另建隔离 worktree 并更新 `bot_schedules.active_lease_id`，同时发一次 `needs_you`。
- `no upstream` / `unborn` / `shallow` / 缺失对象 → 拒绝猜测基线，报 `WORKSPACE_CORRUPTED`；
- `remote unreachable` → 进入可恢复等待状态，**不计入工作区预检失败熔断**。

#### B. Pre-Run Preflight 安全红线（修正 R2-P0-5）
1. **禁止盲目删除未知 Git 锁**：
   - 所有锁路径一律通过 `git rev-parse --git-path <name>` 解析（覆盖链接 worktree 私有 `index.lock`、`HEAD.lock` 及共享 `packed-refs.lock`、`refs/**/*.lock`、`config.lock`、`gc.pid`）。
   - **默认严禁自动删除任何 Git 锁文件**（macOS/Linux 进程扫描看不到容器/VM/NFS、长钩子可超过 5 分钟、Git Lockfile 允许关闭 fd 后继续持锁）；**`sticky_branch` 永不自动删锁**。
   - 仅当运行时能证明该锁由**本机同一 profile 管理的指定操作创建、存储为本地非网络文件系统、且对应全部子进程已确认退出**时才允许受控恢复；其余一律返回 `WORKSPACE_WRITER_BUSY` 或进入 `quarantined`（机械任务可按溢出上限新建独立工作区继续跑）。
2. **中间态完整检测与归属证明**：检测 `rebase-merge`、`rebase-apply`、`MERGE_HEAD`、`CHERRY_PICK_HEAD`、`REVERT_HEAD`、`sequencer`、`BISECT_LOG`、未合并索引与子模块中间态；**仅当能证明由当前机械任务自身发起且无人工改动时**才允许先打保护 ref 再自动 `abort`，否则报 `WORKSPACE_MID_REBASE`。
3. **保护 Ref 防泄露与回收**：明确 `refs/moshi/backup/*` 与 `refs/moshi/detached/*` 仅保护已提交对象；Preflight 检测远端是否配置了 `mirror` 推送（命中则告警禁用自动保护 ref 或移至隔离 bundle）；禁止 Bot 常规 push 同步 `refs/moshi/*`；设置默认 14 天 TTL 与单仓数量上限，到期前通知用户确认回收。**绝不执行全局 `git worktree prune`**（防止误清用户未挂载磁盘上的 worktree 登记）。
4. **周期产物出口**：周期写任务必须显式配置产物出口（只读报告 / 推送到指定周期分支 / 归档 patch），避免每轮本地提交却不推送导致下一轮必判 `ahead/diverged` 死循环。

#### C. 统一 `RunControl` CAS、计划级熔断与上下文管理
1. **统一 `RunControl` CAS（终结多恢复源竞态）**：`UsageLimitController`、`BotScheduler` 重试、`WaitEngine`、`Checkpoint` 继续、人工恢复、远程重连**均不可直接启动新 Turn**，只能向 `TaskRun` 控制器提交恢复意图，由统一 `CAS(state -> 'resume_claimed', version + 1)` 竞夺唯一执行权并继承原始 `root_budget_id` 与 `TurnSecurityContext`。
2. **计划级持久化熔断器（挂在 `bot_schedules`）**：
   - 按 `bot_schedule_runs` 的**完整 run**（不按 `retry_wait` 的单次 attempt）统计连续失败（默认 `>= 3`）或连续预检失败（默认 `>= 2`），持久化写入 `bot_schedules.breaker_state = 'open'`、`breaker_epoch + 1`；
   - **严格排除非故障项**：`usage_limited`、进程重启暂停、全局 `pausedAll`、`WORKSPACE_WRITER_BUSY`、网络短暂不可达与 `misfire` 跳过均**不计入**失败；
   - 告警通过 `channel_outbox.operation_key = "breaker:" + scheduleId + ":" + breakerEpoch` 去重，重启不重发；恢复全局 `pausedAll` **绝不自动闭合**已熔断计划，仅支持人工显式复位（进入 `half_open` 验证一轮成功后转 `closed`）；
   - Home 模式下周期 `run` 的成败由关联 `TaskRun` / `WorkerJob` 终态回写决定（终结 A-P1-8 语义空白）。
3. **上下文压缩与 Checkpoint 暂停**：
   - **优先依赖 Provider 原生压缩**（Codex/Claude 自身具备自动压缩）；仅在跨 Provider 切换、重建线程或新增 `AgentBackend` 统一 `contextUsage` 回调明确触达阈值时，进入 `TaskRun.state = 'compacting'` 显式子状态（要求当前无挂起审批与未知副作用），持久化幂等 `checkpoint_id` 后才建新线程，并设 compaction 失败上限防死循环；
   - 到达阶段上限进入 `checkpointing → waiting_user` 时：**释放 Checkout Writer Lock**、冻结关联 `BotItem` 的挂起 `bot_waits`（防暂停期间继续扣减预算并轰炸多条 `needs_you`），同 `item_uid` 合并为单条待决策卡片；用户点击「继续下一阶段」必须作为**带外控制动作（Out-of-Band Control）**直接触发 `RunControl` CAS，不进普通聊天 FIFO 队列（彻底消除严格 FIFO 队首自锁）。
   - 明确跨账号 Failover 属于独立受控能力（当前 `index.ts:834-854` 注入 `StructuredChatService`，Bot 侧尚未具备自动选号）；跨账号恢复前必须重新校验主体、可读范围与执行权限。

#### D. 远程 Daemon 托管与 7×24 纯 Node 无头运行时（修正 R2-P0-7）
1. **Node 运行时基线与隐藏耦合清理（Phase 1 起强制执行）**：
   - 明确 `vite.daemon.config.ts` 当前仅打包终端守护进程（`src/daemon/daemon-entry.ts` + `node-pty`，不含 SQLite/BotRuntime），不再用它误证 SQLite 可打包性；
   - 首个 7×24 Headless BotRuntime 验收基线直接对齐仓库在 `scripts/remote-daemon/node-runtime-pin.json` 已固定的 **Node 24.22.3**（原生无 flag `node:sqlite`）；
   - `src/main/bots/runtime/` 及其**全部传递依赖（含动态 `import()`）**禁止依赖 Electron；Phase 1 在 CI 中加入无 Electron、无桌面 GUI 会话的纯 Node 24.22.3 打包冒烟与启动/打开库/调度/关闭集成测试，并显式抽象以下源码中已核实的耦合点：
     - `hosts/secret-store.ts:69-82`（动态 `import("electron")` 的 `safeStorage` → 抽象 `CredentialStore`）；
     - `hosts/keychain-service.ts:81-92,165-185`（macOS 非用户会话 LaunchDaemon 下不可用登录钥匙串 → 区分桌面与无头服务凭据后端）；
     - `connectors-service.ts:367,379`（剪贴板动态 `import("electron")` → 留给 UI 适配器）；
     - `rate-limits/http-fetch.ts:522-531`（无头环境网络代理配置）；
     - `Worktrees.ts:11-18`（本机 `execFile("git")` → 注入按主机执行的 `GitRunner`）；
     - `MoshiMcpServer.ts:170-174`、`index.ts:351,1186-1209`（路径、宿主目录、看板与通知出口注入）。
2. **远程 Worker 托管（`worker.job.v1`）收口为 Phase 5F 前置子 RFC**：
   - 消除“由 Rust `elo-core` 托管”与 §6.1/§14 的内部矛盾：远端托管统一演进现有远端守护进程（`src/main/remote-daemon/`、`src/daemon/`、`crates/moshi-daemon/`，且覆盖远程 macOS 打包目标，不局限于当前 `linux-x64/arm64`），以受管子进程方式落盘 stdio/事件日志并脱离本地 SSH 管道（合盖/断网不杀进程）；控制面 SQLite 仍为业务权威，远端持物理进程与工作区写锁。
   - Phase 5F 开工前必须先签字独立子 RFC，冻结 `worker.job.v1`（`submit` 按 `operationId` 幂等 / `getStatus` / `readEvents(afterSeq)` / `cancel(expectedGen)` / `ackEvents` / `getResult`）、Daemon 退役/空闲退出活跃任务保护（`daemon-server.ts:526-535`）、以及控制端离线时的能力分级（已授权本地编译继续；依赖本机反向 MCP `remote-mcp-bridge.ts:191-195` 或需 Owner 审批则持久化暂停等待，绝不静默跳过）。

---

### 8.8 运行时安全不变量（Runtime Safety Invariants · I1–I10）

以下 10 条不变量统领 D1–D10，任何阶段实现、测试与代码审查不得违背：

1. **I1 · 单一执行权**：同一 profile 在任一时刻最多存在一个持有有效 `owner_epoch` 的 Runtime Owner；所有执行、恢复、排队、审批、远程派发与副作用提交均须校验 `owner_epoch`；实例 ID 不同不构成旧实例已退出的证明。
2. **I2 · 工作区所有权**：工作区复用必须同时满足持久化租约记录、磁盘不可变创建凭证（`<git_admin_dir>/moshi-lease`）及当前 Git 双向登记校验；历史路径、目录名与当前分支均不独立构成所有权证明；无法确认时禁止自动复用、清理、提交或复位。
3. **I3 · 物理写入隔离**：所有改变工作区或共享 Git 元数据的操作必须经由对应层级的资源锁；数据库 fencing token 只约束运行时写回，物理进程退出必须独立确认；未知写入者、未知 Git 锁与不明来源改动一律隔离。
4. **I4 · 主体与上下文隔离**：每轮执行绑定具体 `principal_id`、来源、槽位、绑定代际、授权代际与可读数据范围；历史消息、附件、记忆、摘要、检索结果与 `ProviderThread` 遵循相同可见性规则；跨主体默认不传递私有历史。
5. **I5 · 副作用与恢复安全**：持久化明确区分 `not_sent`、`sent_unknown`、`accepted` 与 `completed`；无法证明未执行的操作严禁自动重放；所有自动恢复源经由统一 `RunControl` CAS 领取唯一恢复权，并继承原始预算与安全约束。
6. **I6 · Connector 最小权限授权**：MCP 工具仅可基于 Owner 原消息引用提出接入需求；认证目标、实例身份、权限范围与待恢复轮次由可信运行时确定并经 Owner 原生 UI 确认；凭据永不走通用 MCP 临时文件流程；连接成功不自动扩大原任务权限。
7. **I7 · 后端能力诚实协商**：模型、思考深度、权限、图片与会话延续策略必须依据适配器声明及探测的真实能力决定；仅在验证支持时承诺原地更新；显式消息覆盖与安全护栏优先于会话默认配置。
8. **I8 · 远程托管与对账**：远程执行器持有 `WorkerAttempt` 进程、事件日志与工作区写入权；控制连接中断不等于取消或退出；重连后必须先对账原 Attempt 才允许决定恢复或重试；需控制端在线授权的操作在离线期间持久化暂停。
9. **I9 · 双引擎与全量迁移一致**：所有持久化变更同步覆盖 TS/Rust 编号迁移、预备份、附加 Store 初始化、Schema catalog fixture、运行时建表脚本与多端投影；关闭任何 Feature Flag 回滚必须保持在途任务与未确认副作用可恢复。
10. **I10 · 任务完成与看板结算分离**：`TurnRun` 完成、`WorkerJob` 完成、`TaskRun` 验收通过与看板结算分别持久化；只有具备正式看板分配关系（`is_formal_board_assignment = 1`）、通过验收并取得唯一结算权的任务，才允许自动勾选对应看板卡片（独立保留 `bot_item_board_completions` 用户手动决策语义）。

---

## 9. D3 拆分（D3a / D3b）与多端全量消费方迁移表

明确撤回 v1 中“Desktop/iOS 零改动”的表述。**D3 拆分为两个独立门禁**：
- **D3a（下线 Bot 专属 tmux 接管）**：仅移除 Bot 监督循环对 tmux 窗格的接管/轮询/边框备份，**完整保留共享 `AgentTerminal` / `SessionBackend`（`SessionBackendId = "tmux" | "moshi"`）基础设施**。
- **D3b（下线 `mode="supervised"`）**：**必须先交付等价的 `TaskRun` 引擎**（多轮推进、`VerificationRun`、交叉审核、正式看板分配幂等结算 `settleCard`、独立保留 `bot_item_board_completions`）并跑通全部现有验收测试，之后才能停止新建 `supervised`。

| 入口 / 消费者 | 精确源码位置 | 现行机制 | 目标替代方案与兼容动作 |
| --- | --- | --- | --- |
| **看板分配给 Bot** | `AssignToBotDialog.tsx:138-145`; `ExecutionStore.ts:316,411-416`; `BotSupervisor.ts:539-541,4296-4304` | 省略 `mode` 默认 `supervised` + `doneWithUntickedTask` | 显式创建 `TaskRun`（`is_formal_board_assignment = 1`），区别于聊天附件；`doneWithUntickedTask` 严格仅扫描正式分配的 `task` / `legacy_supervised` |
| **事项完成看板建议** | `BotItemStore.ts:637-643` | `bot_item_board_completions` 供用户手动决定是否勾选 | 保持独立语义，不与 `TaskRun` 自动结算混淆 |
| **Desktop 投影与树视图** | `BotWorkspace.tsx:976-977`; `bot-activity.ts:274-278`; `bot-journal.ts:115-116`; `bot-chat-tree.ts:94,200-207,231`; `workspace-helpers.ts:196` | 靠 `mode !== "chat"` 过滤与判断 | 统一按 `run_kind`（`turn \| task \| worker \| legacy_supervised`）投影与过滤 |
| **IPC & MCP Lookup** | `register-execution-ipc.ts:101`; `mcp/MoshiLookup.ts:501-502` | 校验旧 `mode` / 按 `tmux`/`chat` 判占用 | IPC 入口兼容把旧 `supervised` 映射至 `TaskRun`；`MoshiLookup` 接入 `workspace_leases` 与作用域过滤 |
| **Mobile / Voice（TS & Rust）** | `mobile-bots.ts:332-335,410-444`; `mobile-bot-runtime.ts:35-37,73-88`; `voice/moshi-action-adapters.ts:52,171-178,201-206`; `ports/mobile.rs:585-628`; `ports/voice.rs:260-306`; `elo-bots/state_machine.rs:8-47` | 多路径创建执行、展示模式、队列及定向回答 | 全量纳入 `RuntimeOwner` 校验；对齐新队列分区键与 `QueuedBotMessage` 解码兼容；同步更新 `mobile-bots.test.ts:152-160` |
| **iOS 客户端 & `WaitingFor`** | `execution-contracts.ts:49`; `RemoteBotViews.swift:383-409,425,501-544,679-710,738`; `BotMonitor.swift:140-169`; `BotChatCards.swift:135-177,303-371` | `WaitingFor = "plan"\|"question"\|"choice"\|"paused"`，`BotMonitor` 忽略 `paused` | 新增独立字段 `pauseReason` 与 `requiresUserDecision`（旧客户端对需人决策的 Checkpoint/NeedsYou 投影为兼容等待态避免被静默忽略）；保留 `work_offer` 兼容 2 个小版本；新增 `modelSwitch` 展示 |
| **群主管派活** | `BotSupervisor.ts:500-506` | 部分路径默认 `supervised` | `GroupOrchestrator` 统一走 `SessionExecutionPipeline`（Phase 6） |
| **既有 Repo Rules 与清理服务** | `repo-rule-store.ts:188-214`; `repo-rule-poller.ts:243-259`; `worktree-cleanup-service.ts:427-502` | 各自维护待消费事件与目录清理 | 接入统一 `channel_inbox` 语义与 `WorkspaceLeaseManager.removeCleanLease()` |
| **老 tmux 会话迁移 & 共享终端** | `BotSupervisor.ts:4421-4445`; `AgentTerminal.ts`; `SessionBackends.ts:29` | 8 项前置条件；共享终端基类 | 定义 6 种显式迁移结果（原生接续 / 安全退出迁移 / 无 Hook 建新交接 / 主机不可达暂留 / 归属冲突拒绝 / 不支持保留只读归档）；**将共享 `AgentTerminal.ts` 与 `SessionBackends` 迁出至 `sessions/` 永久保留** |

---

## 10. 最小冻结接口与统一错误码

### 10.1 核心模块接口契约

```ts
export interface RuntimeOwnerCoordinator {
  acquire(profileKey: string): Promise<{ ownerEpoch: number; instanceId: string }>;
  assertOwner(expectedEpoch: number): void;
  release(): Promise<void>;
}

export interface WorkspaceLeaseManager {
  /** 按锁层级 4->5->6 预留租约并校验 <git_admin_dir>/moshi-lease */
  acquire(input: AcquireLeaseInput): Promise<LeaseHandle>;
  /** 读取磁盘真实 HEAD/中间态并同步 current_branch / comparison_base_oid（幂等） */
  reconcile(handle: LeaseHandle): Promise<WorkspaceState>;
  /** 校验 ownerEpoch & fencingToken 后释放写锁（幂等） */
  releaseWriter(handle: LeaseHandle): Promise<void>;
  /** 递归枚举并校验 workspace_lease_includes + moshi-lease 后清理 */
  removeCleanLease(leaseId: string): Promise<void>;
}

export interface SessionTransitionPolicy {
  /** 纯函数：绝不执行 I/O 或异步回调 adapter */
  decide(
    current: SessionSnapshot | null,
    requested: SessionRequest,
    capabilities: SessionSelectionCapabilities,
  ): SessionTransitionAction;
}

export interface SessionQueueManager {
  enqueue(input: EnqueueSlotMessageInput): { item: QueuedBotMessage; created: boolean };
  move(slot: SessionSlotKey, itemId: string, toIndex: number): void;
  claimHead(slot: SessionSlotKey, ownerEpoch: number): DeliveryClaim | undefined;
  acknowledge(claim: DeliveryClaim): void;
  markUnconfirmed(claim: DeliveryClaim, reason: string): void;
}

export interface RunControlCoordinator {
  /** 所有恢复源的唯一入口：CAS state -> resume_claimed, version + 1 */
  claimResume(input: ClaimResumeInput): Promise<ResumeLease | undefined>;
}

export interface WaitEngine {
  arm(input: ArmWaitInput): WaitRecord;
  /** 原子事务：CAS armed->firing->fired/expired + 写唯一 channel_inbox + 扣减 budget */
  fire(input: FireWaitInput): WakeDelivery | undefined;
  cancel(waitId: string, expectedVersion: number, reason: string): void;
}

export type InboundSource =
  | "app" | "mobile" | "voice" | "board_assign"
  | "slack" | "discord" | "linear" | "feishu"
  | "github" | "gitlab" | "cron" | "webhook" | "wait" | "worker_report" | "connector_resume";

export interface InboundTurnEnvelope {
  source: InboundSource;
  connectionId?: string;
  externalKey: string;
  dedupeKey: string;
  actor: { id: string; kind: "owner" | "teammate" | "external" | "automation"; displayName?: string };
  replyPlace: { kind: "app" | "external_thread" | "forge" | "item_only"; targetSnapshot?: Record<string, unknown> };
  text: string;
  attachments?: readonly unknown[];
  budgetId?: string;
  unattended?: boolean;
}

export interface ChannelGateway {
  /** 必须先持久化 channel_inbox 再返回 ACK */
  ingest(envelope: InboundTurnEnvelope): Promise<{ accepted: boolean; inboxId: string; duplicate: boolean }>;
  /** 按稳定 operationKey 写入持久化 channel_outbox，外发前校验 fence_gen 与 auth_epoch */
  enqueueOutbound(command: OutboundCommand): Promise<{ outboxId: string; created: boolean }>;
  reconcileUnconfirmed(outboxId: string): Promise<DeliveryReceipt>;
}
```

### 10.2 统一错误码表（跨 Desktop / Mobile / iOS / Connectors）

| 错误码 | 触发场景 | 预期系统行为 |
| --- | --- | --- |
| `RUNTIME_OWNER_CONFLICT` | 当前 profile 存在另一存活 Runtime Owner | 拒绝调度/写库，阻止双引擎双写 |
| `LEASE_OWNERSHIP_UNPROVEN` | 目录无租约、`moshi-lease` 缺失/不匹配或原地重建 | 停止复用/清理/复位，引导用户确认绑定 |
| `WORKSPACE_WRITER_BUSY` | 同一 Checkout 存在活跃写入者或无法确认归属的 Git 锁 | 排队等待、告知冲突方，或机械任务在溢出上限内隔离新目录 |
| `WORKSPACE_MID_REBASE` | 目录处于未完成 rebase/merge/cherry-pick/revert/bisect | 明确告知当前中间态，禁止盲目覆盖 |
| `WORKSPACE_DIVERGED` | 分支与上游或远端 PR/MR 分叉 / 含未推提交或脏改动 | 保护已提交 ref + 保留原目录（`quarantined → superseded`），绝不静默丢代码 |
| `WORKSPACE_CORRUPTED` | 工作区缺失、对象/子模块损坏、磁盘不足或无法枚举清单 | 熔断执行并上报诊断 |
| `CIRCUIT_BREAKER_OPEN` | `bot_schedules` 连续 run 失败或预检失败达阈值 | 暂停后续排期，按 `schedule_id + breaker_epoch` 发唯一汇总 `needs_you` |
| `SESSION_IN_TERMINAL` | 会话正在用户终端使用 | 禁止后台启动，提示交还 Bot |
| `EVICT_EXIT_UNKNOWN` | 无法确认旧暖进程已退出 | 禁止终端接管或启动第二写者 |
| `STALE_EXECUTION_EPOCH` | 旧实例/旧代际尝试写回 | 丢弃旧写回并记录诊断日志 |
| `TURN_ACCEPTANCE_UNKNOWN` | 指令发出后断线结果未知 | 禁止自动重放，进入对账或人工确认 |
| `DELIVERY_UNCONFIRMED` | 队列投递或外部发布结果未知 | 保留 `unconfirmed`，进入对账 |
| `BINDING_GENERATION_CHANGED` | 线程已换绑或取消跟随 | 取消旧 Outbox 发布 |
| `SCOPE_DENIED_THIS_TURN` | `-32001` MCP 工具超出本轮 `TurnSecurityContext` | 拒绝单次工具调用 |
| `CONNECTOR_HOST_UNTRUSTED` | 首次出现的自托管 Host 未经 Owner 信任确认或凭据存储不可用 | 阻断认证与发包，要求显式确认或报错 |
| `CONNECTOR_INTENT_INVALID` | `offer_id` 已消费、过期、主体不匹配或 SHA 漂移 | 拒绝自动续跑 |
| `WORKER_UNREACHABLE` | 远程 SSH/Uplink Worker 失联 | 租约置 `quarantined`，Worker 进 `disconnected → reconciling` |
| `ACTION_BUDGET_EXHAUSTED` | 自动修复/唤醒达到配额上限 | 停止自动重试，Item 升级 `needs_you` |
| `BACKEND_CAPABILITY_UNSUPPORTED` | 目标后端不支持 `readOnly` / `images` / 目标 `effort` 等约束 | 拒绝并提示切换后端或显式确认降级 |
| `LEGACY_SESSION_UNMIGRATABLE` | 老 tmux/offer 无法自动迁移 | 保留只读历史，引导手动新建或切换 |

---

## 11. 重排后的分阶段实施路线图（Phase 0 → Phase 6）

```mermaid
flowchart LR
    P0["Phase 0 · 保守最小止血 (sameWorkspacePath / 写锁 / 退出证明evict / 文案)"] --> P1["Phase 1 · 双引擎v43完整DDL + RuntimeOwner + 纯结构抽离 + 无Electron冒烟"]
    P1 --> P2["Phase 2 · Backend韧性 + TurnSecurityContext + 外部上下文硬隔离 + 信任清单清理"]
    P2 --> P3A["Phase 3A · Lease(moshi-lease) + 7级锁 + 分区FIFO + ThreadCursor"]
    P3A --> P3B["Phase 3B · 能力协商切换 + modelSwitch + 安全排队跟随 + 预算交接"]
    P3B --> P3C["Phase 3C · D9计划级reset_policy + 安全Preflight + 持久熔断器"]
    P3C --> P4["Phase 4 · DirectChat + TaskRun(RunControl/Checkpoint/结算) + 核心Inbox/Outbox + UI投影"]
    P4 --> P5["Phase 5A-5F · 独立可回滚子阶段 (Home/Worker · Wait · Gateway · Forge+Offer · Feishu · Remote子RFC+FTS)"]
    P5 --> P6["Phase 6 · GroupOrchestrator独立 & D3a/D3b退场 (永久保留共享AgentTerminal)"]
```

| 阶段 | 核心交付（消除依赖倒置，严控单阶段爆炸半径） | 退出与回滚门槛 |
| --- | --- | --- |
| **Phase 0：保守最小安全止血（独立小 PR，无 Schema 变更，立刻开工）** | 1. 写入 `<git_admin_dir>/moshi-lease` 归属凭证，对具备有效凭证的对话 worktree 容忍切分支/rebase/detached HEAD；放开 `BotRepository.parseWorktree` 白名单保留扩展字段；对历史漂移未签凭证目录（如 `!1485`）提供 UI 一键认领卡片（严格保护 `Worktrees.test.ts:110-125`）；<br>2. 修复 `workspace.ts:585` 改用 `sameWorkspacePath` 与 `BotRepository.ts` 过时欢迎文案；<br>3. 在现有同 cwd 写互斥（`BotSupervisor.ts:2334`）上补齐 worktree 尚未建出时的并发写窗口；<br>4. 落地具备退出证明的异步 `evictSession` 并接入 `continueInTerminal`；<br>5. **提前止血两项在线风险**：① 非 Owner 唤醒不带 Owner 最近 12 条消息且 Full Access 不自动启动可写任务；② `ipc-routing-table.ts` 将 `bots` / `mobile` / `voice-control` 派发路由一律标 `legacyOnly: true`。 | T01/T02/T04 通过；既有 `Worktrees.test.ts` 与 `BotSupervisor.test.ts` 全绿；无 Schema 变更，可随时 revert。 |
| **Phase 1：地基与小步迁移（Frozen Scope 起点）** | 1. 补齐主进程结构化日志与诊断包导出（Bot/DB 状态）、`settings` 开关表、TS 迁移前自动备份、TS/Rust Schema Parity 进 CI、崩溃重启测试框架；<br>2. OS 内核文件锁 + `runtime_owners(owner_epoch)` 跨引擎单写者 + `checkout_writers` 持久化写锁（含 `writer_pid/pgid/started_at`）小步迁移（拒绝一次性 16 张大表）；<br>3. 纯结构抽离协调器（守住 `BotSupervisor.test.ts` 绿灯）+ 抽象 `CredentialStore`/`GitRunner`/`RuntimePaths` 跑通纯 Node 24.22.3 冒烟。 | T05/T21/T29/T41/T42 通过；既有全部回归绿灯。 |
| **Phase 2：Backend 韧性 + `TurnSecurityContext` + 早期外部隔离 + 可信清理** | 1. Codex `ready()` vs `turn/start` 未知态保护、Claude `system/init` 与已发指令未知态修正、ACP `freshPrompt` 回退、`ConclusionInspector`/`CrossReviewer` 接入统一管道；<br>2. 落地持久化 `TurnSecurityContext`（不级联删审计）、`BotMcpGrantManager`（`-32001`、按 `principal_id` 隔离复用）、**提前阻断外部渠道读取 Owner 私有上下文**、独立评审后的受控 Auto 批准与 `MoshiLookup` 作用域过滤；<br>3. 落地递归枚举校验的 `workspace_lease_includes` 精确清理并接入 `mobile-worktree-cleanup.ts` 与 `worktree-cleanup-service.ts`。 | T06/T07/T08(隐私红线)/T12/T33/T34/T37 通过。 |
| **Phase 3A：权威租约 + 7 级锁 + 分区严格 FIFO + `ProviderThreadCursor`** | 1. 启用 `workspace_leases`（含 `moshi-lease` nonce、双基线 `original/comparison_base_oid`、7 级锁含 Repo Common-Dir Lock、`BotRepository` 解析兼容）；<br>2. 统一 7 条消息入口到 `SessionQueueManager`（分区 `queue_order` / `move()`、显式 Pin / 斜杠指令 / `attachment_delivery_state`、队首阻塞与外部 `dedupeKey` 策略、诚实收口 `steer`）；<br>3. 启用 `provider_thread_cursors`（`last_delivered_seq` / `last_completed_seq` 与存在性缺口检测）。 | T03/T14/T16/T30/T40 通过；更新并验证队列契约测试。 |
| **Phase 3B：能力协商切换 + `modelSwitch` + 双策略交接** | 1. 启用纯函数 `SessionTransitionPolicy` + `SessionSelectionCapabilities`（默认 `evict_and_resume`，按版本探测开启 Codex `per_turn`、ACP `session_control`、校验 `images`）；<br>2. 落地非扩权队列安全跟随、evict 取消失效审批、持久化 `modelSwitch` 分割线、`RestartBackgroundNote` 与作用域隔离双策略预算交接。 | T15/T27(非 Worker 部分)/T39(能力与队列) 通过。 |
| **Phase 3C：D9 机械任务复位策略 + 安全 Preflight + 计划级熔断** | 1. 启用 `bot_schedules.reset_policy`、`WorkspaceCachePolicy`、溢出 worktree 上限（`<= 1`）、保护 ref TTL 与 mirror 推送检测；<br>2. 启用保守 Preflight（禁止盲删未知 Git 锁、全中间态检测、不跑全局 `worktree prune`）；<br>3. 启用持久化计划级熔断器（挂在 `bot_schedules`，按 run 统计、排除限额/重启/`WRITER_BUSY`、支持人工复位与 `half_open`）。 | T23/T24/T26(熔断部分)/T31/T32/T35/T36/T37(熔断)/T38 通过。 |
| **Phase 4：`DirectChatEngine` + `TaskRun` + 核心 `Inbox/Outbox` + UI 投影** | 1. 独立事件驱动 `DirectChatEngine` 与极简 `ApiChatRunner`（退场新 `work_offer`）；<br>2. 落地 `TaskRun` + 统一 `RunControl` CAS + 验收/交叉审核/正式看板幂等结算（保留 `bot_item_board_completions`）+ Provider 优先压缩/`compacting` 子状态 + 释放写锁与带外恢复的 Checkpoint；<br>3. 提前落地通用 `channel_inbox` / `channel_outbox` / `delivery_receipts` 核心（消除 5A/5B→5C 依赖倒置）；<br>4. 全量更新 Desktop/Mobile/Voice/iOS 投影（`run_kind`、`pauseReason`、`requiresUserDecision`）。 | T19/T20/T26(Compaction/Checkpoint)/T34/T35(Checkpoint)/T43 通过。 |
| **Phase 5：独立可回滚子阶段（5A–5F）** | • **5A**：本机 `BotHome`（`~/<appName>/bots/<botId-short>-<slug>` + SQLite 权威同步）+ 异步 `WorkerDispatcher`（Feature Flag 灰度后切新建 Bot 默认；补齐 `T27` 后台 Worker 切换验收与 Home 模式 Schedule run 完成语义）；<br>• **5B**：`WaitEngine` 合并 `bot_items.wait_event`、`forge-events-poller`、`repo_rule_pending_events` + 持久 `budget_id` + 停机过期 deadline 策略（默认：暂停中冻结、常规过期合并单次触发或按 `misfire_policy` 处理）；<br>• **5C**：`ChannelGateway` 完整切换至独立对话 `ext:<bindingId>` + `Inbox/Outbox/Receipt`；<br>• **5D**：双 Forge 统一 `ForgeSubject` + SHA 版本化事件 + D6 细分授权矩阵 + **安全加固版本地 `connector_offer` 三层原生接入（流式 Device Flow、原生 PAT 卡片直写 Keychain、首次 Host 信任确认、`PendingConnectorIntent` CAS 续跑）**；<br>• **5E**：全新飞书 WebSocket Connector（断线窗口补拉、`event_id` 去重、防回环、卡片降级）；<br>• **5F**：**先签字 `worker.job.v1` 子 RFC** → 交付远程 Daemon 托管 Worker（脱离 SSH 管道、断线对账、离线审批暂停、支持 Linux & 远程 macOS）+ 作用域隔离的 `bot_messages_fts`（独立开关交付）。 | 每子阶段独立 PR、Flag 与故障验收：T08/T09/T10/T11/T13/T17/T18/T22/T25/T27(Worker)/T28/T29–T39(对应项) 逐项通过。 |
| **Phase 6：`GroupOrchestrator` 独立 & D3a/D3b 正式退场** | 1. 独立 `GroupOrchestrator`（完整 DAG 校验、持久化汇总状态、`toBotId` 校验、原子只读 handoff）；<br>2. 停止新建 `supervised` 与 Bot `tmux` → 排空/迁移/归档存量会话（6 种迁移结果引导）→ 移除 `LegacySupervisedEngine`、`supervisor/terminal-sessions.ts` 与 1s 轮询 `tick()`；<br>3. **将共享 `AgentTerminal.ts` 与 `SessionBackends` 迁出至 `sessions/` 永久保留**；`BotSupervisor` 收敛为薄兼容门面。 | 无任何活跃消费方依赖旧路径；全量 TS + Rust + iOS/Mobile 契约回归全绿。 |

---

## 12. 故障注入与不变量验收清单（冻结门禁 T01–T43）

> 涉及真实进程退出、断线、重启与凭据交互的用例（如 `T11 / T25 / T26 / T28 / T29 / T36 / T42`）必须包含真实进程/重启集成测试，不得仅靠 Mock RPC 验收。

| 编号 | 验收场景 | 通过标准 | 阶段 |
| --- | --- | --- | --- |
| **T01** | 合法租约 Worktree（含 `moshi-lease`）内建分支、完成 rebase、detached HEAD；以及**正在 rebase 中** | 已完成切分支/rebase 正常复用同步；正在 rebase/merge 中明确报 `WORKSPACE_MID_REBASE` 拒绝盲跑 | 0 / 3A |
| **T02** | 同仓同名（含预期分支名或异分支）但无归属证明的用户自建 Worktree | 抛出 `LEASE_OWNERSHIP_UNPROVEN`，拒绝接管（保护 `Worktrees.test.ts:110-125`） | 0 |
| **T03** | 原租约路径被删后原处重建新 Worktree（即便目录与 git admin 路径同名） | `moshi-lease` 缺失或 `lease_nonce` 不匹配，拒绝自动认领、提交或复位 | 3A |
| **T04** | 聊天、定时任务、Desktop/Mobile Git、终端接管、清理服务同时申请同一 Checkout 写入 | 最多一个物理写入者，其余排队或返回 `WORKSPACE_WRITER_BUSY` | 0 / 3A |
| **T05** | TS、Rust Mobile、Rust Voice、Headless 或双桌面实例同时尝试驱动同一 profile | 仅持有最新 `owner_epoch` 的单一 Runtime Owner 可执行 | 1 |
| **T06** | Codex `turn/start` 或 Claude 用户输入发出后断线（含尚未收到首个非 init 事件） | `acceptance_state = sent_unknown`，严禁自动重放 | 2 |
| **T07** | Turn A（外部只读或另一 `principal_id`）延迟 MCP 请求在 Turn B 期间到达，或审批返回时权限已变 | 二次校验 `TurnSecurityContext` 返回 `-32001 SCOPE_DENIED_THIS_TURN` | 2 |
| **T08** | 外部 Slack/飞书线程套取 Owner 私聊消息、附件、记忆、活跃事项、FTS 或摘要 | 独立对话 + `ext:<bindingId>` 过滤，零私有数据泄漏 | 2 / 5C / 5F |
| **T09** | 外部线程换绑期间旧轮次回复返回 | `fence_generation` 不匹配，取消旧 Outbox 发布 | 5C |
| **T10** | GitHub/GitLab 评论发布前后崩溃、重复入队同操作或回执丢失 | `operation_key` 去重；未知态保留 `unconfirmed` 进对账，绝不盲目重发 | 4 / 5D |
| **T11** | SSH/Uplink 远程 Worker 失联但远端进程仍存活 | 租约置 `quarantined`，禁止启动第二写入者 | 5F |
| **T12** | `.worktreeinclude` 拷入的 `.env` 或整个被忽略目录（如 `local/`）内文件被修改或清理期变动 | 递归文件哈希不匹配，保守拒绝自动清理 | 2 |
| **T13** | Wait 的 Forge 事件与 deadline 同时到达，叠加 Item 取消/预算耗尽/重复事件 | CAS 保证至多一次持久化唤醒与一次预算扣减，取消后不激活 | 5B |
| **T14** | 队首处于 `paused` / `unconfirmed` / `sending` | Owner 槽位严格阻塞不越级；外部 `dedupe_key` 按幂等策略处理防永久卡死 | 3A |
| **T15** | 权限变化期间存在多审批、Always Allow、旧回调与未发图片 | 取消失效旧服务端审批并告知 Agent 未执行；图片按状态机处理不丢不盲重发 | 3B |
| **T16** | 多对话交错写全局 `messages.seq`、历史超 30 条、`turn_receipt` 与 `Claude → Codex → Claude` 双向切换 | `ProviderThreadCursor` 准确识别无误报缺口，切回仅补增量 | 3A / 3B |
| **T17** | 用户取消 Item 后旧 Worker 上报完成 | 不重新激活已关闭 Item | 5A / 5B |
| **T18** | 同一 PR/MR 关联多个 Item | 各 Item 独立消费事件与游标 | 5D |
| **T19** | 正式看板任务、聊天任务附件、`BotItem` 关联任务各自中途回复或完成 | 仅正式看板任务在 `TaskRun` 验收通过后幂等勾选看板；不误触 `bot_item_board_completions` | 4 |
| **T20** | 老 iOS 客户端收到新 `TaskRun`、未知等待原因或访问 open `work_offer` / 旧 `tmux` | 兼容投影不崩溃、不误报完成、可看到需决策/迁移指引 | 4 / 6 |
| **T21** | TS/Rust 双向顺序升级、老库缺队列表、含旧 `supervised`/`chat_threads`、Catalog 校验与 Flag 回滚 | 无 `rejectFutureVersion` 报错，SHA-256 校验通过，关 Flag 在途任务可恢复 | 1 |
| **T22** | PR/MR 批准评论/Push 后发生 force-push 改变 `headSha` | 旧授权作废，要求基于新 SHA 重新确认 | 5D |
| **T23** | `reusable_clean_reset` 周期任务遇落后上游 50 提交、干净本机自产异常中断 | 安全复位至最新固定 OID 且保留被忽略的构建缓存，正常执行（**不再要求盲删未知 `index.lock`**） | 3C |
| **T24** | 机械任务工作区存在 `ahead-only` / 未提交改动 / 分叉，或连续多周期再次分叉 | 先保已提交 ref 且保留原目录不丢代码；首次溢出受控续跑，超溢出上限（`> 1`）熔断并报 `needs_you` | 3C |
| **T25** | 远程 2 小时编译/回归期间 MacBook 合盖 30 分钟后重连（含远端先完成但回执未达、Daemon 重启、离线审批与取消） | 远端进程不中断；重连对账取回原结果不重新派发；离线审批暂停等待 | 5F |
| **T26** | 长程任务上下文逼近上限 / 周期任务连续 3 次 run 失败或 2 次预检失败（含跨租约与重启） | `compacting` 幂等落盘切新线程；`bot_schedules` 持久熔断、只发 1 次告警、人工复位可恢复 | 3C / 4 |
| **T27** | 执行中切思考深度或模型，同时队列有后续任务（Phase 3B）及后台有 Worker 在跑（Phase 5A） | 按后端真实能力执行（不误杀当前轮与旧 Worker）；非扩权排队项平滑跟随并渲染 `modelSwitch`；新配置接手 Worker 回报 | 3B / 5A |
| **T28** | Owner 在 App/iOS 粘贴未接入的 GitHub PR 或自托管 GitLab MR 链接触发 `connector_offer` | 服务端重解析 URL + 首次自托管 Host 确认 + 原生组件直写 Keychain（零落盘、不走 `request_secret`）+ CAS 一次性续跑原轮次 | 5D |
| **T29** | 提示词注入诱导 `connector_offer` 指向仿冒自托管 Host | 忽略模型参数里的 host；未经 Owner 原生确认绝不向任意主机发 PAT | 5D |
| **T30** | 外部 Slack/飞书/PR 评论触发 `connector_offer` | 不向外部渲染收编卡片，仅回复并升级 Owner 的 `needs_you` | 5D |
| **T31** | `connector_offer` 意图过期、取消、主体变更或卡片被重复点击 | `PendingConnectorIntent` CAS 拒绝越界/重复续跑，至多恢复一次且不扩权 | 5D |
| **T32** | 审计 GitLab PAT 接入全过程（进程环境、MCP 返回值、磁盘 `ephemeral-secrets/`、聊天日志） | PAT 值、临时文件与句柄在全部 Agent 可达面零出现 | 5D |
| **T33** | 外部 `ext:` 槽位触发跨 Provider 交接或 Owner 切向外部主体 | 双方历史严格按 `(conversation_id, session_slot)` 隔离，零互漏 | 2 / 3B |
| **T34** | 某轮已接收指令但中途失败，随后触发交接或下一轮 | `last_delivered_seq` 防止重放已接收的用户指令 | 3A / 3B |
| **T35** | 长钩子、容器或 NFS 持有 `index.lock` / 任意 Git 锁；以及 `Checkpoint` 落盘后、建新线程前崩溃 | 严禁删除未知锁（进入隔离/排队）；Checkpoint 重启可无重复恢复 | 3C / 4 |
| **T36** | 同一仓库两个周期计划同时执行 Preflight（`git fetch` / ref 更新） | 经由 Repo Common-Dir Lock 串行化共享元数据临界区，不撞 ref 锁误熔断 | 3C |
| **T37** | 周期任务遇到 `usage_limited`、进程重启、全局 `pausedAll`、`WORKSPACE_WRITER_BUSY` 或 `misfire` | 均不计入熔断失败；解除 `pausedAll` 不自动闭合已打开的熔断器 | 3C |
| **T38** | `ephemeral_fresh` 产出提交/报告准备回收；或共享缓存目录混入用户未跟踪文件 | 先交付产物再回收目录；未声明的用户文件绝不被自动清理误删 | 3C |
| **T39** | 显式 Pin 模型、图片切向无图后端（ACP/远程 Codex）、`/new` 与 `/model` 混排入队；及系统 Keyring 不可用 | 保持原始 Pin 与 FIFO 控制顺序；无图后端拒绝或确认降级；安全存储不可用明确报错不悄悄降级明文 | 3B / 5D |
| **T40** | `UsageLimit`、`WaitEngine`、`Schedule` 重试与用户带外点击「继续」并发触发同一 `TaskRun` | 统一 `RunControl` CAS 保证仅生成一个后续 Turn、一次预算扣减，无 FIFO 队首活锁 | 4 |
| **T41** | 开关 Feature Flag 或升级切换期间存在活跃任务、存量 `rustResumes` 与未确认 Outbox | 无孤儿任务、无双执行、无重复外部副作用 | 1 / 4 |
| **T42** | 无 Electron、无 macOS 登录会话的纯 Node 24.22.3 环境启动 Headless BotRuntime | 传递依赖零 Electron，完成建库、受控凭据适配、调度、执行与关闭 | 1 |
| **T43** | 老 iOS 客户端收到 `TaskRun` Checkpoint 暂停或 `needs_you` 决策请求 | `requiresUserDecision` 正确触发可见提醒，不被 `BotMonitor` 当作普通 `paused` 吞掉 | 4 |

---

## 13. Security and Privacy

1. **主体与数据隔离**：Owner 私聊、外部独立对话（`ext:<bindingId>`）、自动化/Cron、远程 Worker 各自持有独立 `TurnSecurityContext`（按 `principal_id` 标识）与独立 `ProviderThreadCursor`；历史、附件、检索、交接与记忆遵循同一隔离边界。
2. **凭据与认证安全**：`connector_offer` 严格分离“模型提出引用”与“可信运行时认证”；PAT 采集走原生 UI → IPC → Keychain，绝不借用向 Agent 暴露临时文件的 `request_secret`；安全凭据存储不可用时明确报错而非静默降级明文。
3. **文件、Home 与远端安全**：Bot Home 拒绝符号链接逃逸，目录所有权锚定完整 `botId` + profile 身份；远程主机不自动复制本地 MCP Bearer、私人 Home 或 `.env`，远程反向 MCP 绑定主机并受控制端离线策略约束。
4. **单写者与防失控**：Profile 级 `RuntimeOwner`、7 级互斥锁、具备退出证明的 `evictSession`、磁盘 `moshi-lease`、持久 `bot_action_budgets` 与 `bot_schedules` 熔断器共同保证单写者与成本可控；高风险 Forge 操作强制人工确认并锚定 `headSha`。

---

## 14. Alternatives

1. **继续在 5,385 行 `BotSupervisor.ts` 上打补丁**：单类已承载三代耦合状态，局部旁路已被证明回归不可控。
2. **整体直接重写到 Rust `crates/elo-bots/`**：Rust 端当前仅支持无审批 `codex exec`，在架构契约定型前跨语言重写只会把缺陷搬进 Rust 并成倍拉长周期；坚持 TS/Rust Schema 镜像 + TS 先行收敛纯 Node 24.22.3 运行时契约。
3. **保留 `supervised` 与 Bot `tmux` 永久双轨维护**：与 1v1 Direct / Worker 模型长期冲突并迫使维护 1s 轮询；通过 **D3a/D3b 先替后退** 既不伤看板与共享终端，又能彻底卸下历史包袱。

---

## 15. Decision Record（最终合并版 D1–D10）

| 编号 | 决策主题 | 结论 | v2.1 冻结约束 |
| --- | --- | --- | --- |
| **D1** | 单项目 1v1 Worktree | 首轮可写即绑定；后续（含只读）留在该 worktree 内，自由切分支/rebase | 必须基于 `workspace_leases` + `<git_admin_dir>/moshi-lease` 可信凭证（保护 `Worktrees.test.ts:110-125`）；只读追问走 `evict_and_resume` 且绝不自动修改 Git 状态；最小写锁提前到 Phase 0 |
| **D2** | 默认 `Bot Home + Worker` | 所有新建 Bot 默认采用 `Bot Home + Worker`；单仓直绑降级为高级选项 | 显式 `BotRuntimeMode`；`worker_start` 仅异步落库返回 `jobId`；Phase 5A 经 Feature Flag 灰度稳定后再切新建默认 |
| **D3a** | 下线 Bot `tmux` 接管 | Phase 6 移除 Bot 专属 `tmux` 接管与 1s 轮询 | **永久保留共享 `AgentTerminal` / `SessionBackends`（`tmux \| moshi`）**，定义 6 种老会话迁移结果 |
| **D3b** | 下线 `mode="supervised"` | Phase 6 停止新建并移除 `LegacySupervisedEngine` | **先在 Phase 4 落地等价 `TaskRun`（统一 `RunControl` CAS、验收/交叉审核、区分正式分配的幂等看板结算）与 `run_kind`/`requiresUserDecision` 多端投影**，历史回填 `legacy_supervised` |
| **D4** | 严格 FIFO 与 `steer` | 先诚实收口为分区严格 FIFO，暂不伪装 `steer` | 统一 7 条消息入口；保留显式 Pin / 斜杠指令 / 扩权暂停护栏 / 图片状态机；Owner 阻塞队首，外部 `dedupeKey` 按幂等策略处理 |
| **D5** | 冻结评审后批量实施 | 先通过完整架构复审并冻结，再按 Phase 0 → Phase 6 实施 | 允许将保守最小化的 Phase 0 止血修复（无 Schema 变更、无 D9/D10）作为独立小 PR 先行 |
| **D6** | GitHub + GitLab 双 Forge | GitHub PR 与自托管 GitLab MR 并列一等支持 | 统一结构化 `ForgeSubject`（复用 `parseMergeRequestRef`，含 `instanceId` 与子路径）、SHA 版本化事件、收编 `repo_rule_pending_events` 与 6 级细分授权矩阵 |
| **D7** | Bot Home 目录策略 | `~/<appName>/bots/<botId-short>-<slug>`（避开 `~/Documents`） | 按 profile 隔离、所有权绑定完整 `botId` + profile；SQLite 为权威，Home 文件为版本化导出/校验导入投影 |
| **D8** | 渠道优先级与隔离 | GitHub PR + 自托管 GitLab MR + 飞书 WS 为第一梯队（移除未排期的 Telegram 承诺） | 外部渠道强制独立对话 + `ext:<bindingId>` 隔离；飞书 WS 作为 Phase 5E 全新交付 |
| **D9** | 长期机械任务自愈与 7×24 常驻 | 计划级 `reset_policy` + 保守 Preflight + 持久熔断 + `RunControl` CAS + 纯 Node 24.22.3 运行时 | 熔断挂 `bot_schedules`；新增 Repo Common-Dir Lock；禁止盲删未知 Git 锁；最多 1 个溢出 worktree；`worker.job.v1` 远程独立托管作为 Phase 5F 前置子 RFC；Phase 1 起 CI 验证零 Electron 传递依赖 |
| **D10** | 安全本地一键接入 & 诚实切换体验 | 原生 `connector_offer` 三层零云接入双 Forge；按后端能力协商中途切换与排队衔接 | 严禁复用 `request_secret`；工具仅传消息链接引用、服务端定 Host + 首次自托管信任确认 + `PendingConnectorIntent` CAS 续跑；`effort`/`model` 默认 `evict_and_resume`（探测支持才 `per_turn`），每线程独立 `ProviderThreadCursor` 隔离交接 |

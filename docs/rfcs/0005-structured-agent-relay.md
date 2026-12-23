# RFC 0005 · Structured Agent Relay（结构化聊天跨重启保活中继）

| Field | Value |
| --- | --- |
| Status | Draft |
| Authors | Moshi Hub Maintainers |
| Discussion | TBD |
| Final Comment Period closes | TBD |
| Decision | Pending |

## Summary

本 RFC 为 Moshi Hub 的本地结构化聊天（Structured Chat：Codex `app-server`、Antigravity 与各 ACP Agent）提出一套独立于 Electron 主进程生命周期的 **Agent Relay 托管协议与安全隔离架构**。

达成目标：
1. **App 退出、热更新或主进程崩溃重启时，正在运行的本地结构化 Agent（含进行中的长任务与待回答的权限审批）不被强杀**，重启后由新主进程无缝接管原进程；
2. 严守**安全隔离红线**（绝不复用注入终端 PTY 环境的 daemon 控制令牌）、**三条一致性铁律**（同一聊天最多一个写者、未知提交绝不自动重发、未持久化数据绝不被 ACK 释放）以及**跨平台能力分级**（Rust 宿主优先、Windows Node/旧 daemon/远端 SSH 安全降级）。

本 RFC 承接终端 Chat 模式架构升级方案（v3）的 P0/P1（独立 SQLite 账本、提交回执、单写者调度与受控 Sink），**本 RFC 审批通过前不合入任何 Relay 代码**。

## Motivation

当前结构化聊天（`src/main/structured-chat/structured-chat-service.ts`）由 Electron 主进程直接 `spawn` 子进程，退出时 `closeAll()` 会关闭并 SIGKILL 全部连接。这导致两个与终端会话（`tmux` / `moshi-daemon` PTY）及 Orca（`Provider Relay`）相比最突出的体验落差：
1. **重启即中断**：更新应用或意外重启后，正在执行 10 分钟重构/测试的长任务被直接打断，空闲 Agent 也全部变为 `Agent 已停止`。
2. **审批无法跨重启延续**：退出前已弹出或退出期间到达的 `session/request_permission` / Codex 审批请求随连接销毁，无法在重启后继续回答。

然而，双轮架构评审证实，**绝不能把 Agent Relay 简单挂在现有 `moshi-daemon` 控制通道上**：
- 现有 `moshi-daemon` 将控制地址与令牌路径（`MOSHI_DAEMON`、`MOSHI_DAEMON_TOKEN_FILE`）注入其托管的所有普通终端 PTY 子进程环境（`crates/moshi-daemon/src/server/terminal_host.rs`、`daemon.rs`），复用该控制通道会让终端内任意命令读写结构化聊天并自批权限；
- 现有控制帧上限为 16 MiB（`crates/moshi-daemon/src/protocol/mod.rs`），而结构化聊天支持最多 30 张 × 5 MiB 图片（约 210 MB base64）及最大 16 MiB 单行 JSONL 输出；
- 现有 daemon 流在积压时丢弃旧数据（`crates/moshi-daemon/src/transport/mod.rs`），而 JSON-RPC 协议帧与未决审批不允许有损覆盖；
- 现有 `src/main/index.ts` 关停顺序先断开 `daemonManager` 再关闭聊天；Windows 默认使用 Node daemon 引擎（`src/main/daemon/windows-daemon-host.ts`）；daemon 空闲退出记账目前仅统计 PTY/ephemeral 会话（`crates/moshi-daemon/src/server/mod.rs`）。

因此需要一份完整的独立 RFC，在实现前锁死安全模型、协议契约、存储边界与跨平台演进路径。

## Design

### 1. 架构分层与宿主选择

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Electron Main Process (Node)                                            │
│  ├─ StructuredChatService (单 chatId 串行调度 + SQLite 账本 + 启动对账)   │
│  ├─ Protocol Adapters (AcpChat / CodexChat + Reattach 接管契约)          │
│  └─ AgentRelayClient (专用 Relay 端点 + 独立凭据 + 分片流 + 持久化后 ACK) │
└───────────────────────────────▲─────────────────────────────────────────┘
                                │ Dedicated Unix Socket / Named Pipe
                                │ (Independent Auth Token + `agent_relay` Role)
┌───────────────────────────────▼─────────────────────────────────────────┐
│ Agent Relay Host (Preferred: Rust `crates/moshi-daemon` agent_relay)    │
│  ├─ RelayRegistry (chatId -> 唯一活跃 Relay + 唯一 attachmentId 写权)    │
│  ├─ ProcessTree (独立进程组 / Windows Job Object, 显式清洗子进程 env)    │
│  ├─ DurableSpool (1 MiB 内存 + 有界落盘 spool, 满时背压, 永不覆盖未 ACK) │
│  ├─ PendingServerRequests (独立保留未决服务端审批请求, 永不被 spool 挤掉) │
│  └─ DetachedPolicy (断连隐式 detach, 空闲超时回收, 纳入 daemon 存活计数) │
└─────────────────────────────────────────────────────────────────────────┘
```

- **职责切分**：
  - **Rust Relay 宿主（`crates/moshi-daemon`）**：负责进程所有权、进程组/Job Object 生命周期、无损输出 spool、背压、唯一 `attachmentId` 仲裁、未决请求保留区与 detached 空闲计时器；遵守 Rust daemon 与 Electron 主进程之间的所有权边界。
  - **Electron 主进程（Node）**：保留全部 Provider 协议解析（ACP / Codex JSON-RPC）、用户权限裁决、SQLite 账本持久化与 UI 推送。
- **跨平台分阶段开放**：
  - **阶段 1**：具备内置 Rust daemon 宿主的**本机 macOS**，通过 hello 能力位 `agent_relay_v1` 协商启用。
  - **阶段 2**：评估补齐 Windows Rust 引擎切换或 Node 引擎最小对等实现；在此之前，Windows Node 引擎、旧版 daemon 与远端 SSH 继续走直连/SSH watchdog，**前提是账本确认该聊天没有存活的 Relay owner**。

### 2. 安全端点与独立授权（强制红线）

1. **物理/逻辑端点隔离**：Agent Relay 监听**独立 Unix Domain Socket**（权限 `0o600`，位于仅主进程与 daemon 可访问的独立子目录）或要求独立凭据文件，与 PTY `MOSHI_DAEMON` / `MOSHI_DAEMON_TOKEN_FILE` 彻底分离。
2. **禁止终端凭据访问**：
   - hello 握手对 `role: "agent_relay"` 仅接受专用 Relay 凭据，使用普通 PTY 控制令牌请求任何 `relay.*` 方法一律返回 `PERMISSION_DENIED`；
   - Relay 凭据仅存在于主进程与 daemon 之间（通过 OS Keychain 或启动父子管道/独立 `0o600` 文件交接，绝不写入任何终端可继承的环境变量或运行目录公共位置）。
3. **启动规格与环境安全**：
   - Relay 只接受主进程已解析的绝对可执行路径、参数与 `cwd`，禁止在 daemon 内执行任意 shell 拼接；
   - `env` 仅用于本次 `spawn` 传参，在子进程启动前最后一步显式剥离全部 `MOSHI_*` / `TMUX*` / `RELAY_*` 变量（修复当前 `withoutTerminalVariables` 后再合并账号/用户 env 的顺序缺口）；`env` 严禁落盘、严禁进入 `relay.list` 可枚举元数据或错误详情。

### 3. 传输、分片与无损 Spool 协议

1. **突破 16 MiB 控制帧限制**：
   - 双向数据（主进程写入 Agent stdin 与 Agent stdout 输出）不塞入单条控制帧，改走**分片消息协议**（`stream_id` + `chunk_index` + `total_bytes` + `eof`，单片上限 ≤ 1 MiB）；
   - `relay.write_commit` 仅在整条消息完整写入或进入有界输入队列后返回 `enqueued: true`，确保主进程可准确判定本地入队结果。
2. **无损落盘 Spool + 背压（替代有损环形缓冲）**：
   - 每个 Relay 维护单调递增 `seq` 的输出流，采用 **1 MiB 内存热区 + 16 MiB 有界磁盘 spool**（权限 `0o600`，参考 Orca `provider-relay-spool-limits.ts`）；
   - 当未 ACK 数据达到 spool 上限时，停止从子进程 stdout 读取以向 Agent 施加 OS 管道背压，超过背压保护阈值则受控终止并标明截断原因，**绝不静默覆盖未确认的 JSON-RPC 帧**；
   - 只有主进程将事件写入 SQLite 账本/ACP JSONL 后才发送 `relay.ack({ relayId, attachmentId, seq })` 释放 spool（参考 Orca `relayed-provider-output.ts`）。
3. **未决服务端请求独立保留区**：
   - Relay 轻量识别协议层的服务端请求帧（ACP `session/request_permission`、Codex 审批 server request）并按 `requestId` 存入独立有界表（与普通流分离，永不被高频输出挤掉）；
   - 主进程 `reattach` 时先下发保留区中的未决请求 preamble，直到主进程以有效 `attachmentId` 写回对应 JSON-RPC 应答且完成持久化后才从保留区移除。

### 4. 所有权、代际切换与协议接管契约

1. **幂等创建与唯一写者**：
   - `relay.spawn({ chatId, operationId, launchSpec, idleStopSeconds, unattendedPolicy })` 按 `(chatId, operationId)` 幂等；若该 `chatId` 已有存活 Relay，拒绝创建第二个并发进程（返回 `ALREADY_RUNNING` 及现有 `relayId`）。
   - `relay.attach({ relayId, fromSeq })` 生成新的唯一 `attachmentId` 并**立即吊销任何旧 `attachmentId` 的写权**；所有旧 `attachmentId` 的 `write`、`ack`、`answer` 请求一律被拒绝。
2. **断连即隐式 Detach 与关停顺序修正**：
   - 修正 `src/main/index.ts` 关停顺序：正常退出时先通知 `StructuredChatService` 对活跃 Relay 执行显式 `relay.detach` 并等待落盘，再关闭 `daemonManager` 客户端连接；
   - 若主进程崩溃或强杀导致 socket 异常断开，daemon 将其视为**隐式 `detach`**：立即撤销当前 `attachmentId` 写权，按该 Relay 的 `unattendedPolicy` 决定保活运行还是受控停止。
   - **纳入 daemon 存活记账**：`crates/moshi-daemon/src/server/mod.rs` 的空闲退出判定必须同时检查活跃/detached/待回收的 Agent Relay 计数，禁止在无 PTY 会话时提前退出 daemon。
3. **上层协议接管契约（非零改动）**：
   - 分别为 `AcpChat` 与 `CodexChat` 定义 `reattach` 恢复路径（参考 Orca `acp-kept-session.ts`）：
     - Relay 缓存最小握手元数据（`initialize` 结果、已协商的 `sessionId`/`threadId`、已发送的最大客户端 JSON-RPC `requestId`、`launchPermission`、`unattendedPolicy`）；
     - `attach` 返回 `{ attachmentId, ownershipGen, handshakeMeta, replayEndSeq, truncated, pendingRequests, processState }`；
     - 适配器先用 `handshakeMeta` 重建协议状态（推进 `nextId > maxClientRequestId`、登记未决 `session/prompt` 或活跃 `turnId`、挂载 `pendingRequests` 审批卡），完成回放至 `replayEndSeq` 后再开放实时流与新发送权限。
     - 若 `truncated === true` 或握手元数据不完整无法安全恢复，终止该 Relay 并走 v3 的 SQLite 账本 + 严格恢复路径。

### 5. 启动对账顺序与无人值守策略

1. **启动对账优先于 `resumeAfterRestart()`**：
   - App 启动时按固定顺序执行：
     1. 连接 Relay 端点并调用 `relay.list()` 盘点全部存活与刚退出（尚未完成最终 ACK）的 Relay；
     2. 对账本地 SQLite 账本中记录了 `relay_placement` 的聊天，将每个聊天归类为 `live_attached` / `exited_replayed` / `confirmed_gone` / `ownership_unknown`；
     3. 仅当聊天状态为 `confirmed_gone`（或 `exited_replayed` 且确认回合被退出截断）且账本具备 `accepted` 接纳证据时，才允许进入 `resumeAfterRestart()`。
   - **严禁所有权不明时回退直连**：若账本标记该聊天存在 Relay，但当前 daemon IPC 超时或不可达（`ownership_unknown`），**绝不透明回退至主进程直连 `spawn`**，改为展示只读历史、标明「后台进程状态待确认」并暂停新发送，防止双进程同时写工作区与会话。
2. **无人值守执行策略（替代原 “No orphans” 不变量）**：
   - 明确策略表（在设置项中透明展示，默认值保守）：
     - `default` / `read-only`：App 退出后允许当前回合继续运行，遇到权限审批即在 Relay 保留区挂起等待重启后由用户裁决；
     - `auto` / `full`：默认仅允许**当前已启动回合跑完后自动空闲回收**，或在用户显式开启「后台持续运行」开关时才维持 detached 空闲保活；用户显式点击「结束 Agent」或「退出并停止所有任务」时立即调用 `relay.stop` 清理整棵进程树。

## Compatibility and rollout

- **协议兼容**：以 `agent_relay_v1` 能力位协商，旧版 daemon 不声明该能力时主进程对**新建**聊天回退直连，对**已登记 Relay** 的聊天进入安全对账/提示升级，绝不静默双跑。
- **数据兼容**：在 v3 独立 SQLite 账本 `chat_state` 表中通过 schema migration 新增 `relay_placement_json`、`last_acked_seq`，不修改 `structured-chats.json` 的 `STORE_VERSION` 与 0.7.3 主库。
- **灰度与回滚**：通过独立功能开关 `structuredAgentRelay` 控制，默认关闭；关闭开关时新会话回退主进程直连，已有存活 Relay 仍走完一次优雅对账与回收。

## Security and privacy

1. **威胁模型验证**：
   - 恶意或误操作的终端命令读取 `MOSHI_DAEMON` + `MOSHI_DAEMON_TOKEN_FILE` 尝试调用 `relay.list` / `relay.attach` / `relay.write` / 审批应答 → 必须 100% 返回 `PERMISSION_DENIED`；
   - 结构化 Agent 子进程内无法通过 `env` 读取任何 Relay/daemon 凭据；
   - 磁盘 spool 文件权限固定 `0o600`，聊天删除或 Relay 完成最终 ACK 回收后立即安全删除；
   - `env` 敏感凭据（API Key、代理认证等）不得出现在任何日志、错误信息、SQLite 表或 `relay.list` 返回体中。
2. **三条一致性铁律的自动化故障注入门禁**：
   - **最多一个写者**：并发 `spawn`、重复 `attach`、旧 `attachmentId` 迟到写入/审批、强杀后重连；
   - **未知提交不自动重发**：写入途中强杀、回执丢失、daemon 暂不可达；
   - **未持久化数据不被 ACK 释放**：主进程落盘前崩溃，重启后 `fromSeq` 必须完整重放未 ACK 帧与未决审批。

## Alternatives

1. **直接复用现有 `moshi-daemon` 控制通道与 PTY 令牌**：实现最快，但存在严重越权漏洞（终端内任意命令可读写结构化聊天并绕过审批），且 16 MiB 控制帧上限无法承载多图输入，故拒绝。
2. **仅在 Electron 主进程内做「优雅等待当前回合结束再退出」**：不解决主进程崩溃/强杀/热更新，也不解决长达十几分钟任务的后台运行，但可作为 RFC 落地前的轻量过渡选项（需评估退出阻塞体验）。
3. **把 Relay 做成独立 Node 守护进程（照搬 Orca）**：可复用 Node 侧协议代码，但与 Moshi Hub 已有 Rust `moshi-daemon` 及 `rust-migration` 架构方向重叠，导致维护两套守护进程与进程树管理器；因此优先选择 Rust 承载底层进程与 spool，Node 保留协议解析。

## Open questions

1. **Windows 宿主路线**：Windows 是否同步推进切换到 Rust daemon 引擎（已有 `crates/moshi-daemon/src/session/windows.rs` Job Object 基础设施），还是为 Windows Node 引擎实现最小等价 Relay？
2. **同用户进程隔离深度**：在 macOS 上，独立 `0o600` Socket + Keychain/管道传递的随机令牌是否足够，还是需要结合 `LOCAL_PEERPID` / 代码签名校验（`SecCodeCopyGuestWithAttributes`）进一步限制仅签名一致的 Moshi Hub 主进程可连接 Relay Socket？
3. **审批挂起超时**：App 退出期间挂起的未决审批保留多久后自动取消并进入空闲回收（例如 24 小时 vs 跟随 `idleStopMinutes`）？
4. **Codex 沙箱 extraStdio 兼容**：`CodexChat` 在本地沙箱包装下可能依赖 `extraStdio` 文件描述符传递（`src/main/structured-chat/codex-chat.ts`），Relay `spawn` 需明确如何与 `applySandboxToCommand` 协作（在 daemon 侧应用沙箱包装或通过 fd 传递）。

## Decision record

- Draft created following architecture review. Pending maintainer review before implementation.

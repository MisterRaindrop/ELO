# ELO 多平台 Worktree 性能优化架构方案（v2.1 · 三模型终审定稿）

> **版本说明**：本版经 **Codex（`gpt-6.3-astra`，`max`）** 与 **Claude（`claude-opus-5-6`，`high`）** 两轮源码级交叉评审收敛，并已通过 **Claude Fable 5.2（`claude-fable-5-2`，`high`）** 独立第三视角源码复核及 Git 2.44 实测验证，补齐全部残留 P0/P1 细节，现已达到可开工定稿状态。  
> **基线提交**：`2fe8ec4`（`moshi/f171455f`）  
> **核心变化（v1 → v2）**：
> 1. **纠偏执行引擎与控制权归属**：当前桌面端默认引擎是 `legacy-node`（TS），生产实际运行 `WorktreeRuntime.ts`、`Worktrees.ts`、`session-worktree.ts`、`worktree-cleanup-service.ts`，而 Rust `WorktreeRegistry::remove` 尚未注入 `CleanupGuard` 且 IPC 协议不匹配。v2 将控制权统一收口至 **TS Main**，禁止 TS/Rust 双头写锁，不单独推进共享 `moshi-core.sqlite` 的 `user_version`（当前双端严格对齐 v45）；
> 2. **前置 PR 0 修复现网 8 处真实缺陷**：包括 `WorktreeRuntime.ts:1064` 违规全局 `prune`、Rust `worktrees.rs:619-650` `truncated/complete` 布尔值反转、Rust Autopilot rollback 误删前进分支、Checkpoint 路径复用 ABA 漏洞、`<admin>/modules` 子模块检查遗漏、`detachedCommits` 复验缺口等；
> 3. **重写清理协议，消灭安全回退**：否决“跳过 `node_modules`/`target` 浅扫”和“先解除 Git 注册再后台深扫”；改为 **PR 1 后台受控清理作业**（原路径全套检查 + UI 立即返回“清理中”）→ **PR 3 受控本地 `rename` + 双重删除屏障**（`pending/<id>/` 与 `ready/<id>/` 物理分层 + SQLite `worktree_cleanup_jobs` 独立扩展表）；
> 4. **轻量化 CoW，延后并重构 Warm Pool**：砍掉 `reflink-copy` 新依赖、`WorkspaceBackend` trait、OverlayFS/LayerFS 预留、自动 NTFS Junction、整目录 `clonefile()` 与首期 SSH 脱管 GC；针对固定路径槽位撞上 Checkpoint/resume 的 **ABA 跨任务串写**与 `clean` 污染难题，改为**数据驱动的「一次性预热备用工作区（Pre-warmed One-Shot Standby）+ 外部共享构建缓存」**（永不复用路径），并将 **Windows 完整适配**拆出为独立平台工程。

---

## 1. 现状实情与两轮交叉评审暴露的根因

### 1.1 生产链路全景（补齐 v1 遗漏的全部真实入口）

| 链路 / 入口 | 实际代码位置 | 运行引擎 | 当前问题与隐藏隐患 |
|---|---|---|---|
| **交互式会话 / Structured Chat / Daily Chat** | `src/main/sessions/session-worktree.ts`、`structured-chat-service.ts:798-812`、`daily-chat-bootstrap.ts:164-170` | TS (`sh -c`) | 仅 macOS APFS 同卷走 `cp -n -c -R`，Linux Btrfs/XFS 未用 `--reflink`；硬编码 `/` 路径与 `sh -c`，不支持本地 Windows |
| **Autopilot（生产）** | `src/main/autopilot/WorktreeRuntime.ts`、`AutopilotEngine.ts`、`AutopilotRuntime.ts` | TS（`moshi-autopilot.sqlite`） | run 完成后停在 `inbox_ready` 等 ship/follow-up；**`:1064` 清理后违规跑全局 `git worktree prune`**；`AutopilotRuntime.ts:548-555` 清理直传强制参数 |
| **Autopilot（Rust 侧）** | `crates/elo-autopilot/src/worktree.rs`、`worktree_files.sh/.ps1` | Rust（非默认） | `copy_files`/`copy_ignored` 裸拷贝；**`:544-595` 回滚双 `--force` 后读当前 tip 做 CAS，可能误删 setup 产生的新提交** |
| **Bot 执行与定时调度** | `src/main/executions/Worktrees.ts`、`supervisor/workspace.ts`、`BotScheduler.ts:285-319` | TS（`legacyOnly`） | 实际用 `moshi-lease` 与独立清理；`RepoMetadataLock` / `WorkspaceLeaseStore` 未接生产；`BotScheduler` 存在无 writer 重置目录路径；`crates/elo-bots/src/worktree.rs` 仅集成测试使用 |
| **桌面清理面板与侧边栏** | `src/main/worktree-cleanup/worktree-cleanup-service.ts`、`worktree-cleanup-script.ts`、`src/main/worktrees/worktree-overview.ts` | TS + Python3 | 删除确认后同步跑完整检查 + 同步 300s `git worktree remove` 导致 `WorktreeDeleteDialog` 阻塞卡死；**`op_remove` 最终比对缺少 `detachedCommits`**（需同步补齐 payload 与脚本）；**`has_submodules` 漏查已 deinit 但残留的 `<admin>/modules`** |
| **Rust 清理注册表与 Multi-repo** | `crates/elo-workspace/src/worktrees.rs`、`multi_repo.rs`、`elo-core/src/wiring.rs`、`src/main/shell/ipc-routing-table.ts:251-260` | Rust（非默认） | `wiring.rs:203,216` 未注 `CleanupGuard`；**`worktrees.rs:619-650` 将 `truncated` 反转当 `complete`**；IPC 协议与 TS 不匹配；`multi_repo.rs:199` 无 guard 时跳过会话检查继续删 |
| **CLI / 移动端 / iOS / Checkpoint** | `desktop-control-adapter.ts:101-110`、`mobile-git-actions.ts:374-430`、`WorktreeManagerSheet.swift`、`checkpoints.rs:309-340`、`mobile-checkpoints.ts:270-338` | TS / Rust / Swift | 移动端和 CLI 绕过桌面清理护栏直调 `worktreeRemove`；**Checkpoint Restore 仅靠 `--show-toplevel` 路径匹配，路径重建或复用时直接触发 ABA 覆盖写** |

### 1.2 核心架构现实约束（决定 v2 选型）
1. **默认引擎是 TS**：`src/main/shell/core-bridge.ts:154-158` 默认 `legacy-node`，Rust Daemon 并非必然常驻，Bot 路由全部 `legacyOnly`。任何只改 Rust 的 PR 在默认安装下几乎零收益。
2. **双端共用 SQLite 强版本锁与摘要测试**：TS（`src/main/core/database.ts:1091-1257`）与 Rust（`elo-core-db/src/open.rs:213-284`）共用 `moshi-core.sqlite` 且均锁定 `user_version = 45`，单边升版本会直接导致旧端拒启；同时 `database.test.ts:21-32` 对 `new CoreDatabase(":memory:")` 的完整 `sqlite_master` 做摘要校验。因此新扩展表必须参照 `RepoRuleStore`（在 `index.ts:496` 之后由独立 Store 建表）与 `crates/elo-core-db/src/hibernation.rs:5-23`（不推进 `user_version`）。
3. **双端本地 Host ID 分裂**：TS 为 `moshi-core`（`execution-contracts.ts:124`），Rust 为 `local`（`host_store.rs:15`），跨端持久记录必须先做规范化机器身份归一。
4. **锁全是进程内孤岛**：`RepoMetadataLock`（TS 内存 Map）、`WorktreeRegistry::MUTATION`（Rust 全局 Mutex）、`WorktreeCleanupService.removing`（TS 实例 Set）互不可见；`CheckoutWriterStore` 仅在 Bot 可写轮次生效，且启动时会把其他实例的无 PID 记录当陈旧记录直接清除（`checkout-writer-store.ts:119-146`）。

---

## 2. Codex × Claude 两轮交叉评审裁决总表（v1 → v2）

| 议题 | Codex（`gpt-6.3-astra`, `max`）裁决 | Claude（`claude-opus-5-6`, `high`）裁决 | v2 最终架构裁决 |
|---|---|---|---|
| **D1：清理扫描与 `rename` 时机（Q1）** | 坚决反对浅扫 `node_modules`/`target` 和“先解绑后深扫”（破坏 `worktree-cleanup-service.test.ts:390-401` 关会话前拒绝契约、解绑后 admin/index/reflog/子模块及 `git check-ignore` 语境丢失）；主张 PR 1 先做原路径后台作业，PR 3 再做先全检后 `rename` | R2 撤回“先 rename 后深扫”，完全接受 Codex 顺序；补充 PR 1 期间须禁止在待删目录新建会话，PR 3 提出 `git worktree lock` + 移至 `pending/` 后复扫再解绑，失败可无损 `rename` 回原处 | **完全收敛**：严禁浅扫、严禁先解绑后深扫。**PR 1** 落地原路径后台受控清理作业（UI 立即返回“清理中”且锁定禁新建会话）；**PR 3** 落地受控本地 `rename`（全检 → 关会话 → 复验 → `--lock` → `rename` 至 `pending/` → 复扫解绑 → `rename` 至 `ready/` → `forgetChat` → GC） |
| **D2：Trash 状态存储与防提前 GC（Q2）** | 否决方案 A（手删 admin）选方案 B（无 `--force` 单路径 `worktree remove`）；坚持 SQLite 单权威状态机，接受不动 `user_version` 的独立扩展表，合并成单张 `worktree_cleanup_jobs` 表 | 认同方案 B 且必须提前检查 `<admin>/modules`、有子模块走原同步路径；接受独立扩展表，并提出**双层物理屏障**：SQLite 管作业/进度/`forgetChat`，磁盘 `pending/` → `ready/` 目录边界作为 GC 唯一删除许可 | **强强融合**：采用方案 B（严禁 `--force` 与全局 `prune`，子模块走同步路径）；在 `moshi-core.sqlite` 新增独立扩展表 `worktree_cleanup_jobs`（不动 `user_version`，自带表版本），配合 PR 3 的 `pending/<id>/` → `ready/<id>/` 物理目录屏障，**仅当 DB 为 `gc_ready` 且位于 `ready/` 时才允许 GC unlink** |
| **D3：本地进程组与 SSH 异步回收（Q6）** | 指出 POSIX `mv` 跨卷退化拷贝违背 EXDEV；指出本机由 TS Main 调度受管子进程即可，无需脚本内 double-fork；主张 SSH 首期只走主端后台作业，延后远端脱管 GC 与 SSH 槽位池 | R2 同意 SSH 脱管回收延后，撤回“由下次扫描隐式续删”，改用 `os.rename` 严守 EXDEV；补充指出 `local-runner.ts:61-99` 超时会 `killTree` 杀整个进程组，因此本地后台任务必须由 TS Main 独立生命周期管理 | **完全收敛**：本地清理作业由 TS Main 持久化调度，不依赖脚本内脱离进程组；SSH 在 PR 1 通过主端后台作业立刻获得不卡 UI 的体验（断线转 `unknown`，重连核对不重放）；远端自主脱管 GC 与 SSH 预热统一延后 |
| **D4：CoW 实现边界（Q5）** | 提醒 `std::fs::copy` 会覆盖目标且 macOS `cp -c` 失败允许退回普通拷贝；R2 认同鉴于默认仍是 TS 引擎，先轻量化改 TS/脚本，暂不引入 `reflink-copy` crate；坚持临时目录、禁覆盖与重依赖禁硬拷回退 | 指出 Apple `clonefile(2)` 对目录 "strongly discouraged"；建议砍掉 `reflink-copy`，在 `session-worktree.ts` Linux 分支复用现有 `tmp → 克隆 → mv/rename` 流程接入 `cp --reflink=always`（失败退回 symlink） | **完全收敛**：砍掉 `reflink-copy` 新 crate 与整目录 `clonefile()`；PR 2 聚焦 TS/宿主脚本：① `session-worktree.ts` Linux 分支接入 `cp --reflink=always`（失败退回 symlink，绝不硬拷重依赖）；② macOS 保留现有 APFS 克隆并补齐失败/空间预算（严格禁回退场景本地可用 Node `COPYFILE_FICLONE_FORCE` 逐文件克隆）；③ 优化 TS Autopilot `copyIgnored` |
| **D5：Warm Pool 归属、ABA 与重置策略（Q3/Q7）** | 揪出固定路径撞上 **Checkpoint Restore / resume / follow-up 的 ABA 跨任务串写**，坚决否决双 `-f` 的 `git clean -ffdx`（会删嵌套独立仓）；主张先靠 PR 0 打点验证瓶颈，物理排他权归 `moshi-core.sqlite` | 揪出 `AutopilotEngine.ts:2357` `inbox_ready` 滞留未提交改动；R2 认同 ABA 无法靠收窄任务类型彻底挡住（用户随时可能在目录开聊天触发自动 checkpoint），提出用**「一次性预热备用工作区（永不复用路径）」**取代固定槽位复用，并在 PR 0 修复 Checkpoint 身份 UUID | **重大架构升级**：**废弃固定路径多槽位复用**！① PR 0 立即给 Checkpoint 补齐 Git admin 随机身份 UUID 校验；② 待 PR 0 实测数据证明“创建准备”确为瓶颈后，PR 4 仅落地**「一次性预热（Pre-warmed One-Shot Standby）」+ 外部共享包/构建缓存**（每个预热 worktree 路径唯一、借出即独占、用完走正常删除永不归还）——**零 ABA、零 `clean` 污染、零跨任务串味** |
| **Windows 范围（Q5）** | 列出 10+ 处 TS/Python 硬编码 POSIX 限制与长路径/`FILE_ID_INFO`/ReFS 校验/锁退避，必须独立拆出 | 同意移出 PR 1–PR 4，指出清理脚本依赖 `select` 管道和 `os.getuid`、Windows 无 PR 级 CI 门禁、Junction 写入穿透主仓必须删除 | **完全收敛**：砍掉自动 NTFS Junction；将 Windows 完整支持单列为独立后续平台工程，不在 PR 1–PR 4 虚承诺三端同步齐发 |

---

## 3. 目标架构与不可违反的安全不变量

### 3.1 不可违反的 9 条硬不变量
1. **全局禁止自动执行 `git worktree prune`**：PR 0 立即删掉 `WorktreeRuntime.ts:1064` 的 `prune`；解除注册一律走无 `--force` 的单目标 `git worktree remove -- <path>`（方案 B）。
2. **严禁浅扫或先解绑后深扫**：任何用户工作区删除前，必须在原路径、结束会话之前完成完整的 `nested_repository()`、挂载点与子模块检查。
3. **子模块与 `<admin>/modules` 一票否决快速路径**：除工作树 `.gitmodules` 外，必须检查 `<admin>/modules`（含已 deinit 残留）及 index gitlink；发现任意子模块证据即走原同步 `git worktree remove`。
4. **严禁跟随 symlink / ReparsePoint**：校验、克隆、`os.rename`、后台递归删除均必须逐级验证非链接、非跨设备挂载，绝不使用会跨卷拷贝的 POSIX `mv`。
5. **物理删除双重授权屏障**：PR 3 中，只有同时满足 **SQLite `worktree_cleanup_jobs.state = 'gc_ready'`** 且 **目录已原子移入 `ready/<id>/`**，后台 GC 才允许递归 unlink；任何中途异常一律转 `quarantined`（只隔离不自动删）。
6. **严禁破坏性 RPC 自动 Fallback 重放**：所有破坏性工作区 IPC 强制 `fallbackOnUnavailable: false` 并携带唯一持久化 `operationId`；断连转 `unknown`，恢复后先查询原操作状态。
7. **单一决策协调者与规范化物理身份**：近期由 **TS Main** 唯一决策桌面端工作区生命周期；物理身份统一归一为 `(machine_identity, canonical_repo_common_dir, canonical_checkout_root)`，消除 `moshi-core` vs `local` 键分裂。
8. **Checkpoint 与工作区身份强绑定（根治 ABA）**：通过 `git rev-parse --absolute-git-dir` 获取目录（主仓、linked worktree、`--separate-git-dir` 均适用），以 `noclobber` 原子写入随机 `moshi-workspace-id`；**TS 与 Rust 共写同一份 `checkpoints.json`，两者必须同 PR 落地（或先让 Rust `CheckpointRecord` 透传未知字段）**，防止 Rust 整文件重写抹掉 ID；记录有 ID 而 admin 文件缺失时直接拒绝（禁止懒创建），存量无 ID 记录在升级时一次性盖章或要求显式确认。
9. **严禁在 `moshi-core.sqlite` 单边推进 `user_version` 或破坏 `CoreDatabase` 摘要测试**：新增扩展表由独立 Store 在 `index.ts:496` 之后建表（`CREATE TABLE IF NOT EXISTS`），不进入 `CoreDatabase` 构造/迁移链，不修改共享 `user_version = 45`。

### 3.2 收敛后的整体数据流（PR 1 → PR 3 → PR 4）

```mermaid
flowchart TB
  subgraph Entry["统一入口（PR 0/PR 2 收口）"]
    E1["Desktop Cleanup UI / Sidebar"]
    E2["Autopilot / Bot / Mobile / CLI"]
  end

  subgraph Coord["TS Main 唯一协调层"]
    JOB["WorktreeCleanupCoordinator\noperationId + 禁新建会话锁"]
    DB[("moshi-core.sqlite\n独立扩展表 worktree_cleanup_jobs\n(不动 user_version)")]
    COW["Session / Autopilot CoW Provision\nAPFS cp -n -c -R / Linux cp --reflink=always\n(失败退回 symlink，重依赖禁硬拷)"]
    PRE["可选 PR 4：One-Shot Pre-warmed Standby\n后台预建 1 个唯一路径 --lock worktree\n借出独占，永不归还（零 ABA）"]
  end

  subgraph Exec["受控执行层"]
    P1["PR 1：原路径后台全检 + 原 Git remove"]
    P3["PR 3（本地受控）：全检 → 关会话 → 复验 → --lock\n→ os.rename 进 pending/<id>/ → 复扫解绑\n→ os.rename 进 ready/<id>/ → forgetChat → GC unlink"]
  end

  E1 & E2 --> JOB
  JOB <--> DB
  JOB --> P1
  JOB --> P3
  E1 & E2 --> COW
  E2 -.->|"仅 PR 0 数据证明创建是瓶颈时启用"| PRE
```

---

## 4. 核心模块详细设计

### 4.1 独立扩展表：`worktree_cleanup_jobs`（`moshi-core.sqlite`）

参照 `RepoRuleStore`（在 `index.ts:496` 之后由独立 Store 初始化建表，不进入 `CoreDatabase` 迁移链，避免触发 `database.test.ts:21-32` 的 `sqlite_master` 摘要测试报错）与 `hibernation.rs:5-23`（**不修改 `PRAGMA user_version`**）；表级结构演进由独立 Store 的 `meta` 键管理，状态枚举由 TS 校验（不在 DDL 用 `CHECK` 冻死，便于 PR 1 → PR 3 演进）：

```sql
CREATE TABLE IF NOT EXISTS worktree_cleanup_jobs (
  operation_id       TEXT PRIMARY KEY,
  host_id            TEXT NOT NULL,
  machine_identity   TEXT NOT NULL,
  repo_common_dir    TEXT NOT NULL,
  worktree_path      TEXT NOT NULL,
  git_admin_dir      TEXT,
  mode               TEXT NOT NULL,   -- TS 校验: 'sync_remove' | 'staged_trash'
  state              TEXT NOT NULL,   -- TS 校验: 'pending' | 'checking' | 'locking' | 'removing'
                                      --   | 'moved_pending' | 'unregistered' | 'gc_ready'
                                      --   | 'deleting' | 'completed' | 'failed' | 'unknown' | 'quarantined'
  expected_head      TEXT,
  expected_branch    TEXT,
  delete_branch      INTEGER NOT NULL DEFAULT 0,
  force              INTEGER NOT NULL DEFAULT 0,
  auth_snapshot_json TEXT NOT NULL,   -- 持久化用户确认范围与摘要，重启不依赖内存 Map
  pending_forget_json TEXT,           -- 仅在删除/解绑成功后执行的 chatId 清理列表
  trash_dir          TEXT,            -- PR 3 物理路径（pending/<id> 或 ready/<id>）
  branch_outcome     TEXT,            -- 独立记录分支删除/保留结果
  retry_count        INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wt_cleanup_jobs_active
  ON worktree_cleanup_jobs (host_id, state, updated_at);
```

**关键状态与重启自愈规则（覆盖 `local-runner.ts:60-63` `detached: true` 场景）**：
- **PR 1 仅使用**：`pending → checking → removing → completed | failed | unknown`。
- **PR 3 扩展使用**：`pending → checking → locking → moved_pending → unregistered → gc_ready → deleting → completed`（任意异常或证据不匹配转 `quarantined`，严禁自动删）。
- **应用退出保护**：若存在活跃清理作业，退出前给出提示或短等待，降低半途中断概率。
- **重启对账自愈（绝不凭旧内存 token 盲目重放删除）**：
  - `pending` / `checking` → 标 `failed` 要求重新扫描确认；
  - `locking`（PR 3 加锁前后崩溃）→ 检查 Git 锁原因，凡 `lock_reason == "moshi-cleanup:<opId>"` 的**自动解锁**（同时扫描清扫无主的同前缀残留锁），再标 `failed`；
  - `removing`（PR 1 `detached: true` 子进程可能在退出后已跑完）→ **先只读对账**：若该 worktree 已从 `git worktree list` 注销且目录已不存在，按删除成功处理并**补跑 `pending_forget_json` 与分支清理**后标 `completed`；否则标 `failed`；
  - `moved_pending`（PR 3 先写库再 `rename`，需区分两态）→ 若目录仍在原位，解锁并标 `failed`；若已移入 `pending/<opId>/payload`，校验 `<admin>` 与回链完好后再决定无损 `rename` 回原位并解锁，或转 `quarantined`；
  - `unregistered` → 确认 payload 在 `pending/<opId>` 后前滚移至 `ready/<opId>` 并置 `gc_ready`；
  - `gc_ready` / `deleting`（已确认在 `ready/<opId>/` 且 Git 已解绑）→ 允许受管 GC worker 幂等续删。

### 4.2 PR 1：后台受控清理作业（立竿见影解决 UI 卡顿）
1. 用户在清理弹窗确认后，TS Main 校验当前 `WorktreeCleanupService` 证据，写入 `worktree_cleanup_jobs(state='pending')`，在内存中对 `(host_id, canonical_worktree_path)` 加**删除中占位锁**（阻止新会话/Bot/Chat 在此目录启动），**立即向渲染进程返回 `{ accepted: true, operationId }`**（目标受理耗时 P95 < 100ms）。
2. UI 立刻释放弹窗阻塞（`WorktreeDeleteDialog` 不再锁死），在侧边栏/清理列表将该条目展示为“清理中”。
3. TS Main 后台队列按仓库串行执行**原有完整安全流程**：
   - 原路径完整 `nested_repository()` + `<admin>/modules` + `detachedCommits` 复验（任何风险立刻转 `failed` 并通知用户，**原目录与会话完好无损**）；
   - 结束已授权的会话与 tmux pane；
   - 再次证据复验后执行单目标 `git worktree remove` 与 compare-and-delete 分支清理；
   - 成功后才执行 `forgetChat` 与更新作业 `completed`；SSH 断线时标 `unknown`，重连后先只读查询状态。
4. 全程采集分阶段耗时指标（`t_preflight`、`t_end_sessions`、`t_git_remove`、`t_branch_delete`、`t_total`），为 PR 3 和 PR 4 提供真实数据依据。

### 4.3 PR 3：受控本地 `rename` + 双重屏障后台 GC（彻底消除数十秒删除等待）

**严格适用范围（缺一不可，否则自动走 PR 1 原路径）**：
- 本地 macOS / Linux（Windows 与 SSH 暂不走此路径）；
- 目录位于 ELO 明确托管的根目录（`~/.moshi/worktrees`、`<dataDirectory>/worktrees`、`<dataDirectory>/autopilot-worktrees`）内，或可安全使用同卷 `<git-common-dir>/moshi-trash`（严禁在用户仓库父目录建 `.trash`，避免被上层仓库 `git add -A` 误提交）；
- 无子模块（工作树 `.gitmodules`、`<admin>/modules`、index gitlink 全部为空）；
- 非 `locked`（除非确认是本作业刚上的临时锁）、与 Trash 根目录处于**同一文件系统**（必须使用 `os.rename`，绝不用会跨卷拷贝的 `mv`，遇 `EXDEV` 立即退回 PR 1 同步路径）。

**精确执行顺序（经 Git 2.44 实测校验；步骤 6 通过后只前滚不回滚）**：
```text
1. 原路径完整预检（含完整 nested_repository、挂载表检查、<admin>/modules、index gitlink）
2. 结束已授权会话 / tmux pane
3. 最终证据复验（head / branch / status / ignored / detachedCommits / 无新增活跃进程）
4. 先将 DB 置 state = 'locking'，再执行 git worktree lock --reason "moshi-cleanup:<opId>" <path>
   （防目录暂缺瞬间被外部 `git worktree prune` 顺手删掉 admin；崩溃后重启自动识别并解锁同前缀锁）
5. DB 置 state = 'moved_pending'；执行同卷原子 os.rename(path, <trash>/pending/<opId>/payload)
   └─ 失败（EXDEV/EBUSY/EACCES）→ 解锁、DB 置 failed，原目录纹丝不动
6. 【关键防绕过门禁】在 pending/<opId>/payload 内重跑完整 evidence() 与 nested_repository()：
   - 核验原路径仍不存在、payload 内 status/ignored 摘要与步骤 3 一致、无新增嵌套仓库/挂载点
   - （Git 2.44 实测：payload 内 git status 正常可用且不改写 gitdir 回链；补齐 rename 后 Git 跳过的干净检查）
   └─ 若不一致或异常 → 确认 <admin> 与回链仍完好后 os.rename 回原路径 → 解锁 → DB 置 failed；
      若 admin 已损则转 quarantined（绝不回滚损坏工作区）
   ※ 步骤 6 通过后进入只前滚区（严禁在解锁后再 rename 回原位）
7. 解锁并执行方案 B：git --git-dir=<common> worktree remove -- <original_path>（严禁 --force）
   └─ 复验 git worktree list 该条目已消失且其余记录完整；
   └─ 若因原路径被外部重建（T05）等原因失败 → 立即重新加锁保住 admin → 转 quarantined（不回滚不自动删）
8. DB 置 state = 'unregistered'；执行分支 compare-and-delete（单独记录 branch_outcome）
9. 原子 os.rename(<trash>/pending/<opId>, <trash>/ready/<opId>)；DB 置 state = 'gc_ready'
10. 执行 pending_forget_json（forgetChat）并通知 UI 清理完成
11. TS Main 独立受管后台 GC Worker（不继承 local-runner 进程组，限流 1~2 并发）
    仅扫描同时满足 DB='gc_ready' 且位于 ready/<opId>/ 的目录，执行不跟随 symlink 的安全递归 unlink
    → 删完后 DB 置 completed
```

### 4.4 PR 2：轻量化 CoW 与统一删除护栏（聚焦 TS 与宿主脚本）
不引入 `reflink-copy` crate，不调用 Apple 明确不推荐的整目录 `clonefile()`：
1. **统一 CLI / 移动端 / Bot 删除护栏（兼容既有客户端契约）**：
   - `remote-git:worktree-remove`（`mobile-git-actions.ts:415-431`）和 CLI（`desktop-control-adapter.ts:101-110`）保持线上 `{ok, removedPath}` 响应契约不变；
   - 旧版客户端传入的 `force: true` **严禁**等同于对嵌套仓库、跨挂载点或终止活跃会话的确认，命中安全阻断项时返回明确错误，绝不静默放行。
2. **Linux 会话目录共享（`src/main/sessions/session-worktree.ts`）**：
   - 在 `PROVISION_SCRIPT` 中仿照已验证的 macOS APFS 流程（`ownedpath` 校验 → 同父目录临时名 `tmp` → 克隆 → 原子不可覆盖发布），新增 Linux Btrfs/XFS 分支：
     - 先探针测试 GNU `cp --reflink=always`；
     - 成功则克隆进 `tmp` 后，用 **GNU `mv -n -T`**（`mv -h` 是 BSD 专有参数，Linux 不可用）配合现有事后存在性判定原子发布；
     - **不支持（如 ext4）或失败立即清理 `tmp` 并退回现有 symlink 路径，绝不对 `node_modules` 等重依赖回退全量物理硬拷贝**。
3. **macOS APFS 护栏与 TS Autopilot `copyIgnored` 优化**：
   - 保留现有 `apfs()` 同卷判定 + `cp -n -c -R` + `mv -h -n` 机制，补充失败与体积监控（**不在 Electron Main 主进程直接调 `COPYFILE_FICLONE_FORCE`**，避免阻塞 libuv 线程池和绕开 `ownedpath` 校验）；
   - TS Autopilot 保留现有 `copy_ignored` 相对仓库根与 2,000 文件上限语义，在受控子进程内对支持 CoW 的本地盘优先走 CoW，小文件允许回退普通拷贝。
4. **明确排除**：不实现自动 NTFS Junction（写入会穿透主仓，非只读）；Rust 侧复制原语留待未来 `worktrees` 域正式切换至 Rust 时再迁。

### 4.5 PR 4（数据驱动，可选）：一次性预热备用工作区（取代固定槽位复用）

> **前置准入条件**：仅当 PR 0 的真实生产耗时日志证明「冷创建 + 依赖准备」确实是高频瓶颈（而非仅清理慢），才启动 PR 4；默认关闭（feature flag `worktree.prewarm.enabled = false`）。

**为什么放弃“固定路径 Warm Pool 槽位复用”，改用「一次性预热（One-Shot Pre-warmed Standby）」？**
- Autopilot run 完成后停在 `inbox_ready` 等用户审阅/follow-up，commit/PR 也不释放目录，固定槽位极易长期被占满、命中率存疑；
- 现有系统（Checkpoint Restore、Autopilot resume/verify、Bot、Sidebar）高度依赖路径身份，固定路径复用必然面临 **ABA 跨任务串写**与 **`git clean` 隐形污染/嵌套仓误删**的死结。

**One-Shot Pre-warmed Standby 完整生命周期规范（立项前补齐）**：
1. **后台静默预热与总量上限**：
   - 仅限本地、非子模块仓库；每活跃项目最多 1 个，设**全局预热总数上限**与**最低剩余磁盘保护**（每个备用项是完整检出，避免占满磁盘）；
   - 后台在 `~/.moshi/prewarm/<repo-hash>/<unique-uuid>` 预建 detached worktree，加 `git worktree add --lock --reason "moshi-prewarm:<id>"`；
   - **仅预热 Git 检出与不可变基础状态**：`.worktreeinclude`（如 `.env`）与 `sharedDirectories` 延后到**借出时刻**再物化，避免预热到借出期间 `.env` 过期。
2. **全链路过滤与孤儿回收**：
   - 侧边栏（`src/main/worktrees/worktree-overview.ts:116` 仅传 0/1 `locked` 不带原因）、清理扫描、移动端与 CLI 统一按路径前缀 `~/.moshi/prewarm/` 过滤隐藏；
   - 启动对账与开关关闭时，统一扫描 `moshi-prewarm:*` 锁，按“解锁 + 标准删除”回收过期或孤儿备用项。
3. **借出移交协议（Git 2.44 实测验证）**：
   - 借出时允许对轻度基线漂移做增量 `git switch --detach <target_base>`（提升命中率，不必因一次新提交就全盘丢弃重拉）；
   - 按顺序完成正式移交：**`git worktree unlock` → `git worktree move`（移至标准目标命名路径，如会话的 `<repo>-<leaf>` 或 Autopilot 的 `rootPath`，确保纳入种子根与 PR 3 托管根且 UI 正常显示）→ `git switch -c <target_branch>`**（Autopilot 同步补建 `ownerRef`），随后物化 `.worktreeinclude` 与共享目录；
   - 移交后归该任务永久独占、**永不归还**，后台再异步补建下一个新唯一路径的备用项。
4. **重编译缓存复用解耦到外部**：
   - Rust 增量编译通过 `sccache` / 受控共享构建缓存解决，Node 通过 `pnpm` 全局 store，Python 通过 `uv` 全局硬链接 cache——**彻底把“缓存复用”与“工作区目录路径复用”解耦**。

---

## 5. 分阶段落地路线（已吸收双模型共识重排）

| 阶段 | 范围与核心交付 | 明确排除 | 回滚 / 开关 |
|---|---|---|---|
| **PR 0a（TS 止血 + 观测）** | ① 删除 `WorktreeRuntime.ts:1064` 全局 `prune`；② `src/main/shell/ipc-routing-table.ts:251-260` 暂将 Rust `worktrees.inspect/remove` 设为 `legacyOnly`（且强约束破坏性 RPC `fallbackOnUnavailable: false`）；③ `worktree-cleanup-script.ts` 补 `<admin>/modules` & index gitlink 检查；④ payload 与脚本 `op_remove` 同步补 `detachedCommits` 最终比对；⑤ 补齐清理/创建分阶段耗时埋点 | Checkpoint ID 单独与 Rust 同 PR 落地（避免双端覆写） | 纯 Bug 修复与只读观测 |
| **PR 0b（Rust 止血 + 双端 Checkpoint 身份校验）** | ① 修复 `crates/elo-workspace/src/worktrees.rs:619-650` `truncated/complete` 语义反转及测试替身，改用严格目标探测；② 修复 `crates/elo-autopilot/src/worktree.rs:544-595` rollback 校验原始 `base` 做 CAS；③ `multi_repo.rs:199` 无 `guard` 时拒绝删除；④ **TS（`mobile-checkpoints.ts`）与 Rust（`checkpoints.rs`）原子同 PR 落地** `<absolute-git-dir>/moshi-workspace-id` 校验（`noclobber` 写入 + 未知字段保留 + 缺失拒绝） | 不启用 Rust 清理路由 | 纯安全修复 |
| **PR 1（后台受控清理作业）** | 由独立 Store（`index.ts:496` 之后）在 `moshi-core.sqlite` 建扩展表 `worktree_cleanup_jobs`（不动 `user_version`、不碰 `CoreDatabase` 迁移链）；TS Main 实现后台清理作业队列、重启 `removing` 对账补跑 `forgetChat`/分支删除、退出等待提示与清理中禁新建会话锁；覆盖本地 macOS/Linux 与在线 SSH | 不做 `rename`、不做远端脱管 GC | `worktree.asyncCleanup`（关闭即回退同步等待） |
| **PR 2（统一删除护栏 + 轻量 CoW）** | ① 将 CLI（`desktop-control-adapter.ts`）、移动端（`mobile-git-actions.ts`）、Autopilot 与 Bot 孤儿清理收口到同一套嵌套仓/子模块/锁护栏（保持 `{ok, removedPath}` 契约，`force: true` 不绕过安全阻断）；② `session-worktree.ts` Linux 分支接入 `cp --reflink=always` + `mv -n -T`（失败退回 symlink）；③ macOS 加强 APFS 克隆守卫与 TS Autopilot `copyIgnored` CoW 优化 | 不引入 `reflink-copy` crate、不做主进程 `COPYFILE_FICLONE_FORCE`、不做 Junction、不含 Windows | `worktree.cowCopy`（可关闭） |
| **PR 3（受控本地 `rename` + 双屏障 GC）** | 仅对本地受控托管工作区启用 PR 3 十一阶段协议（`locking` → `--lock` → `pending/<id>/` → **payload 内重跑完整 `evidence()` + 深扫** → 只前滚解绑 → `ready/<id>/` → 受管后台 GC Worker；重启清扫 `moshi-cleanup:*` 残留锁；T05 失败重加锁转 `quarantined`） | 不覆盖 SSH、不覆盖 Windows、不碰任意外部目录 | `worktree.stagedTrash`（初期默认关闭，故障注入达标后灰度开启） |
| **PR 4（可选：一次性预热）** | **需 PR 0 耗时数据批准**：本地每项目最多 1 个唯一路径预热备用 worktree（`~/.moshi/prewarm/` 前缀过滤、`--lock` 启动对账、`unlock → git worktree move → git switch -c` 移交、借出再物化 `.env`/共享目录、增量 `git switch --detach` + 全局上限），配合外部缓存指引 | 不做固定路径复用、不做通用 Bot/SSH 池 | `worktree.prewarm.enabled`（默认关闭） |
| **独立后续工程（Windows & SSH 深化）** | ① Windows 平台专题（解除 TS `/` 路径限制、重写非 POSIX 清理探测、`FILE_ID_INFO` 物理身份、长路径与句柄锁退避、Win11 ReFS 能力校验、补齐 PR 级 Windows CI）；② SSH 远端操作日志与可重入 GC；③ 待成熟后再评估 Linux 远程内核 `OverlayFS` / LayerFS | 不捆绑 PR 0–PR 4 进度 | 独立 RFC 评审 |

---

## 6. 验收测试矩阵与性能口径

### 6.1 强制合入门槛：安全与故障注入用例（T01–T20）

| 编号 | 故障 / 并发场景 | 必须满足的结果 | 对应 PR |
|---|---|---|---|
| **T01** | 删除期间同一目录触发新建会话 / Bot / Chat | 被占位锁明确拒绝，绝不并发写入 | PR 1 |
| **T02** | 同一本地物理 checkout 通过 `moshi-core` / `local` 或路径别名访问 | 归一为同一规范物理身份 | PR 0 / PR 1 |
| **T03** | `locking`（加锁后）或 `rename` 至 `pending/<id>/` 后立即强杀进程 | 重启自动解锁 `moshi-cleanup:<opId>` 残留锁，识别 `moved_pending`（含目录仍在原位情况），**GC 严禁提前删除** | PR 3 |
| **T04** | 步骤 3→5 之间发生新写入，或 `pending/` 复扫发现摘要不一致/新增嵌套仓 | 步骤 6 payload 内 `evidence()` 拦截，确认 admin 完好后无损 `rename` 回原路径并解锁（若已过步骤 6 或 admin 受损则转 `quarantined`） | PR 3 |
| **T05** | `rename` 移走后原路径被外部重新创建同名目录 | 解绑前校验失败，**立即重加锁保住 admin** 后转 `quarantined`，**新目录绝不受影响** | PR 3 |
| **T06** | SSH / RPC 删除已执行但网络断开响应丢失 | 作业转 `unknown`，重连先查询状态，**绝不触发自动 fallback 重放** | PR 0 / PR 1 |
| **T07** | worktree 删除后在同路径重建，旧任务尝试 Checkpoint Restore | `moshi-workspace-id` 不匹配，**明确拒绝覆盖写** | PR 0 |
| **T08** | 存在已 deinit 但 `<admin>/modules` 仍残留的子模块 | 拒绝走 `rename` 快速路径，走原同步保护逻辑 | PR 0 / PR 3 |
| **T09** | Rust Autopilot setup 产生新提交后失败触发 rollback | 检测到分支已偏离 `base`，**保留新提交与分支** | PR 0b |
| **T10** | `node_modules/` 深层（含 `@scope/pkg`）存在普通或 bare Git 仓库 | 清理在**结束会话前**拒绝（`worktree-cleanup-service.test.ts:390-401` 语义不变） | PR 1 / PR 3 |
| **T11** | Rust `WorktreeRegistry` 父目录超过 5,000 个条目 | 不误判真实存在目录为 `StaleMissing` | PR 0b |
| **T12** | 扫描确认后到最终删除前，保护 detached HEAD 的最后一个 ref 消失 | `expect.detachedCommits` 复验失败，拒绝删除 | PR 0a |
| **T13** | 跨分区 / 跨卷目录尝试触发 `stagedTrash` | `os.rename` 触发 `EXDEV` 或前置卷检查不通过，退回同步路径，绝不跨卷拷贝 | PR 3 |
| **T14** | 外部同时存在 missing worktree 记录，对目标执行清理 | 严禁 `git worktree prune`，其他缺失记录完好保留 | PR 0a / PR 3 |
| **T15** | 启用 `worktree_cleanup_jobs` 扩展表后，用旧版 Electron（v45）启动 | `user_version` 仍为 45，旧版可正常打开数据库不崩溃 | PR 1 |
| **T16** | `ready/` 中某个目录因权限/锁反复删除失败 | 转 `quarantined` 停止无限重试，受限于积压告警阈值，不阻塞其他任务 | PR 3 |
| **T17** | Linux ext4 宿主机执行 `session-worktree` 共享目录 CoW | `cp --reflink=always` 失败后清掉 `tmp` 退回 symlink，绝不退化为硬拷 | PR 2 |
| **T18** | PR 1 清理期间应用强退，但 `detached` 子进程已在后台删完 worktree | 重启只读对账识别已完成，**补跑 `pending_forget_json` 与分支清理**后标 `completed` | PR 1 |
| **T19** | `CoreDatabase` 摘要测试（`database.test.ts:21-32`）与独立 `worktree_cleanup_jobs` Store 并存 | `database.test.ts` 通过，双端 `user_version = 45` 不变 | PR 1 |
| **T20** | TS 写入带 `moshi-workspace-id` 的 checkpoint 后，Rust 侧执行一次 checkpoint create | Rust 保留并同步写入 `moshi-workspace-id`，不抹掉已有记录字段 | PR 0b |

### 6.2 性能验收口径（以 PR 0 实测基线为准，不做空口承诺）
- **清理前台受理耗时**：单独统计 `confirm → accepted`（目标 P95 < 100ms，UI 弹窗即时释放）。
- **清理分阶段分解耗时**：分别记录 `preflight`（安全预检）、`unregister`（逻辑解绑，PR 3 目标秒级内释放分支名）、`gc_unlink`（后台物理释放）。
- **创建与 CoW 收益**：分别记录 `git worktree add`、`copy/clone`、`setup` 耗时，以及 APFS / Btrfs / XFS 的实际物理块增量（而非 `du` 逻辑大小）。
- **PR 4 准入门槛**：仅当 PR 0/PR 2 实测数据表明“冷创建与依赖准备”占高频任务等待大头时，才进入实施。

---

## 7. 决策记录

- **PR 4 策略（✅ 已确认 · 2027-01-01）**：采用「**一次性预热备用工作区（唯一路径、用完即弃）+ 外部共享缓存**」完全取代 v1 的固定路径槽位复用，并在 PR 0–PR 3 收集真实耗时基线数据后再决定是否投入 PR 4 开发。
- **三模型终审状态（✅ 全部收口 · v2.1）**：
  - Round 1 & Round 2 交叉评审：Codex（`gpt-6.3-astra`，`max`）× Claude（`claude-opus-5-6`，`high`）；
  - Round 3 独立终审与 Git 2.44 实测：Claude Fable 5.2（`claude-fable-5-2`，`high`），其提出的全部 8 项 P0/P1/P2 修订（含 PR 3 `rename` 后 `evidence()` 复验、`locking` 残留硬锁回收、步骤 6 后只前滚不回滚、`checkpoints.json` TS/Rust 同 PR 防覆写、独立 Store 避开 `database.test.ts` 摘要测试、`removing` 重启对账补跑 `forgetChat`、Linux `mv -n -T`、以及 PR 4 完整过滤/回收/`git worktree move` 移交协议）已全部合入本定稿。

---

## 8. PR 0 实施记录（2027-01-01）

PR 0a 与 PR 0b 的代码和测试已完成。以下几处与前文不同，后续 PR 以本节为准。

- **index gitlink 不算子模块证据**（修正 §3.1 第 3 条、§4.3 的准入条件）。Git 2.44 实测：从未初始化的 gitlink 没有自己的仓库，不带 `--force` 也能删除，且不丢数据。若按 gitlink 判断，含子模块的仓库里每个 worktree 都要人工确认。实际判据是 `<admin>/modules` 存在，或 `.gitmodules` 列出的路径下有 `.git`。
- **目录已丢失的 worktree 也要查 `<admin>/modules`**。这种情况下 Git 不做子模块检查，会连同其中的子模块仓库一起删掉。admin 目录找不到，或有多条记录指向同一路径时，一律按“含子模块”处理。
- **最终复验紧贴 `git worktree remove` 之前**。嵌套仓扫描和 tmux 检查期间，HEAD、分支、游离提交和子模块都可能变化，所以在这两步之后再核对一次。PR 3 在 `rename` 前后也要保留这一步。
- **旧 Checkpoint（没有 `workspaceId`）按 `<admin>/commondir` 的 mtime 判断**：worktree 建得比 Checkpoint 晚就拒绝恢复。精度是秒，同一秒内删除并重建的目录识别不出来。
- **Rust 多仓删除目前不可用**：没有接入 `CleanupGuard` 时直接返回 `Unavailable`。

**本机耗时样本**（macOS / APFS，48,800 个条目，约 1.4 GB；创建和克隆各 4 次，删除 5 次，测试时机器有其他负载）：

| 步骤 | 耗时 |
|---|---|
| `git worktree add` | 0.5–0.7 s |
| `cp -Rc` 克隆 `node_modules` | 7.3–8.5 s |
| 删除前检查（scan） | 0.45–0.88 s |
| 删除脚本合计 | 3.3–4.6 s |
| 其中 `git worktree remove` | 2.9–4.1 s（占 87–93%） |

这组数据支持 PR 1 和 PR 3 的方向：删除的时间几乎都花在物理删文件上。它也说明逐文件 APFS 克隆并不快，PR 2 应把克隆耗时作为单独指标。PR 4 是否启动，仍以 `logs/worktree-timing.jsonl` 的真实使用数据为准。

## 9. PR 1 实施记录（2027-01-01）

以下几处与 §4.1、§4.2 不同，以本节为准。

- **作业表更简单**：`operation_id`、`state`、`target_json`、`row_json`、`forget_json`、`result_json`、`created_at`、`updated_at`。没有查询需要用到其余字段，所以没有拆成单独的列。已结束的作业在窗口确认看到后删除，没人确认的保留 7 天。
- **对账完全只读**（修正 §4.1 和 T18 的“补跑分支清理”）。应用退出或断线期间，用户可能已经用同名分支重新开工，提交也可能相同，这时补删会删掉新分支。所以恢复时只报告分支还在不在，不再删除；聊天记录的清理照常补跑。补跑之前按 git 的登记目录（`<git-common-dir>/worktrees/<名字>` 及其 inode）确认 worktree 真的没了：登记还在，说明它只是被移走了，聊天记录全部保留；不知道登记目录时也保留。
- **结果未知期间**，同一仓库的下一个删除要等 320 秒（脚本时限 300 秒加 20 秒余量）或等到对账出结果。
- **最终复验的顺序**是：嵌套仓扫描 → tmux 检查 → 文件摘要与 HEAD → `git worktree remove`。原来先算文件摘要再扫描，扫描期间保存的文件会被 `--force` 一起删掉。
- **占位锁是双向的**：正在删除的目录不能开始新工作；正在启动会话或聊天、或有 Autopilot 任务在跑的目录也不能删除。Autopilot 在入队和真正开始时各检查一次。
- **开关**：见 §12 的“删除方式”。选“等待完成”时，请求等删除结束才返回。

**已知限制**：远程主机上，用软链别名（如 `~/current`）启动会话时，ELO 认不出它指向正在删除的目录。后果是会话启动在一个随后消失的目录里，已有文件不受影响。

## 10. PR 2 实施记录（2027-01-01）

- **删除入口合并为一个**：手机、CLI、Bot 孤儿清理和 Autopilot 的 ship/discard 都调用 `discardWorktree`，走 PR 1 的同一条队列和检查。`{ok, removedPath}` 契约不变。
- **`force` 只放弃未提交的文件**。以下情况带 `force` 也拒绝：锁定、里面有别的仓库或挂载点、有会话或 tmux、Bot 对话在用、游离提交、子模块里有没推送的提交或 stash。Git 忽略的文件照 git 的行为一起删除。分支和聊天记录保留。
- **带子模块的 worktree 不带 `force` 时不删**，和 git 一样，也不会替用户加 `--force`：子模块里被忽略的文件、只剩 reflog 记得的提交，扫描看不全。带 `force` 时**按提交数判断**，而不是一律放行：统计 `<admin>/modules` 里各仓库的分支、HEAD 和 stash 有多少提交不在它的远端上，0 就放行，数不出来按有处理。标签指向的提交只有出现在该子模块自己的 reflog 里才计入：在这里提交过的会算，随子模块拉下来的不会；reflog 已过期、分不清时拒绝。删除前最后一刻再数一次。
- **Autopilot 回滚**发生在任务还占着目录时，不能走队列，改为先单独检查。里面有别的仓库、挂载点、未推送的子模块提交，或主机上没法检查（如没有 python3）时，保留目录并说明原因。
- **合并成功后清理被拒绝**，任务仍标记为已合并，并提示工作树没有删除。
- **同一仓库上一次删除的结果还没确认时**，新的删除请求当场拒绝，不排队等待。手机端对删除请求的等待上限从 30 秒提高到 330 秒。
- **主机连接状态**：本机不看连接状态；远端主机断开时拒绝删除，因为看不到上面有没有会话。
- **Windows 本机**仍直接用 `git worktree remove`，因为检查脚本需要 POSIX 主机。
- **Linux 克隆**先用一个文件实测 `cp --reflink=always` 和 `mv -n -T` 都可用，再克隆整个目录，不看工具名或版本。克隆用 `cp -a`，保留时间戳和硬链接。
- **Autopilot 的忽略文件**满 1 MiB 才启动子进程 `cp` 克隆，小文件仍由主进程复制。
- **克隆中途失败**时先补上目录的写权限再删临时目录，只读目录不会留下残余。XFS 上用一个无权读取的文件实测过，dash 和 busybox 都退回软链接且没有残留。
- **已知限制**：检查之后才新建的嵌套仓库仍可能被一起删掉。这是原来就有的竞态，PR 3 在托管目录内解决它。
- **监控**：`logs/worktree-timing.jsonl` 的创建记录增加 `cloned`、`cloneFailed`、`cloneKib`（克隆前后可用空间之差）。
- **开关**：设置项 `worktree.cowCopy`，默认开；环境变量 `MOSHI_WORKTREE_SWITCH_COW_COPY`。关闭后 macOS 和 Linux 都用软链接。

**Linux 实测**（Debian 12 虚拟机，coreutils 9.1，dash 和 busybox 各跑一遍；约 300 个文件、60 MB）：

| 文件系统 | 结果 | 耗时 | 多占磁盘 |
|---|---|---|---|
| ext4 | 软链接，没有残留 | 12–18 ms | 0 |
| XFS | 克隆 | 15–23 ms | 172 KiB |
| Btrfs | 克隆 | 14–24 ms | 0 |

## 11. PR 3 实施记录（2027-01-01）

- **默认关闭**。打开方式：在 §12 的“删除方式”里选“快速删除”。换成别的方式后不再移动新的目录，已经在垃圾目录里的照常清理和恢复。
- **适用范围**：本机、三个托管根目录内、没有子模块（包括只存在于 index 里的）、和 `<dataDirectory>/worktree-trash` 在同一文件系统。`.git` 里写的是相对路径（git 的 `worktree.useRelativePaths`）时也不移动，因为移走后链接会失效。不符合的一律原地删除，和 PR 1 相同。没有采用 `<git-common-dir>/moshi-trash`。

**执行顺序**，在一次脚本运行里完成，和 §4.3 有两处不同：

1. 写日志，给 git 记录加锁，`rename` 到 `pending/<id>`。锁直接写进日志记下的那条记录，不按路径找，以免锁到刚换上来的另一个 worktree。别人已经锁了，或目录已经不是用户确认的那个，就拒绝删除，不退回原地删除。
2. **让 git 的记录指向 `pending/<id>`**（改写 `<admin>/gitdir`，和 `git worktree move` 的做法一样）。§4.3 里记录一直指向原位置，实测发现如果有人在最后一刻把副本放回原位置，git 会把副本当成原来的 worktree 删掉。现在原位置之后出现什么都不受影响，也不需要因此隔离。
3. 完整复查。不一致就放回原处、恢复记录并解锁；原位置被占用时留在 `pending/`，转 `quarantined`。它仍是一个可用的 checkout，`git worktree list` 里能看到位置，ELO 不再处理。
4. 记下 `verified`，**先** `rename` 到 `ready/<id>`，再解锁并用不带 `--force` 的 `git worktree remove` 去掉记录。这时记录指向的位置已经空了，git 只会删掉记录。

**状态和恢复**：

- 状态写在磁盘日志 `<id>.journal` 里，不写进作业表（与 §4.1 不同）。日志记录仓库、路径、用户确认的内容，以及目录和 git 记录的 inode，每一步先核对是不是同一个。正在执行的进程持有文件锁，进程被杀时，锁会留到它启动的最后一条 git 命令结束。
- 崩溃后，没复查完的放回原处；复查完的重新完整核对一遍再继续，不一致同样放回原处。
- 后台清理要求：`worktree_trash` 表里是 `gc_ready`，目录在 `ready/` 里且 inode 一致，日志里有 `verified`，git 已经没有这条记录。一次清理一个，降低优先级，失败 5 次后不再重试，不影响其他目录。清理记入 `worktree-timing.jsonl`，操作名 `empty`。

**实测发现并修复的问题**（macOS git 2.44；Debian 12，内核 6.1，git 2.39.5）：

| 问题 | 影响 |
|---|---|
| 同一文件系统的绑定挂载设备号相同，原来的检查认不出来 | 挂载的目录会被清空，原地删除也有这个问题。现在同时查 `/proc/self/mountinfo` |
| Btrfs 上已打开的目录句柄看不到之后移进来的条目 | 清理报“目录非空”。现在每次列目录都重新打开 |
| 移动失败也算作进展 | 清理空转到 300 秒超时 |

**验证**：

- 脚本在移动、复查、放回、恢复和清理过程中执行的每一行都用 `kill -9` 结束一次，恢复过程也在随机行结束。APFS、ext4、XFS、Btrfs 共约 1,400 次，文件和 git 记录每次都完整，没有残留的锁。
- 逐一去掉 13 项保护，每次都有测试失败。挂载检查和 Btrfs 的问题只在虚拟机里验证过。

**耗时**：

| 文件系统、文件数 | 原地删除 | 移走后返回 | 后台清理 |
|---|---|---|---|
| APFS，48,000 | 2.3 秒 | 0.3 秒 | 2.7 秒 |
| ext4，20,000 | 0.14 秒 | 0.11 秒 | 0.11 秒 |

Linux 虚拟机上差别很小，收益主要在 macOS。

**已知限制**：复查之后，仍在这个目录里运行的进程写的文件会随后台清理一起删掉。原地删除也有这个空档，只是更短。没有测过断电。

## 12. 删除方式和两处修复（2027-01-02）

**设置 › Worktree 清理 › 删除方式**，存在设置表的 `worktree.deletion` 里，取代 `worktree.asyncCleanup` 和 `worktree.stagedTrash` 两个开关（都没有发布过）以及对应的环境变量：

| 选项 | 值 | 行为 |
|---|---|---|
| 等待完成 | `wait` | 文件删完才返回结果 |
| 后台删除（默认） | `background` | 立刻返回，在后台原地删除（PR 1） |
| 快速删除（实验） | `fast` | 立刻返回；符合 §11 适用范围的先移走再删，其余按后台删除处理 |

三种方式的检查完全相同。改动从下一次删除开始生效，手机、CLI、Bot 和 Autopilot 的删除也按这个设置决定是否先移走。

**只读目录**（例如 Go 的模块缓存）：`git worktree remove` 碰到第一个删不掉的文件就停下，但不管有没有删完都会去掉自己的记录，结果是记录没了、目录还在，ELO 却说没有删除。现在：

- git 失败而记录已经没了时，由脚本接着删完剩下的文件，和后台清理用同一段代码，只读目录先加上写权限。
- 仍然删不掉时，说明记录已去掉、目录还在哪里。
- 里面有别的用户的目录（例如容器以 root 写的文件）时，在结束会话和删除任何文件之前就拒绝。
- Autopilot 启动失败后的回滚也有这个问题，删除前先给只读目录加上写权限。

**Autopilot 误报已合并**：设置脚本或 Agent 离开任务分支后，新提交在别的分支或游离的 HEAD 上，合并和推送用的仍是任务分支，git 正常返回，任务就被标成已合并。现在合并和推送前先检查，worktree 里有任务分支没有的提交就拒绝，并说明它们在哪个分支上。不改为合并当前分支，因为那可能把整条别的开发线合进目标分支。

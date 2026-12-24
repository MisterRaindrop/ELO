# ELO 端到端测试与防回归体系方案（v2 · 定稿草案）

> **版本说明**：本版基于 **Codex（GPT-6.2）** 与 **Claude（Fable）** 对 v1 方案的源码级对抗评审收敛重构。  
> **核心变化**：砍掉约一半过度工程化范围（冻结 Autofix 自动开 PR、暂缓 `packages/e2e-flywheel/` 提前抽包、取消每晚 5+3 条 Computer Use 全量配额），将重心拉回到 **ELO 真实故障链（状态机 / 审批 / 终端重连 / 持久会话恢复）+ PR 门禁防空转 + 闲置 Mac 差异补测 + 极简沉淀闭环**。  
> **唯一北极星验收标准**：下次有人改坏重连、审批或任务恢复，普通 PR 能否在几分钟内指出「哪一次旧操作影响了哪个新会话」，并给出 100% 可重放的证据。

---

## 1. 评审收敛后的架构裁决

经过双模型独立对照仓库源码审视，v1 方案最大的偏差是把「每天能无人值守跑多少 AI 流程」当成了「能防住多少严重回归」。基于当前仓库源码（[CHANGELOG.md](../../CHANGELOG.md)、[vitest.config.ts](../../vitest.config.ts)、[ci.yml](../../.github/workflows/ci.yml)、[run-local-nightly.mjs](../../scripts/autotest/run-local-nightly.mjs)），最终架构裁决如下：

| 裁决 | 范围 | 核心理由 |
|---|---|---|
| **坚决保留** | 现有跨平台 PR CI、L1/L2 升级兼容测试、真实 Daemon/PTY 集成、少量 Playwright 核心旅程与 profile 隔离、跨机 Gateway/Checkpoint 冒烟、包体与内存度量、闲置 Mac 专用测试机、环境异常降级不误报、绝不自动合并 | 直接覆盖桌面端最贵、最难手测的回归风险，且大部分资产已在仓内就绪 |
| **大改 / 替换** | 1. **主发现引擎**：AI 运行时点 GUI → **`fast-check` Model-based + Daemon/传输层故障注入**<br>2. **沉淀方式**：LLM + ddmin + CU 轨迹强转 UI → **失败的 seed + 收缩命令序列**直接沉淀为最低成本确定性回归<br>3. **LLM 角色**：从运行时高频执行 → **编写时辅助** + **阶段二解锁的确定性 Autofix → Draft PR 闭环**（只接确定性可重放失败，强制 `guard-diff` + 红转绿验证 + 异构双模型交叉审 + 人审合并）<br>4. **Computer Use**：从每晚 5+3 条必跑 → **低频/发版前 1～2 条原生路径独立采样**（仅出报告）<br>5. **Mac 职责**：不重复串行重跑 CI 全量，按 Commit **只补环境差异轨**<br>6. **证据协议**：重型 Evidence v2 → **极薄扁平结果索引**（`run-index.jsonl`）<br>7. **Flaky 判定**：高危并发红线**首败即保高优**，不再用「3 次重跑」把低概率真竞态洗白成 Flaky<br>8. **GUI 定位**：用 `data-testid` 逐步替换当前绑定 CSS 类名和中英文 `aria-label` 的脆性选择器 | ELO 真实重灾区在跨进程状态机、并发竞态、重连与打包；Model-based 比视觉模型便宜两个数量级且 100% 可重放，天然是 Autofix 最稳的确定性输入源 |
| **直接砍掉（已有脚本冻结不接线）** | ❌ **对模糊 GUI/Computer Use 视觉失败做自动修复或自动 Merge**<br>❌ 现阶段抽 `packages/e2e-flywheel/`、强制零 `src/` 导入、开源 Demo App<br>❌ 热点/冷区策略轮转、覆盖账本、外部情报候选池作为首期必建<br>❌ 闲置 Mac 每晚串行重跑 CI 已通过的全量单测<br>❌ 每日 120Hz 掉帧轨（Dummy Plug 60Hz 下基本必跳） | ① 自动修只能接 100% 确定性可重放失败并只开 Draft PR，绝不自动合并 main；② 过早禁止导入 `src/` 反而挡住 ELO 最需要的执行状态与故障注入接口；③ 开源须等出现第 2 个真实被测项目再抽离 |

---

## 2. 必须优先修复的 3 个现有源码断层

在新增任何测试基础设施前，先补齐双模型共同定位到的 3 个硬伤：

1. **防空转：回归套件未接入常规执行入口**
   - [vitest.config.ts](../../vitest.config.ts) 排除了 `tests/nightly/**`；
   - [run-local-nightly.mjs](../../scripts/autotest/run-local-nightly.mjs) 的 `--suite full` 未包含 `tests/nightly/regressions/`（而 [crystallize.mjs](../../scripts/autotest/crystallize.mjs) 默认正写到这里）；
   - [nightly-test.yml](../../.github/workflows/nightly-test.yml) 仅支持手动 `workflow_dispatch`，[oss-readiness-e2e.spec.ts](../../tests/specs/oss-readiness-e2e.spec.ts) 未传 `MOSHI_OSS_E2E=1` 时会整组静默跳过。
   - **硬性修复规则**：每条必跑轨道必须输出 `预期用例数 / 实际执行数 / 跳过原因`，**零执行绝不能报绿**；已确认的回归测试优先直接放进对应模块单测/集成测试（由 PR CI 直接执行），只有依赖特殊环境的用例才放 `tests/nightly/regressions/` 并显式接入执行入口。
2. **隔离漏洞：`ELO QA.app` 不能只靠 `ELO_APP_ID` 隔离**
   - [runtime-profile.ts](../../src/main/runtime-profile.ts) 只按非官方 App ID 派生了 `userData`、`keychainService` 和 SSH control 前缀；但 `src/main/` 下仍有 **36 个非测试文件直接引用 `~/.moshi`**（例如 [mobile-bootstrap.ts](../../src/main/bootstrap/mobile-bootstrap.ts)、[uplink-bootstrap.ts](../../src/main/bootstrap/uplink-bootstrap.ts)）。
   - **硬性修复规则**：闲置 MacBook **必须使用独立 macOS 系统账号（独立 `$HOME`、独立 Keychain、独立 `~/.moshi`）作为第一道强隔离**，`ELO_APP_ID=com.misterraindrop.moshihub.qa` 作为第二道隔离；同时逐步核查并收敛产品代码里的硬编码 `~/.moshi` 路径。
3. **选择器与脚本失配**
   - [default-strategies.json](../../tests/knowledge/strategies/default-strategies.json) 前 4 张策略卡中有 3 张引用了 [live-electron-adapter.mjs](../../tests/harness/live-electron-adapter.mjs) 未注册的控件；现有 GUI 用例选择器强绑定 CSS 类名和中英文 `aria-label`。
   - **硬性修复规则**：关键交互控件补充稳定 `data-testid`，不再依赖语言相关的 `aria-label` 或易变样式类。

---

## 3. 顶层架构蓝图

```mermaid
flowchart TB
  subgraph PR["PR 门禁（分钟级 · GitHub Actions CI）"]
    PR1["typecheck + Vitest 单元/集成 + cargo test"]
    PR2["升级兼容契约 + 固定故障序列回归"]
    PR3["L3 Playwright GUI (Linux xvfb, data-testid) + 包体度量"]
  end

  subgraph Nightly["同一提交的夜间差异补测（各轨独立产出，不重跑 CI 已通过项）"]
    T1["轨道 A · 模型与故障注入\nfast-check commands × 扩大迭代 / 轮换 seed\n三条核心故障链"]
    T2["轨道 B · 闲置 MacBook（独立系统账号）\nQA 真实打包启动冒烟 + 退出/持久会话接管\n+ Mac→Linux 真实 SSH/PTY 断线恢复 + Gateway 跨机冒烟"]
    T3["轨道 C · 低频/独立采样（每周或发版前）\n内存与启动耗时趋势 + 1~2 条 Codex Computer Use 原生路径"]
  end

  subgraph Loop["极简沉淀闭环（人主导 · 零噪音）"]
    Idx["扁平结果索引 (run-index.jsonl)\n仅在新增失败 / 恢复 / 环境异常时通知"]
    Human["人确认违反的业务规则\n（红线竞态首败即保高优）"]
    Sink["下沉到最低成本确定性层\n坏版本红 · 修复版绿 · 验证进入 PR 门禁"]
  end

  PR --> Nightly
  T1 --> Idx
  T2 --> Idx
  T3 --> Idx
  Idx --> Human
  Human --> Sink
  Sink --> PR
```

### 4 条运行铁律
1. **分轨独立、互不阻塞**：轨道 A / B / C 各自独立执行与汇报，任何一轨环境不可用标 `incomplete`，绝不影响其他轨结果，也绝不把环境故障算成产品 Bug。
2. **红线问题首败保高优**：将 `严重性（severity）`、`复现频率（hitRate）`、`归因置信度（attribution）` 拆分记录。对于「重复审批、旧审批错发新终端、静默重发副作用、数据丢失」类红线不变量，哪怕只复现 **1 次** 也必须保留高优（例如真实竞态单次触发率 20% 时，连续 3 次重跑全命中的概率仅 0.8%，禁止用 3 次重跑把真 Bug 洗白成 Flaky）。
3. **默认静默、变化才提醒**：全绿不发打扰通知；仅在「🆕 新增失败」「✅ 可比环境下真实恢复」「⚠️ 漏跑/跳过/环境未完成」时触发简报通知。
4. **LLM 用在编写时**：需要补测新改动时，让 Agent 读 Git Diff 生成新的 `fast-check` command、不变量断言或 Playwright 用例 PR，经人审合入确定性套件；运行时保持确定性为主。

---

## 4. 核心测试主战场：围绕 ELO 三条真实故障链

ELO 跨渲染器、主进程、SQLite、远端 Daemon 和真实 PTY，**UI 与数据库往往同源，二者一致依然可能一起错**。因此核心增量投入放在「可控故障时序 + 独立外部副作用断言」：

### 4.1 三条高优先级故障链

| 优先级 | 故障链 | 故障事件序列 | 必须独立验证的不变量（不依赖同源 UI/DB） |
|---|---|---|---|
| **P0 · 首期试点** | **审批与终端身份** | Agent 请求审批 → 网络/Daemon 断线 → 原终端被替换或重建 → 断线前旧审批迟到 → 新会话恢复 | 用可控测试 Agent 记录**实际收到的按键/输入**：新 PTY 收到的旧审批输入必须为 **0**；过期审批返回明确 `stale`/拒绝结果；当前审批仅绑定当前请求代次 |
| **P1** | **远端执行与回执恢复** | 远端命令已执行 → 回执丢失 → 客户端重启或自动重试 → 旧连接滞留数据迟到 | 用带唯一标记的临时文件/远端日志核对**实际副作用执行次数**；无法确认结果时系统必须表达「结果未知」而非静默重发；旧连接输出绝不覆盖新会话 |
| **P1** | **调度与持久化中断** | 定时任务到点 → 写入执行记录 → 分别在「拉起进程前 / 拉起后回执前」强制中断 → 重启、取消、迟到回执 | 核对同一调度实例的实际启动次数、取消后远端/本地真实进程是否已终止、终态是否被迟到事件改写（分别查漏执行、重复执行、终态倒退） |

### 4.2 技术实现路线（放大仓库已有种子）

不引入重型新框架，直接基于仓库已有依赖和集成种子扩展：
- **Node/TS 侧**：使用已安装的 `fast-check`（Model-based `fc.commands`），沿现有 [state-machine-execution.nightly.test.ts](../../tests/nightly/L1-specs/state-machine-execution.nightly.test.ts)、[BotSupervisor.test.ts](../../src/main/executions/BotSupervisor.test.ts)、[ExecutionStore.ts](../../src/main/executions/ExecutionStore.ts)、[DaemonBackend.ts](../../src/main/sessions/DaemonBackend.ts) 与 [DaemonBackend.integration.test.ts](../../src/main/sessions/DaemonBackend.integration.test.ts) 构建可控时钟、乱序交付与故障注入序列。失败时自动保存 **seed + 收缩后的最小命令序列**，直接成为永久确定性回归用例。
- **Rust / 模拟层侧**：沿现有 [crates/elo-terminal-delivery/tests/delivery.rs](../../crates/elo-terminal-delivery/tests/delivery.rs)、[crates/moshi-daemon/tests/differential_harness.rs](../../crates/moshi-daemon/tests/differential_harness.rs)、[headless-emulator-fidelity.fuzz.test.ts](../../src/daemon/emulation/testing/headless-emulator-fidelity.fuzz.test.ts) 和 [serialize-grid.differential.fuzz.test.ts](../../src/daemon/emulation/testing/serialize-grid.differential.fuzz.test.ts) 扩展杀 daemon、乱序帧与慢订阅者故障注入。
- **确定性 GUI 侧**：继续沿用 [board-and-window.gui.test.ts](../../tests/nightly/L3-gui/board-and-window.gui.test.ts) 与 [bot-schedule.gui.test.ts](../../tests/nightly/L3-gui/bot-schedule.gui.test.ts)，接入 Linux xvfb PR CI，并补齐 `data-testid`。

---

## 5. 闲置 MacBook 底座与专项轨分工

### 5.1 闲置 MacBook 一次性准备手册（SSH 免密已就绪）

1. **建立独立测试系统账号（第一道强隔离）**
   - 在空闲 MacBook 上新建专用 macOS 标准账号（如 `elo-qa`），配置主力机免密登录 `ssh e2e-mac`（指向 `elo-qa@<局域网IP>`），使用独立测试凭据与测试仓库，彻底隔绝个人正式 `$HOME/.moshi` 与个人 Keychain。
2. **硬件防黑屏与图形会话（Aqua）**
   - 接电源 + HDMI/USB-C **Dummy Plug**（固定 `1920×1080` 或 `1440×900`），关闭屏保、关闭显示器休眠与自动锁屏。
   - 在 `elo-qa` 图形桌面登录态下，用桌面终端首次启动 `tmux new -s e2e` 并常驻 `caffeinate -d -i -m`；如需跑 Computer Use，给该终端与 Codex 授予「辅助功能」和「屏幕录制」权限并重启终端生效。
   - 如每晚重打包 `ELO QA.app` 需要稳定系统权限，在 `elo-qa` 账号下配置固定本地自签名证书签名 QA 包（避免 ad-hoc 签名每次变更 CDHash）。
3. **运行前 15 秒 Preflight 健康探针**
   - 检查活跃显示器 ≥ 1、未锁屏、截屏非纯黑（仅在启用 GUI/CU 轨时）、剩余磁盘 ≥ 15 GB、清理过期 QA 孤儿进程；未通过则该轨直接标记 `incomplete(env:<reason>)`。

### 5.2 原 5 条黄金路径与专项轨的务实重组

不再把 5 条路径全部丢给每晚 Computer Use，而是按「最低成本可确定性验证」拆解归位：

| 原路径 / 专项 | v2 归属与改法 |
|---|---|
| **G1 冷启动 & 打包冒烟** | **保留为每日 Mac 必跑（确定性探针）**：启动真实打包 `ELO QA.app`（核对 `node-pty`、asar、首窗就绪、独立身份、零主进程异常）；另留一条干净环境验实际发布包的发版前检查 |
| **G2 Worktree 生命周期** | **并入 L3 Playwright GUI**：补中文、空格、取消文件选择测试，以真实 `git worktree list` 与用户可见结果为准 |
| **G3 终端分屏 + Bot 审批** | **拆为三条独立场景**（分屏输入路由、远端重连、审批与取消），核心竞态归入**故障链 1**，由固定测试 Agent 驱动 |
| **G4 定时任务** | **核心下沉至故障链 3**（可控时钟 + 中断重启验证到点执行，不再靠手动立即触发绕过调度核心），GUI 只留一条创建与回执展示 |
| **G5 退出与重启恢复** | **保留在 Mac 真实退出轨，但重写断言**：区分正常 Quit 与异常终止，明确按设计应继续存活的持久会话（见 [daemon-upgrade-compat.nightly.test.ts](../../tests/nightly/upgrade/daemon-upgrade-compat.nightly.test.ts)），验证重启后重新接管及该回收的资源已清理，不再错判「所有进程必须清零」 |
| **跨机 SSH 冒烟** | 保留 [run-cross-machine-smoke.mjs](../../scripts/e2e/run-cross-machine-smoke.mjs) 并在报告中明确命名为 **「Gateway 与 Checkpoint 跨机冒烟」**；另补一条 **Mac → Linux（容器或独立测试主机）真实 SSH/PTY 断线恢复** |
| **性能与包体基线** | 包体度量（[measure-bundle.mjs](../../scripts/autotest/measure-bundle.mjs)）随 PR/构建运行；内存与冷启动趋势（[scripts/bench/README.md](../../scripts/bench/README.md)）在闲置 Mac 独立低干扰窗口按周或发版前采样；Dummy Plug 60Hz 下明确跳过 120Hz 掉帧轨 |
| **Codex Computer Use** | **降级为低频独立采样**：每周或发版前在 `elo-qa` 桌面跑 **1～2 条真实原生路径**（原生文件框、系统权限/焦点、真实打包首次体验），仅输出 `完成 / 发现疑点 / 未完成` 报告，不强行自动转 UI 脚本 |

---

## 6. 极简结果索引与开源边界策略

### 6.1 扁平结果索引（替代重型 Evidence v2）
各执行器保留原生明细（Vitest JSON、Playwright trace、fast-check seed、截图/日志），汇总层只写追加式扁平索引 `reports/nightly/run-index.jsonl`，每条记录仅包含必要字段：

```json
{
  "runId": "2026-12-25-030000",
  "commit": "40-char-sha",
  "artifactId": "elo-qa-arm64-9df31b1",
  "env": "mac-arm64-elo-qa",
  "track": "model-fault",
  "caseId": "approval-stale-after-reconnect",
  "status": "failed",
  "expectedCount": 1,
  "executedCount": 1,
  "severity": "P0",
  "hitRate": "1/1",
  "redline": true,
  "failedAssertion": "new PTY received stale approval input",
  "reproCommand": "FC_SEED=18492011 npx vitest run src/main/executions/approval-reconnect.model.test.ts",
  "artifacts": ["logs/approval-stale.log"]
}
```

- **恢复判定规则**：只有同一 `caseId` 在可比 `env` 下实际执行并通过（`executedCount > 0 && status === "passed"`），才标记为「已恢复」；缺跑、跳过、超时单独列示。

### 6.2 开源抽离策略（暂缓抽象，等真需求）
- **现阶段不建 `packages/e2e-flywheel/`**，也不强加「禁止导入 `src/`」的限制，确保测试可直接复用 ELO 内部的执行状态、终端身份和故障注入钩子。
- 仓库现有的 [run-local-nightly.mjs](../../scripts/autotest/run-local-nightly.mjs)（APFS 克隆隔离与进程组回收）、[guard-diff.mjs](../../scripts/autotest/guard-diff.mjs) 以及闲置 Mac Runbook 保留现状、按需使用。
- **唯一开源触发条件**：当出现**第 2 个真实被测项目**需要复用「隔离执行 + 扁平结果索引 + 跨次差异简报」时，再将已证明共用的最小内核抽离开源。

---

## 7. 分阶段落地计划与止损标准

### Step 1：第 1 周 — 止血断链 + 故障链 1 试点（最小高 ROI 闭环）
- [ ] **修补空转断链**：
  - 将 `tests/nightly/L3-gui` 接入 Linux xvfb CI，并为关键控件补 `data-testid`；
  - 修复 `run-local-nightly.mjs --suite full` 遗漏 `tests/nightly/regressions/` 的问题；
  - 所有必跑套件强制校验「预期执行数 > 0」，杜绝静默跳过（如 `MOSHI_OSS_E2E`）。
- [ ] **落地故障链 1（审批与终端身份）**：
  - 用 `fast-check` + 可控测试 Agent 实现「断线 → 替换终端 → 旧审批迟到 → 校验新 PTY 实际收到 0 条旧输入」的 Model-based 故障测试；
  - 用仓库历史同类问题或明确标注的受控故障注入验证「坏版本必红、修复版必绿、PR 内几分钟可重放」。
- [ ] **点亮闲置 MacBook 独立账号底座**：
  - 在空闲 MacBook 建 `elo-qa` 独立系统账号 + Dummy Plug + 15 秒 Preflight 探针，跑通一次真实打包 `ELO QA.app` 冷启动与退出/持久会话接管冒烟。

### Step 2：第 2～3 周 — 补齐剩余两条故障链 + 差异轨编排 + 解锁确定性 Autofix Draft PR 闭环
- [ ] 落地**故障链 2（远端执行与回执恢复）**与**故障链 3（调度与持久化中断）**，每日夜间扩大 seed/迭代轮转跑，固定反例纳入 PR 门禁。
- [ ] 补齐 **Mac → Linux（容器或远端测试主机）真实 SSH/PTY 断线恢复**，并将现有跨机脚本纳入「Gateway 与 Checkpoint 跨机冒烟」轨。
- [ ] 上线极薄结果索引 `run-index.jsonl` 与「全绿静默、变化才通知」增量简报（关联同一 Commit 的 CI 结果，Mac 只补差异）。
- [ ] 接线仓库现成的 [autofix-pipeline.mjs](../../scripts/autotest/autofix-pipeline.mjs) + [open-pr.mjs](../../scripts/autotest/open-pr.mjs)（**仅接受确定性可重放失败源**，强制 `guard-diff` 禁改断言 + 红转绿验证 + 异构双模型交叉审 + 指纹去重 + 每晚最多开 1～2 个 **Draft PR**，绝不自动合并）。
- [ ] 跑通每周/发版前 **1～2 条 Codex Computer Use 原生路径采样** + 独立窗口内存/包体趋势采集。

### Step 3：第 4 周 — 效果复盘与硬止损门禁
用真实数据而非「跑了多少轮」评估整套体系价值：
- **核心度量**：4 周内抓到的 PR CI 漏网真 Bug 数、从报错到可重放定位的平均耗时、每周人工处理环境/Flaky 噪音的时间。
- **硬止损规则**：
  - 若某条夜间或采样轨道连续 4 周抓到的真 Bug 数 `< 1` 且持续制造维护噪音，直接降频为发版前手跑或关闭；
  - 若试点 4 周内 Model-based + 故障注入未能抓住 `≥ 3` 个真实或受控注入的跨层问题，先停下扩建基础设施，回头补齐模块边界的可测性与故障注入接口。

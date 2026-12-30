# iOS Work & Chat 问题排查与修复追踪

> 创建时间：2026-12-30  
> 最后更新：2026-12-30（全部问题修复落地并通过 iOS 模拟器测试验证）  
> 协作分工：6 路并行 **Codex (Max)** 深度排查根因并制定方案 → 非 UI 逻辑/状态/缓存/引擎/单测交由 **Codex (Max)** 落地，UI 视图/布局/手势/样式由 **Antigravity** 与 **Claude Opus 5.6 (Max)** 落地 → Xcode 模拟器单测与真机验证并回写结果。

## 总览表

| 编号 | 问题描述 | 核心根因摘要 | 当前状态 |
|---|---|---|---|
| #1 | Work 列表会话较多时页面不停闪烁，仿佛整页反复刷新 | `WorkInboxState` 用 `visible?.key == key` 判断 `synced`，后台任意刷新都会瞬间回退 `.syncingCache` 导致顶部反复插删「正在同步」行；叠加 6s 轮询直读快照与 `lastSyncedAt`、等价投影重复发布、`SessionTitleStore` 逐条递增 revision | ✅ 已修复并验证 |
| #2 | Work 列表对会话往右滑归档时误触调出侧边栏 | `DrawerPan` 在 `0 ≤ x < 32pt` 拦截右滑，正好覆盖列表行 `leading: 22pt` 与状态圆点区域，且 `shouldReceive` 未放行 `UICollectionViewCell`/`UITableViewCell` | ✅ 已修复并验证 |
| #3 | 新建 Work / Worktree 指定 `ELO` 目录时报错提示已创建 | `NewWorkEngine.submit` 将 `dir.name`（`"ELO"`）作为显式 `name` 传入，触发后端同名会话冲突；非 worktree 模式误传 `worktreeBranch`、新建结果未写入 `manualSessionWorktrees` 关联、切换目录丢失「新建 Worktree」模式 | ✅ 已修复并验证 |
| #4 | Work 列表会话从左往右滑缺少红色「归档」按钮 | `MinimalWorkHomeView` 仅注册了 `.swipeActions(edge: .trailing)`（左滑），从未注册 `.swipeActions(edge: .leading)`（右滑）；同时受 #2 侧边栏手势抢占 | ✅ 已修复并验证 |
| #5 | 会话顶部导航栏标题超长溢出并覆盖左右按钮 | `SessionTitleView` 在 `ToolbarItem(placement: .principal)` 的 `Menu` 标签内未约束有限 `maxWidth`，SwiftUI 按 idealWidth 展开导致左右溢出；另有 4 处 `.principal` 同类隐患 | ✅ 已修复并验证 |
| #6 | 聊天底部「按住 说话」按钮在浅色/暗黑模式均无边框看不清 | `HoldToTalkButton` 缺少胶囊边框与阴影，且多处调用方在浅色模式传入 `palette.card`（等价于 `palette.background` 导致 1:1 融底），暗黑模式对比度亦偏弱且无描边 | ✅ 已修复并验证 |
| #7 | 底部输入框单行拥挤 | 单行 46pt 胶囊导致文字输入区过窄，需改为标准两行式布局（上行全宽输入、下行操作栏且模型胶囊靠右紧贴语音键） | ✅ 已修复并验证 |
| #8 | 「新建 Work」模型列表写死过时项且无法选具体模型 | 写死 5 个静态 `MinimalAgentOption.defaults`，未接入 Mac 实时 CLI 模型目录与按平台两级钻取选择 | ✅ 已修复并验证 |
| #9 | 每次打开模型列表重复现拉过慢 | 缺少按配对 Mac 隔离的内存 + 磁盘 SWR 缓存与 TTL 控制 | ✅ 已修复并验证 |

---

## 问题 #1：Work 列表会话较多时页面不停闪烁

- **根因**：
  1. `MinimalWorkHomeView.swift` 中 `WorkInboxState` 要求 `visible?.key == key` 才算 `synced`，每次后台刷新都会瞬间回退 `.syncingCache`，导致 `WorkInboxNotice` 在 `List` 顶部反复插删「正在同步，显示上次的内容」行。
  2. `WorkInboxProjectionCache.prepare` 对等价投影仍无条件重发 `entry`。
  3. `WorkInboxState` 直接观察 `WorkInboxStore.inboxSnapshot` 与 `BotMonitor.lastSyncedAt`，6s 轮询无内容变更也会触发重绘。
  4. `SessionTitleStore.ingestInbox` 逐条修改字典多次递增 `revision`，且 `NavigationOpt_HomeTabs` 重复触发一次 `ingestInbox`。
  5. `WorkHomeRowLabel` 比较整个 `WorkInboxRowItem` 导致 `.equatable()` 失效，`buildInbox` 排序缺少最终 `id` 决胜键。
- **修复**：
  - `ios/Moshi/Features/WorkHomeEngine.swift`：`WorkInboxStore` 新增稳定布尔状态 `hasLiveSnapshot` 与 `isLiveSnapshotReady(for:)` / `activeErrorMessage(for:)`；`buildInbox` 排序补齐 `left.id < right.id`。
  - `ios/Moshi/Features/BotMonitor.swift`：新增稳定布尔状态 `hasSynced`。
  - `ios/Moshi/Features/SidebarGroupingEngine.swift`：`SessionTitleStore.ingestInbox` 批量合并后一次性赋值。
  - `ios/Moshi/Features/MinimalWorkHomeView.swift`：拆分 `@ObservationIgnored preparedKey` 与可观察 `entry`，后台增量重建保持就绪态；`WorkHomeRowLabel` 按渲染字段判等并拆出 `WorkHomeRelativeTimeLabel`，密集行传 `canPulse: false`。
  - `ios/Moshi/Features/NavigationOpt_HomeTabs.swift`：移除冗余 `onChange(of: WorkInboxStore.shared.revision)` 重复 `ingestInbox`。

---

## 问题 #2：Work 会话往右滑归档时误调出侧边栏

- **根因**：`DrawerPan` 的 `0 ≤ x < 32pt` 右滑热区覆盖了列表行 `leading: 22pt` 与状态圆点，且 `shouldReceive` 未放行 `UICollectionViewCell`/`UITableViewCell`。
- **修复**：
  - `ios/Moshi/Features/MinimalSidebarDrawerView.swift`：`DrawerInteraction` 新增 `openingEdgeWidth = 32` 与 `startsInProtectedRow`；`DrawerPan.Delegate.shouldReceive` 在抽屉关闭且处于 Work 主页列表行保护态时，命中单元格或 `indexPathForItem(at:)`/`indexPathForRow(at:)` 即返回 `false` 让渡给行滑操作。
  - `ios/Moshi/Features/NavigationOpt_HomeTabs.swift`：传入 `protectsListRowSwipes: isWorkHomeRootScreen`。

---

## 问题 #3：新建 Work / Worktree 指定 `ELO` 目录提示已创建

- **根因**：`NewWorkEngine.submit` 将 `dir.name` 作为显式会话 `name` 提交触发同名冲突；非 worktree 模式误传 `worktreeBranch`；切换目录会覆盖「新建 Worktree」选择；新建成功后未持久化 `manualSessionWorktrees` 归属。
- **修复**：
  - `ios/Moshi/Features/NewWorkEngine.swift`：`submit` 传 `name: ""` 与 `worktreeBranch: ""` 交由后端自动生成唯一会话名；新增 `sanitizedWorktreeTask(from:)`；创建后立即持久化 `manualSessionWorktrees` 锁定项目归属；部分启动失败记录 `createdSession`；Git 目录重选保留「新建 Worktree」模式。
  - `ios/Packages/MoshiCore/Sources/MoshiCore/RemoteActions.swift`：仅在 `createWorktree == true` 时附带 worktree 专属字段。
  - `ios/Moshi/Features/MinimalNewWorkView.swift`：部分失败时提供「打开已创建的会话」入口。

---

## 问题 #4：Work 会话从左往右滑缺少红色「归档」按钮

- **根因**：`MinimalWorkHomeView` 仅注册了 `.swipeActions(edge: .trailing)`，未注册 `.leading`。
- **修复**：
  - `ios/Moshi/Features/MinimalWorkHomeView.swift`：收件箱行同时注册 `.leading` 与 `.trailing` 红色「归档」按钮（`allowsFullSwipe: false`），并在 `WorkArchivedListView` 镜像双方向「移回收件箱」。
  - `ios/Moshi/Features/WorkHomeEngine.swift`：`WorkInboxStore.archive` / `unarchive` 增加前置资格守卫。

---

## 问题 #5：会话顶部标题超出边界未省略

- **根因**：`SessionTitleView` 放在 `ToolbarItem(placement: .principal)` 的 `Menu` 标签内未限制有限 `maxWidth` 与尾部省略，SwiftUI 按 idealWidth 横向展开覆盖左右按钮；另有 4 处 `.principal` 存在同类隐患。
- **修复**：
  - `ios/Moshi/Features/LiveTerminalView.swift` & `ios/Moshi/Features/TerminalScreen.swift`：`SessionTitleView` 新增对称计算的 `maxTitleWidth(containerWidth:trailingButtonCount:leadingButtonCount:)`（下限 `0`、上限 `440`），内外层显式施加 `.frame(minWidth: 0, maxWidth:)`、`.truncationMode(.tail)`、`.clipped()` 及图标 `.layoutPriority(1)`。
  - 同步加固其余 4 处 `.principal` 标题：`MinimalChatHomeView.swift`、`DailyChatViews.swift`、`RemoteBotViews.swift`、`BotViews.swift`、`FeatureAOpt_GitDiff.swift`。

---

## 问题 #6：聊天底部「按住 说话」浅色/暗黑均无边框看不清

- **根因**：`HoldToTalkButton` 缺少胶囊描边，且多处调用方浅色模式传入 `palette.card`（与纯白背景 1:1 融底），暗黑模式对比度亦偏弱。
- **修复**：
  - `ios/Moshi/Features/VoiceTalkViews.swift`：统一升级 `HoldToTalkButton` 与 `VoiceDraftPreview`，增加浅色/暗黑/高对比度胶囊描边（`borderColor(for:terminal:)` / `borderWidth(for:)`）、轻阴影与 `fill2` 按压态，并支持独立暗色终端。
  - 修正全仓库调用点背景色：`DailyChatViews.swift`、`DailyChatComposer.swift`、`SessionChatView.swift`、`MinimalNewWorkView.swift`、`TerminalInputBar.swift`。

---

## 追加优化（#7、#8、#9）：两行式输入框、实时两级模型选择器与 10 分钟 SWR 缓存

- **输入框与两级模型弹窗（`ios/Moshi/Features/MinimalCapsuleComposer.swift`）**：
  - 改为标准两行式布局：上行全宽 1–6 行文字输入，下行左 `+`、右侧紧贴 34pt 语音/发送圆钮的紧凑自适应模型胶囊（间距 4pt、上限 180pt，修复暗黑模式阴影渗漏）。
  - 模型弹窗收窄至 252pt 靠右锚定：顶部保留滑动拇指的思考深度分段条，下方一级列出可用平台图标 → 点击钻取二级具体模型（单模型平台直选），并适配小屏键盘弹起自动收缩滚动。
- **Mac 实时 CLI 模型目录与按 Mac 隔离的 SWR 缓存**：
  - `ios/Moshi/Features/MinimalComposerAdapter.swift`：新增 `workCLIOptions(from:defaults:)`（过滤 CLI 模型、多账号按优先级去重、补齐已安装 CLI、支持最新上游模型家族）与 `ModelCatalogCache`（按 `pairingCacheKey` 隔离、内存 + `UserDefaults` JSON 持久化、最多 8 台 Mac、10 分钟 TTL）。
  - `ios/Moshi/Features/NewWorkEngine.swift` & `ios/Moshi/Features/MinimalNewWorkView.swift` & `ios/Moshi/Features/MinimalChatHomeView.swift`：接入 `ModelCatalogCache`（有效期内 0ms 秒开零请求，过期先出缓存并静默后台更新，手动点刷新强制更新，并发请求去重防旧连接覆盖）。

---

## 验证结果

- **SwiftPM (`MoshiCore`)**：`swift test --package-path ios/Packages/MoshiCore --filter RemoteActionsTests` → **12/12 passed**
- **Xcode iOS 模拟器单测（iPhone 17 Pro / iOS 26.4 SDK）**：
  - `MoshiTests/DualWorldRedesignTests`：**56/56 passed**
  - `MoshiTests/W06NavigationHomeOptTests`：**23/23 passed**
  - `MoshiTests/DesignAccessibilityTests`：**8/8 passed**
  - `MoshiTests/VoiceInputTests`：**8/8 passed**
  - 合计：**95/95 passed（`TEST SUCCEEDED`）**
- **真机验证**：已编译安装 `ELO Dev`（`com.misterraindrop.moshi.ios.dev`）至 iPhone 15 Pro Max 并由用户复测确认。

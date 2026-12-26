# ELO iOS Wave 1 验证与变更索引

依据 report-ios.md 的 P0-01 至 P0-06 及本轮指定的 P1、P2 条目。源码和工程变更均位于 `ios/`，继续使用现有 Mac 命令和参数。

## 关键行为和验证依据

| 条目 | 行为 | 可复查的测试 |
| --- | --- | --- |
| P0-01 | 主线程只提交可观察状态。磁盘 actor 将快照、偏好、建任务日志分开保存。连续偏好编辑合并 350 ms，创建任务等待日志提交。旧格式按需迁移，损坏时锁定写入并先备份再修复。 | `WorkspacePersistenceTests` 验证 100 次偏好编辑合成一次保存、文件未被重写、写入阻塞、换机与损坏恢复。 |
| P0-02 | 键盘遮挡时按光标和遮挡区末尾计算，最多检查末尾 33 行，最多 8 次小范围读取。光标已在底部时不读文本。超出探测窗口的行只依据光标。复制与链接识别保留完整读取。 | `InMemoryTerminalSessionViewportTests` 验证软换行、宽字符、空行和读取次数上限。 |
| P0-03 | 弱引用回调和统一资源释放。启动或允许离线回退时暂存最多 10 秒单声道 Float32 录音。超限后继续在线识别并释放回放，后续失败提示重录，避免发送残缺转写。 | `VoiceInputTests` 模拟 100 次释放、长按、回退、启动失败及取消。 |
| P0-04 | 依据配对、主机、会话、Agent 身份保存和复核草稿、截图、队列。缺身份的旧记录须确认归属，更换 Agent 时暂停消息。发送前先保存待核实状态。 | `ConversationScopeTests`、`WaveOneSafetyTests`、`SessionSimulatorControllerTests`、`LiveTerminalModelTests`。 |
| P0-05 | 首次请求冻结载荷和版本。只有相同请求重试复用两个 ID。清理时核对目标、版本、内容、回执及其他页面产生的编辑。 | `ConversationScopeTests` 和 `WaveOneSafetyTests` 覆盖相同重试、编辑后再发、换页和导入后迟到的回执。 |
| P0-06 | 文本、URL、小型 UTF-8 文件和图片写入日常草稿。其他文件可选 Work 会话，上传到原主机后写入路径。草稿写入成功后才消费收件箱。孤立目录清理保留最近 24 小时内容，保护待导入项，拒绝符号链接。 | `ConversationScopeTests`、`WaveOneSafetyTests` 覆盖写入失败、重复导入、重开草稿及清理边界。 |
| P1-03/04/05/11 | 聊天使用分页快照和增量行变更，后台执行冷排版，用户上翻时保持位置。离屏预热至多一个 Agent，Uplink 和中继优先前台，受限模式停掉额外预热，待发消息单独处理。 | `AgentTranscriptTests`、`W02SessionChatOptTests`、`ChatTextLayoutEngineTests`、`WarmSessionPoolTests`、`W10PerformanceBenchmarksTests`。 |
| P1-17、P2-01/02/04 | iPhone 走 Chat 与 Work 的可见导航栈，Bot 位于 Work。统一应用内触感，校验明暗语义色和 44 × 44 pt 输入控件热区。 | `WaveOneSafetyTests`、`DesignAccessibilityTests`。终端 UI 自动化断言已编译，未在真实配对会话中执行。 |

## 验证环境

使用 Xcode 26.4.1、arm64 iOS 26.4 模拟器及 Debug 配置。复用本机 ELO 检出中已有的 Ghostty XCFramework，二进制位于 Git 忽略目录。模拟器构建关闭签名，分享测试使用临时容器，语音测试使用模拟识别器。未验证真机高刷、功耗、麦克风、签名后 App Group 跨进程分享或与真实 Mac 的端到端交互。

从 `ios/` 目录执行。下方使用本次模拟器标识。

```sh
swift test --package-path Packages/MoshiCore
swift test --package-path Packages/Ghostty
xcodebuild -project Moshi.xcodeproj -scheme Moshi -configuration Debug -destination 'platform=iOS Simulator,id=F5654777-AF93-4195-89DB-869A50DFD238' -derivedDataPath "$PWD/DerivedData/Wave1" -skipPackageUpdates CODE_SIGNING_ALLOWED=NO -jobs 9 build
xcodebuild -project Moshi.xcodeproj -scheme Moshi -configuration Debug -destination 'platform=iOS Simulator,id=F5654777-AF93-4195-89DB-869A50DFD238' -derivedDataPath "$PWD/DerivedData/Wave1" -skipPackageUpdates CODE_SIGNING_ALLOWED=NO -jobs 10 build-for-testing
xcodebuild -project Moshi.xcodeproj -scheme Moshi -configuration Debug -destination 'platform=iOS Simulator,id=F5654777-AF93-4195-89DB-869A50DFD238' -derivedDataPath "$PWD/DerivedData/Wave1" -skipPackageUpdates CODE_SIGNING_ALLOWED=NO -jobs 9 -parallel-testing-enabled NO -only-testing:MoshiTests test
```

## 结果

| 检查 | 结果 |
| --- | --- |
| MoshiCore | 77 个套件共 642 项，637 通过，5 跳过，零失败。跳过项依赖在线 TLS、真实中继或任务配对邀请。 |
| Ghostty | 70 个套件共 365 项，全部通过。 |
| MoshiTests | 523 项，516 通过，7 跳过，零失败。跳过 1 项真机网络探测、5 项隔离 HTTPS 下载测试和 1 项预览网关测试。 |
| Xcode | `build` 与 `build-for-testing` 通过，主应用、扩展和测试目标完成编译和链接。UI 测试目标只编译。 |
| 滚动采样 | W10 在模拟器采样 120 个显示间隔，P95 为 16.67 ms。采样数与屏幕刷新率是两个不同指标。 |

## 完整变更索引

以下按主要用途列出 113 个源码、工程和测试文件。跨条目文件只出现一次。另有本验证文档 `ios/docs/wave1-ios.md`。

### 工作区持久化、启动与连接切换（13）

- [ios/Moshi/Features/CacheRecoveryView.swift](../Moshi/Features/CacheRecoveryView.swift)
- [ios/Moshi/Features/MacConnectionView.swift](../Moshi/Features/MacConnectionView.swift)
- [ios/Moshi/Features/NodeDiscoveryCoordinator.swift](../Moshi/Features/NodeDiscoveryCoordinator.swift)
- [ios/Moshi/Features/OutsideActions.swift](../Moshi/Features/OutsideActions.swift)
- [ios/Moshi/Features/RemoteTaskEditor.swift](../Moshi/Features/RemoteTaskEditor.swift)
- [ios/Moshi/Features/SessionActivity.swift](../Moshi/Features/SessionActivity.swift)
- [ios/Moshi/Features/SettingsConnectionsView.swift](../Moshi/Features/SettingsConnectionsView.swift)
- [ios/Moshi/Features/SettingsDeviceDetailViews.swift](../Moshi/Features/SettingsDeviceDetailViews.swift)
- [ios/Moshi/MoshiApp.swift](../Moshi/MoshiApp.swift)
- [ios/Packages/MoshiCore/Sources/MoshiCore/MacClient.swift](../Packages/MoshiCore/Sources/MoshiCore/MacClient.swift)
- [ios/Packages/MoshiCore/Sources/MoshiCore/UplinkSpaceStore.swift](../Packages/MoshiCore/Sources/MoshiCore/UplinkSpaceStore.swift)
- [ios/Packages/MoshiCore/Sources/MoshiCore/WorkspacePersistence.swift](../Packages/MoshiCore/Sources/MoshiCore/WorkspacePersistence.swift)（新增）
- [ios/Packages/MoshiCore/Sources/MoshiCore/WorkspaceStore.swift](../Packages/MoshiCore/Sources/MoshiCore/WorkspaceStore.swift)

### 终端键盘和语音（3）

- [ios/Moshi/Features/GhosttyTerminalView.swift](../Moshi/Features/GhosttyTerminalView.swift)
- [ios/Moshi/Features/VoiceInput.swift](../Moshi/Features/VoiceInput.swift)
- [ios/Packages/Ghostty/Sources/GhosttyTerminal/Surface/TerminalSurface+ViewportTail.swift](../Packages/Ghostty/Sources/GhosttyTerminal/Surface/TerminalSurface+ViewportTail.swift)（新增）

### 会话隔离与消息投递（16）

- [ios/Moshi/Features/AgentSessionModel.swift](../Moshi/Features/AgentSessionModel.swift)
- [ios/Moshi/Features/AttachmentUploadQueue.swift](../Moshi/Features/AttachmentUploadQueue.swift)
- [ios/Moshi/Features/ComposerContextViews.swift](../Moshi/Features/ComposerContextViews.swift)
- [ios/Moshi/Features/DraftPersistenceHelper.swift](../Moshi/Features/DraftPersistenceHelper.swift)
- [ios/Moshi/Features/LiveTerminalView.swift](../Moshi/Features/LiveTerminalView.swift)
- [ios/Moshi/Features/OfflineOpt_AttachmentFiles.swift](../Moshi/Features/OfflineOpt_AttachmentFiles.swift)
- [ios/Moshi/Features/PromptLinkParser.swift](../Moshi/Features/PromptLinkParser.swift)
- [ios/Moshi/Features/SessionChatView.swift](../Moshi/Features/SessionChatView.swift)
- [ios/Moshi/Features/SessionInstantCache.swift](../Moshi/Features/SessionInstantCache.swift)
- [ios/Moshi/Features/SessionSimulatorOverlay.swift](../Moshi/Features/SessionSimulatorOverlay.swift)
- [ios/Moshi/Features/TerminalAttachmentView.swift](../Moshi/Features/TerminalAttachmentView.swift)
- [ios/Moshi/Features/TerminalOpt_Model.swift](../Moshi/Features/TerminalOpt_Model.swift)
- [ios/Moshi/Features/WorkspaceCreateView.swift](../Moshi/Features/WorkspaceCreateView.swift)
- [ios/Packages/MoshiCore/Sources/MoshiCore/AgentMessageQueue.swift](../Packages/MoshiCore/Sources/MoshiCore/AgentMessageQueue.swift)
- [ios/Packages/MoshiCore/Sources/MoshiCore/ConversationScope.swift](../Packages/MoshiCore/Sources/MoshiCore/ConversationScope.swift)（新增）
- [ios/Packages/MoshiCore/Sources/MoshiCore/DraftStore.swift](../Packages/MoshiCore/Sources/MoshiCore/DraftStore.swift)

### 日常聊天重试与分享导入（7）

- [ios/Moshi/Features/DailyChatViews.swift](../Moshi/Features/DailyChatViews.swift)
- [ios/Moshi/Features/HomeView.swift](../Moshi/Features/HomeView.swift)
- [ios/Moshi/Features/IncomingShareSheet.swift](../Moshi/Features/IncomingShareSheet.swift)
- [ios/Moshi/Features/MinimalChatHomeView.swift](../Moshi/Features/MinimalChatHomeView.swift)
- [ios/MoshiShareExtension/SharePayloadExtractor.swift](../MoshiShareExtension/SharePayloadExtractor.swift)
- [ios/Packages/MoshiCore/Sources/MoshiCore/DailyChatSubmission.swift](../Packages/MoshiCore/Sources/MoshiCore/DailyChatSubmission.swift)（新增）
- [ios/Shared/MoshiShareInbox.swift](../Shared/MoshiShareInbox.swift)

### 长聊天、排版与预热预算（13）

- [ios/Moshi/Features/ChatFeedCollectionView.swift](../Moshi/Features/ChatFeedCollectionView.swift)
- [ios/Moshi/Features/ChatMarkdownCache.swift](../Moshi/Features/ChatMarkdownCache.swift)
- [ios/Moshi/Features/ChatMarkdownView.swift](../Moshi/Features/ChatMarkdownView.swift)
- [ios/Moshi/Features/ChatTextLayoutEngine.swift](../Moshi/Features/ChatTextLayoutEngine.swift)
- [ios/Moshi/Features/DailyBotOpt_BotFeed.swift](../Moshi/Features/DailyBotOpt_BotFeed.swift)
- [ios/Moshi/Features/DailyChatFeedComponents.swift](../Moshi/Features/DailyChatFeedComponents.swift)
- [ios/Moshi/Features/DailyChatPresentationCache.swift](../Moshi/Features/DailyChatPresentationCache.swift)
- [ios/Moshi/Features/MobileDataSaver.swift](../Moshi/Features/MobileDataSaver.swift)
- [ios/Moshi/Features/SessionChatOpt_Feed.swift](../Moshi/Features/SessionChatOpt_Feed.swift)
- [ios/Moshi/Features/SessionChatOpt_Transcript.swift](../Moshi/Features/SessionChatOpt_Transcript.swift)
- [ios/Moshi/Features/WarmSessionPool.swift](../Moshi/Features/WarmSessionPool.swift)
- [ios/Packages/MoshiCore/Sources/MoshiCore/AgentTranscript.swift](../Packages/MoshiCore/Sources/MoshiCore/AgentTranscript.swift)
- [ios/Packages/MoshiCore/Sources/MoshiCore/ChatOutline.swift](../Packages/MoshiCore/Sources/MoshiCore/ChatOutline.swift)

### 导航、触感、配色与输入热区（14）

- [ios/Moshi/Design/DesignSystem.swift](../Moshi/Design/DesignSystem.swift)
- [ios/Moshi/Design/DualWorldTokens.swift](../Moshi/Design/DualWorldTokens.swift)
- [ios/Moshi/Features/ContinuousVoiceBar.swift](../Moshi/Features/ContinuousVoiceBar.swift)
- [ios/Moshi/Features/DailyChatComposer.swift](../Moshi/Features/DailyChatComposer.swift)
- [ios/Moshi/Features/MinimalCapsuleComposer.swift](../Moshi/Features/MinimalCapsuleComposer.swift)
- [ios/Moshi/Features/MinimalNewWorkView.swift](../Moshi/Features/MinimalNewWorkView.swift)
- [ios/Moshi/Features/MinimalSearchView.swift](../Moshi/Features/MinimalSearchView.swift)
- [ios/Moshi/Features/MinimalSidebarDrawerView.swift](../Moshi/Features/MinimalSidebarDrawerView.swift)
- [ios/Moshi/Features/MoshiHaptics.swift](../Moshi/Features/MoshiHaptics.swift)
- [ios/Moshi/Features/NativeSimulatorPlayerView.swift](../Moshi/Features/NativeSimulatorPlayerView.swift)
- [ios/Moshi/Features/NavigationOpt_HomeTabs.swift](../Moshi/Features/NavigationOpt_HomeTabs.swift)
- [ios/Moshi/Features/NavigationState.swift](../Moshi/Features/NavigationState.swift)
- [ios/Moshi/Features/TerminalInputBar.swift](../Moshi/Features/TerminalInputBar.swift)
- [ios/Moshi/Features/VoiceTalkViews.swift](../Moshi/Features/VoiceTalkViews.swift)

### 工程文件（1）

- [ios/Moshi.xcodeproj/project.pbxproj](../Moshi.xcodeproj/project.pbxproj)

### 测试与测试配套（46）

- [ios/MoshiTests/BotActivityTests.swift](../MoshiTests/BotActivityTests.swift)
- [ios/MoshiTests/ChatPerformanceCacheTests.swift](../MoshiTests/ChatPerformanceCacheTests.swift)
- [ios/MoshiTests/ChatTextLayoutEngineTests.swift](../MoshiTests/ChatTextLayoutEngineTests.swift)
- [ios/MoshiTests/DesignAccessibilityTests.swift](../MoshiTests/DesignAccessibilityTests.swift)（新增）
- [ios/MoshiTests/DualWorldRedesignTests.swift](../MoshiTests/DualWorldRedesignTests.swift)
- [ios/MoshiTests/GuestLinksAndPromptLinkTests.swift](../MoshiTests/GuestLinksAndPromptLinkTests.swift)
- [ios/MoshiTests/LiveTerminalModelTests.swift](../MoshiTests/LiveTerminalModelTests.swift)
- [ios/MoshiTests/MoshiWidgetSnapshotTests.swift](../MoshiTests/MoshiWidgetSnapshotTests.swift)
- [ios/MoshiTests/NavigationCoordinatorTests.swift](../MoshiTests/NavigationCoordinatorTests.swift)
- [ios/MoshiTests/SecretRequestClientTests.swift](../MoshiTests/SecretRequestClientTests.swift)
- [ios/MoshiTests/SessionSimulatorControllerTests.swift](../MoshiTests/SessionSimulatorControllerTests.swift)
- [ios/MoshiTests/VoiceInputTests.swift](../MoshiTests/VoiceInputTests.swift)（新增）
- [ios/MoshiTests/W02SessionChatOptTests.swift](../MoshiTests/W02SessionChatOptTests.swift)
- [ios/MoshiTests/W04OfflineOptTests.swift](../MoshiTests/W04OfflineOptTests.swift)
- [ios/MoshiTests/W05ConnectionViewsTests.swift](../MoshiTests/W05ConnectionViewsTests.swift)
- [ios/MoshiTests/W06NavigationHomeOptTests.swift](../MoshiTests/W06NavigationHomeOptTests.swift)
- [ios/MoshiTests/W08FeatureBOptTests.swift](../MoshiTests/W08FeatureBOptTests.swift)
- [ios/MoshiTests/W09AppCoverageSprint_Bridge.swift](../MoshiTests/W09AppCoverageSprint_Bridge.swift)
- [ios/MoshiTests/W09AppCoverageSprint_Parsing.swift](../MoshiTests/W09AppCoverageSprint_Parsing.swift)
- [ios/MoshiTests/W10PerformanceBenchmarksTests.swift](../MoshiTests/W10PerformanceBenchmarksTests.swift)
- [ios/MoshiTests/WarmSessionPoolTests.swift](../MoshiTests/WarmSessionPoolTests.swift)
- [ios/MoshiTests/Wave3ControllersTests.swift](../MoshiTests/Wave3ControllersTests.swift)
- [ios/MoshiTests/WaveAClientsTests.swift](../MoshiTests/WaveAClientsTests.swift)
- [ios/MoshiTests/WaveBClientsTests.swift](../MoshiTests/WaveBClientsTests.swift)
- [ios/MoshiTests/WaveCDClientsTests.swift](../MoshiTests/WaveCDClientsTests.swift)
- [ios/MoshiTests/WaveOneSafetyTests.swift](../MoshiTests/WaveOneSafetyTests.swift)（新增）
- [ios/MoshiUITests/TerminalComparisonUITests.swift](../MoshiUITests/TerminalComparisonUITests.swift)
- [ios/Packages/Ghostty/Tests/GhosttyKitTest/Session/InMemoryTerminalSessionViewportTests.swift](../Packages/Ghostty/Tests/GhosttyKitTest/Session/InMemoryTerminalSessionViewportTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/AgentMessageQueueSteerTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/AgentMessageQueueSteerTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/AgentMessageQueueTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/AgentMessageQueueTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/AgentTranscriptTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/AgentTranscriptTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/CacheRecoveryTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/CacheRecoveryTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/ConnectionDiagnosisTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/ConnectionDiagnosisTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/ConversationScopeTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/ConversationScopeTests.swift)（新增）
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/EloL10nTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/EloL10nTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/MacClientTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/MacClientTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/MacPushEventTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/MacPushEventTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/MobileSettingsBridgeTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/MobileSettingsBridgeTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/UplinkPhase2Tests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/UplinkPhase2Tests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/W04OfflineCoreTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/W04OfflineCoreTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/W05TransportRelayStoreTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/W05TransportRelayStoreTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/W07GitTrackerCoreTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/W07GitTrackerCoreTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/W09CoverageSprint_Bridge.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/W09CoverageSprint_Bridge.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/WorkspacePersistenceTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/WorkspacePersistenceTests.swift)（新增）
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/WorkspaceStoreTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/WorkspaceStoreTests.swift)
- [ios/Packages/MoshiCore/Tests/MoshiCoreTests/WorkspaceSyncTests.swift](../Packages/MoshiCore/Tests/MoshiCoreTests/WorkspaceSyncTests.swift)

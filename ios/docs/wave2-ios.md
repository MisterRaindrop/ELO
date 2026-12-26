# ELO iOS Wave 2 验收记录

本轮按 `report-ios.md` 指定的 17 项 P1、6 项 P2 实施。变更限定在 `ios/`。保留现有 Mac 命令名、消息体、分页参数及终端帧格式。文件链接相对本记录。

## 分项改动

| 编号 | 改动和验证重点 | 实现入口 |
| --- | --- | --- |
| P1-01、02 | 工作区按会话、主机、偏好等独立通知。共享后台拓扑构建，Bot 状态每版建一次索引。首页、看板与抽屉复用按连接和版本校验的结果。 | [WorkspaceStore](../Packages/MoshiCore/Sources/MoshiCore/WorkspaceStore.swift) · [WorkHomeEngine](../Moshi/Features/WorkHomeEngine.swift) · [MinimalWorkBoardView](../Moshi/Features/MinimalWorkBoardView.swift) · [HomeView](../Moshi/Features/HomeView.swift) |
| P1-05 | Session、Daily、Bot 共用后台文字排版、行高和原生正文单元格。交互卡片与图片继续使用混合行。 | [ChatTextLayoutEngine](../Moshi/Features/ChatTextLayoutEngine.swift) · [ChatFeedCollectionView](../Moshi/Features/ChatFeedCollectionView.swift) · [Daily](../Moshi/Features/DailyBotOpt_DailyFeed.swift) · [Bot](../Moshi/Features/DailyBotOpt_BotFeed.swift) |
| P1-06 | 聊天内预览 12 行 × 8 列，另计表头。每篇预热上限 104 格，每批 312 格。完整表格横纵两轴按可见范围复用，测试覆盖 500 行 × 30 列及末格。 | [ChatMarkdownView](../Moshi/Features/ChatMarkdownView.swift) · [ChatMarkdownCache](../Moshi/Features/ChatMarkdownCache.swift) |
| P1-07 | 搜索历史使用独立窗口，保留实时尾部位置。重复游标、连续两页无进展或读满 48 页时停止，切换会话后丢弃旧结果。 | [AgentSessionModel](../Moshi/Features/AgentSessionModel.swift) · [AgentTranscript](../Packages/MoshiCore/Sources/MoshiCore/AgentTranscript.swift) |
| P1-08、09 | 每终端按显示帧累计 128 KiB 或约 2 ms 的主线程工作预算，保留 UTF-8 边界。积压达 512 KiB 暂停，降至 128 KiB 恢复。区分已提交、已解析和当前画布已绘制，旧画布不能提前撤掉预览。 | [TerminalOpt_Frames](../Moshi/Features/TerminalOpt_Frames.swift) · [TerminalOpt_Model](../Moshi/Features/TerminalOpt_Model.swift) · [GhosttyTerminalView](../Moshi/Features/GhosttyTerminalView.swift) |
| P1-10 | 普通按键输入独立发送，连续尺寸更新合并 40 ms，最长等 120 ms 后发起。需坐标映射的鼠标事件保留尺寸顺序。 | [TerminalOpt_Model](../Moshi/Features/TerminalOpt_Model.swift) · [LiveTerminalModelTests](../MoshiTests/LiveTerminalModelTests.swift) |
| P1-12 | 主机发现、推送注册、工作区首轮恢复独立调度。Uplink 先唤醒，直连探测可和快照并发。注册按账号、令牌、主题和环境合并。 | [MoshiApp](../Moshi/MoshiApp.swift) · [NodeDiscoveryCoordinator](../Moshi/Features/NodeDiscoveryCoordinator.swift) · [UplinkSpaceStore](../Packages/MoshiCore/Sources/MoshiCore/UplinkSpaceStore.swift) |
| P1-13 | 刷新和翻页保留尾随请求。发送时可见冻结预览，核对回执后清除。明确失败与结果未知分别提示，保留编辑和幂等重试。 | [DailyChatViews](../Moshi/Features/DailyChatViews.swift) · [MinimalChatHomeView](../Moshi/Features/MinimalChatHomeView.swift) |
| P1-14、15 | 断档后从新窗口最早的真实 ID 向前补页，短页覆盖旧状态。事件在线时 Bot 消息以事件驱动并每 30 秒兜底。后台仅在推送流离线、有运行中工作且需要通知或实时活动时轮询。 | [BotMessageTimeline](../Moshi/Features/DailyBotOpt_BotFeed.swift) · [RemoteBotViews](../Moshi/Features/RemoteBotViews.swift) · [BotMonitor](../Moshi/Features/BotMonitor.swift) |
| P1-16 | 会话即时缓存、截图队列和重试走异步文件读写，减少主线程文件访问。 | [SessionInstantCache](../Moshi/Features/SessionInstantCache.swift) · [AttachmentUploadQueue](../Moshi/Features/AttachmentUploadQueue.swift) · [OfflineOpt_AttachmentFiles](../Moshi/Features/OfflineOpt_AttachmentFiles.swift) |
| P1-18、P2-05 | 抽屉分组提前在后台准备，懒加载行。根页面边缘右拖、抽屉左拖共用进度和速度判断，兼容减少动态效果。 | [NavigationOpt_HomeTabs](../Moshi/Features/NavigationOpt_HomeTabs.swift) · [MinimalSidebarDrawerView](../Moshi/Features/MinimalSidebarDrawerView.swift) |
| P1-19 | 音频转换和电平计算移出主线程。24 个缓冲区的有界通道顺序写入，界面电平最高 20 Hz。在线收尾 4 秒超时覆盖剩余写入及最后回执。 | [VoiceInput](../Moshi/Features/VoiceInput.swift) |
| P1-20 | 按版本合并 200 ms 内的变更。Spotlight 按主机和路径前缀差量索引，Widget 先选六条再创建展示数据，Live Activity 缓存通知配置 60 秒。 | [WorkspaceProjectionPublisher](../Moshi/Features/WidgetSnapshotSync.swift) · [MoshiSpotlightIndexer](../Moshi/Features/MoshiSpotlightIndexer.swift) · [SessionActivity](../Moshi/Features/SessionActivity.swift) |
| P1-21 | Markdown 和排版缓存分别按估算 41 MiB、7 MiB 分项限制。会话草稿按最近使用淘汰，目标 12 条或 2 MiB 文本。活跃、发送中、保存失败或有未持久化附件的记录受保护，可临时超过目标。 | [ChatMarkdownCache](../Moshi/Features/ChatMarkdownCache.swift) · [LiveTerminalView](../Moshi/Features/LiveTerminalView.swift) · [WarmSessionPool](../Moshi/Features/WarmSessionPool.swift) |
| P2-03、06 | 聊天、列表、导航与输入栏跟随系统字号，大字号调整排列。Work 区分首次连接、缓存同步、断开、异常、离线与真正空闲，提供重试或连接设置。 | [DualWorldTokens](../Moshi/Design/DualWorldTokens.swift) · [MinimalWorkHomeView](../Moshi/Features/MinimalWorkHomeView.swift) · [DesignAccessibilityTests](../MoshiTests/DesignAccessibilityTests.swift) |
| P2-07、08 | 隐藏无能力或无回调入口，选择附件种类后直达对应选择器。语音快捷方式直接显示录音控件，文字链接只写入草稿。 | [MinimalCapsuleComposer](../Moshi/Features/MinimalCapsuleComposer.swift) · [TerminalAttachmentView](../Moshi/Features/TerminalAttachmentView.swift) · [NavigationState](../Moshi/Features/NavigationState.swift) |
| P2-09 | 混合图片行显式传递工作区与主题环境，使用真实 UIWindow 托管验证。 | [DailyBotOpt_BotFeed](../Moshi/Features/DailyBotOpt_BotFeed.swift) · [W03DailyBotOptTests](../MoshiTests/W03DailyBotOptTests.swift) |

## 验证

环境为 Xcode 26.4.1、arm64、iPhone 17 Pro 模拟器、iOS 26.4.1、Debug。以下命令从 `ios/` 执行。构建复用已有 Swift 包依赖与 Ghostty XCFramework，模拟器关闭代码签名。

```sh
swift test --package-path Packages/MoshiCore --jobs 5
swift test --package-path Packages/Ghostty --jobs 5
device=F5654777-AF93-4195-89DB-869A50DFD238
xcrun simctl bootstatus "$device" -b
ios_test_args=(-project Moshi.xcodeproj -scheme Moshi -configuration Debug
  -destination "platform=iOS Simulator,id=$device" -derivedDataPath /tmp/elo-ios-dd
  -skipPackageUpdates CODE_SIGNING_ALLOWED=NO -jobs 9 -parallel-testing-enabled NO)
xcodebuild "${ios_test_args[@]}" -only-testing:MoshiTests test
xcodebuild "${ios_test_args[@]}" \
  -only-testing:MoshiUITests/MoshiUITests/testWorkDrawerInteractivePanAndWorldSwitch \
  -only-testing:MoshiUITests/MoshiUITests/testVoiceShortcutOpensRecorderAndPromptStaysInDraft test
```

| 测试范围 | 总数 | 通过 | 跳过 | 失败 |
| --- | ---: | ---: | ---: | ---: |
| MoshiCore，77 套件 | 647 | 642 | 5 | 0 |
| Ghostty，70 套件 | 366 | 366 | 0 | 0 |
| MoshiTests | 565 | 558 | 7 | 0 |
| 指定三组小计 | 1,578 | 1,566 | 12 | 0 |
| 额外的 MoshiUITests 定向用例 | 2 | 2 | 0 | 0 |

- 与 [Wave 1](wave1-ios.md) 同口径，指定三组通过数从 1,518 增至 1,566。MoshiCore 跳过的五项依赖 TLS、真实中继、文件与任务配对环境。MoshiTests 跳过一项真机网络探测、五项隔离 HTTPS 下载和一项预览网关测试。
- [UI 测试](../MoshiUITests/MoshiUITests.swift) 使用本地预览和隔离草稿。覆盖屏幕中央横滑不打开抽屉、边缘拖开、两种工作区切换、反向拖关、菜单重开、遮罩关闭、点击会话进入预览终端，以及语音链接打开录音控件、取消与文字链接回填。
- 最终 W01 的 1,000 个小包合并为 5 次提交，阻塞尺寸请求时的普通键入和连续改尺寸测试通过。W10 滚动记录 120 个显示间隔，平均 59.36 Hz，P95 为 16.67 ms。模拟器采样不能证明真机 120 Hz 表现。
- 2 ms 为协作式让出阈值，单次底层调用可能超时。呈现屏障以匹配画布的 Ghostty 绘制返回为准，未测量 GPU 完成时间。缓存按估算成本计费，未测真机内存或能耗。真实 Mac 联调、语音服务、真机麦克风、APNs 和签名后跨进程发布不在本轮实测范围内。
- 首次 UI 调试曾因手势落在会话行、关闭的抽屉仍保留在视图树而触发断言。改为独立验证手势、可交互状态和实际点击后通过。最终回归启动时模拟器服务曾返回 Mach -308，待模拟器启动完成后用相同参数重跑，测试结果包核实为 Passed。

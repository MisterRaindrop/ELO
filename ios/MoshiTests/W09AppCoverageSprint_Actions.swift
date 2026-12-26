import ActivityKit
import AppIntents
import CoreSpotlight
import Synchronization
import UIKit
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class W09ActionTests: XCTestCase {
    func testQuickActionsAndDelegateRouteOnlyRecognizedTypes() throws {
        let router = MoshiDeepLinkRouter.shared
        XCTAssertTrue(router.pending.isEmpty)
        let delegate = MoshiNotificationDelegate()
        let expected: [(MoshiQuickActionKind, MoshiDeepLink, String)] = [
            (.pendingBoard, .pendingBoard, "查看待确认"),
            (.newSession, .newTask(hostID: nil, worktreePath: nil, prompt: nil), "新建会话"),
            (.dailyChat, .dailyChat(id: nil, prompt: nil), "打开日常对话"),
            (.voicePrompt, .voicePrompt, "语音提问"),
        ]
        XCTAssertEqual(MoshiQuickActionKind.allCases, expected.map(\.0))
        for (kind, link, title) in expected {
            let item = kind.shortcutItem
            XCTAssertEqual(MoshiQuickActionKind(shortcutItem: item), kind)
            XCTAssertEqual(item.localizedTitle, title)
            XCTAssertFalse(try XCTUnwrap(item.localizedSubtitle).isEmpty)
            XCTAssertNotNil(item.icon)
            var completions: [Bool] = []
            delegate.application(.shared, performActionFor: item) { completions.append($0) }
            XCTAssertEqual(completions, [true])
            XCTAssertEqual(router.dequeue(), link)
        }
        for unknown in ["other.pendingBoard", "com.misterraindrop.moshi.quick-action.future"] {
            let item = UIApplicationShortcutItem(type: unknown, localizedTitle: "Unknown")
            var result: Bool?
            delegate.application(.shared, performActionFor: item) { result = $0 }
            XCTAssertEqual(result, false)
            XCTAssertNil(router.dequeue())
        }
    }

    func testShortcutsEnqueueExactlyOneReviewableDestinationEach() async throws {
        let router = MoshiDeepLinkRouter.shared
        XCTAssertTrue(router.pending.isEmpty)
        XCTAssertEqual(MoshiAppShortcuts.appShortcuts.count, 4)
        let prompt = "review\n第二行"
        _ = try await OpenPendingBoardIntent().perform()
        XCTAssertEqual(router.dequeue(), .pendingBoard)
        _ = try await OpenDailyChatIntent().perform()
        XCTAssertEqual(router.dequeue(), .dailyChat(id: nil, prompt: nil))
        _ = try await SendMoshiTaskIntent(prompt: prompt).perform()
        XCTAssertEqual(router.dequeue(), .newTask(hostID: nil, worktreePath: nil, prompt: prompt))
        let empty = SendMoshiTaskIntent()
        empty.prompt = "draft"
        _ = try await empty.perform()
        XCTAssertEqual(router.dequeue(), .newTask(hostID: nil, worktreePath: nil, prompt: "draft"))
        let context = WorkflowTemplateContext(branch: "当前", directory: "任务工作目录", changedFiles: [],
                                              lastError: "", sessionName: "（待指定）")
        for option in MoshiWorkflowPresetOption.allCases {
            let intent = RunWorkflowPresetIntent()
            intent.preset = option
            _ = try await intent.perform()
            let template = try XCTUnwrap(WorkflowTemplateEngine.builtInPresets.first { $0.id == option.rawValue })
            let rendered = WorkflowTemplateEngine.render(template.template, context: context)
            XCTAssertEqual(router.dequeue(), .newTask(hostID: nil, worktreePath: nil, prompt: rendered))
        }
        XCTAssertNil(router.dequeue())
        if #available(iOS 26.0, *) {
            XCTAssertEqual(OpenPendingBoardIntent.supportedModes, .foreground)
            XCTAssertEqual(OpenDailyChatIntent.supportedModes, .foreground)
            XCTAssertEqual(SendMoshiTaskIntent.supportedModes, .foreground)
            XCTAssertEqual(RunWorkflowPresetIntent.supportedModes, .foreground)
        }
    }

    func testLaunchErrorsAreConsumedOncePerSessionInFIFOOrder() {
        let router = MoshiDeepLinkRouter.shared
        router.enqueueLaunchedSession(id: "s1", launchError: "offline")
        router.enqueueLaunchedSession(id: "s2", launchError: nil)
        XCTAssertEqual(router.dequeue(), .session(id: "s1"))
        XCTAssertNil(router.takeLaunchError(for: "s2"))
        XCTAssertEqual(router.takeLaunchError(for: "s1"), "offline")
        XCTAssertNil(router.takeLaunchError(for: "s1"))
        XCTAssertEqual(router.dequeue(), .session(id: "s2"))
        XCTAssertNil(router.dequeue())
    }

    func testSpotlightSkipsEmptyIDsAndRelativeScopesAndDeduplicatesKeywords() throws {
        let workspace = DerivedWorktree(id: "w", hostID: "h", projectID: "p", projectName: "Name", name: "Name",
                                        branch: "codex", path: "/repo")
        let relative = DerivedWorktree(id: "w2", hostID: "h", projectID: "p", projectName: "Wrong", name: "",
                                       branch: "", path: "repo/src")
        func session(_ id: String, _ path: String) -> TerminalSession {
            TerminalSession(id: id, hostID: "h", name: "", kind: .tmux, directory: path, agentType: "codex")
        }
        let items = MoshiSpotlightIndexer.searchableItems(
            for: [session("", "/repo"), session("id", " /repo/src "), session("relative", "repo/src")],
            workspaces: [relative, workspace]
        )
        XCTAssertEqual(items.count, 2)
        let linked = try XCTUnwrap(items.first)
        XCTAssertEqual(linked.attributeSet.displayName, "id")
        XCTAssertEqual(linked.attributeSet.keywords, ["Name", "codex"])
        XCTAssertNil(items.last?.attributeSet.contentDescription)
        let activity = NSUserActivity(activityType: CSSearchableItemActionType)
        activity.userInfo = [CSSearchableItemActivityIdentifier: linked.uniqueIdentifier]
        XCTAssertEqual(MoshiSpotlightIndexer.sessionID(from: activity), "id")
    }

    func testHapticOptOutDuringDelayedApprovalDoesNotReenableFeedback() async throws {
        let defaults = UserDefaults.standard
        let saved = defaults.object(forKey: MoshiHaptics.defaultsKey)
        defer { defaults.set(saved, forKey: MoshiHaptics.defaultsKey) }
        MoshiHaptics.isEnabled = true
        for event: MoshiHapticEvent in [.send, .selection, .errorOrAbort, .buildSucceeded, .approvalArrived] {
            MoshiHaptics.play(event)
        }
        MoshiHaptics.isEnabled = false
        MoshiHaptics.play(.approvalArrived)
        try await Task.sleep(for: .milliseconds(140))
        XCTAssertFalse(MoshiHaptics.isEnabled)
    }

    func testCardDecisionUpdatesStateAfterReplyAndSuppressesReentrantDecision() async throws {
        let bridge = W09AppBridge()
        let store = try await bridge.connectedStore()
        let request = ActivityApproval.session(hostID: "mac", sessionID: "s", permissionSeq: 12)
        let initial = MoshiActivityAttributes.ContentState(status: "waiting", state: "waiting", updatedAt: 1, approval: request)
        var statuses: [String] = []
        await OutsideActions.decide(state: initial, approve: true, store: store) { content in
            XCTAssertNil(content.state.approval)
            XCTAssertGreaterThan(content.state.updatedAt, 1)
            XCTAssertNotNil(content.staleDate)
            statuses.append(content.state.state)
            await OutsideActions.decide(state: initial, approve: false, store: store) { _ in XCTFail("Duplicate sent") }
        }
        XCTAssertEqual(statuses, ["working"])
        XCTAssertEqual(bridge.commands.map { $0["command"] }, ["mobile:session-approval-decide"])
        XCTAssertEqual(bridge.commands.first?["input"], ["hostId": "mac", "sessionId": "s", "permissionSeq": 12, "approve": true])
        var bot = initial
        bot.approval = .bot(executionID: "e", approvalID: "a")
        await OutsideActions.decide(state: bot, approve: false, store: store) { content in
            XCTAssertEqual(content.state.state, "failed")
            XCTAssertNil(content.state.approval)
        }
        XCTAssertEqual(bridge.commands.last?["input"], ["id": "e", "action": "approval", "approvalId": "a", "approve": false])
    }

    func testMalformedAndDisconnectedApprovalsRemainRetryable() async {
        let store = WorkspaceStore()
        let approvals: [ActivityApproval] = [.init(kind: "bot"), .init(kind: "session"), .init(kind: "unknown"),
                                             .session(hostID: "mac", sessionID: "s", permissionSeq: 3)]
        var retained: [ActivityApproval] = []
        for request in approvals {
            let state = MoshiActivityAttributes.ContentState(status: "old", state: "waiting", updatedAt: 1, approval: request)
            await OutsideActions.decide(state: state, approve: false, store: store) { content in
                XCTAssertNotEqual(content.state.status, "old")
                XCTAssertEqual(content.state.state, "waiting")
                if let approval = content.state.approval { retained.append(approval) }
            }
        }
        XCTAssertEqual(retained, approvals)
        await OutsideActions.decide(state: .init(status: "done", state: "idle", updatedAt: 1), approve: true, store: store) {
            _ in XCTFail("No pending approval")
        }
    }

    func testNotificationAnswerAndReplyRouteToInstalledWorkspace() async throws {
        let previous = try XCTUnwrap(OutsideActions.store)
        defer { OutsideActions.install(previous) }
        let bridge = W09AppBridge()
        let store = try await bridge.connectedStore()
        OutsideActions.install(store)
        await ActivityDecisions.decide(activityID: "missing", approve: false)
        await OutsideActions.reply(conversationID: "c", text: " \n")
        let stale = ["botConversationID": "c", "executionID": "e", "approvalID": "a", "macFingerprint": "another-mac"]
        await MoshiNotificationDelegate.respond(stale, action: "approve", text: "")
        await MoshiNotificationDelegate.respond(stale, action: "reply", text: "stale")
        XCTAssertTrue(bridge.commands.isEmpty)
        await OutsideActions.answer(executionID: "e", approvalID: "a", approve: false)
        await OutsideActions.reply(conversationID: "c", text: " Hello ")
        XCTAssertEqual(bridge.commands.map { $0["command"] }, ["mobile:bot-execution-action", "mobile:bot-send"])
        let input = try XCTUnwrap(bridge.commands.last?["input"])
        XCTAssertEqual(input["conversationId"], "c")
        XCTAssertEqual(input["text"], " Hello ")
        XCTAssertEqual(input["attachments"], [])
        XCTAssertNotNil(UUID(uuidString: input["clientMessageId"].string ?? ""))
    }
}

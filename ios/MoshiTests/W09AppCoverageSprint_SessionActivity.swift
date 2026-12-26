import ActivityKit
import SwiftUI
import UserNotifications
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class W09SessionActivityTests: XCTestCase {
    func testSessionLinksRejectDuplicateAndValuelessParametersBeforeChangingRoute() throws {
        let navigator = SessionNavigation()
        let previousHost = SessionActivity.expectedHostID
        defer { SessionActivity.expectedHostID = previousHost }
        SessionActivity.expectedHostID = "old"
        navigator.requestedUplinkNodeID = "node"
        let scheme = Bundle.main.object(forInfoDictionaryKey: "MoshiURLScheme") as? String ?? "moshi"
        for raw in ["other://session?id=a&mac=b", "\(scheme)://other?id=a&mac=b",
                    "\(scheme)://session?id=a&mac=b&mac=c", "\(scheme)://session?id&id=a&mac=b",
                    "\(scheme)://session?id=a&id=b&mac=c", "\(scheme)://session?id=a",
                    "\(scheme)://session?mac&id=a"] {
            navigator.open(try XCTUnwrap(URL(string: raw)))
            XCTAssertNil(navigator.requestedSessionID)
            XCTAssertEqual(navigator.requestedUplinkNodeID, "node")
            XCTAssertEqual(SessionActivity.expectedHostID, "old")
        }
        navigator.open(try XCTUnwrap(URL(string: "\(scheme)://session?ignore=1&mac=m&id=a%2Fb%20c")))
        XCTAssertEqual(navigator.requestedSessionID, "a/b c")
        XCTAssertEqual(navigator.requestedMacFingerprint, "m")
        XCTAssertNil(navigator.requestedUplinkNodeID)
        XCTAssertNil(SessionActivity.expectedHostID)
    }

    func testNotificationRoutingIgnoresMalformedWakeAndOnlyOpensBotOnTap() async {
        let delegate = MoshiNotificationDelegate()
        let ledger = NotificationDismissalLedger.shared
        let oldActive = ledger.activeSessionID
        let oldConversation = BotMonitor.shared.requestedConversationID
        defer {
            ledger.activeSessionID = oldActive
            BotMonitor.shared.requestedConversationID = oldConversation
        }
        ledger.activeSessionID = "active"
        XCTAssertTrue(MoshiNotificationDelegate.presentationOptions(sessionID: "active").isEmpty)
        for id in [nil, "other"] {
            XCTAssertEqual(MoshiNotificationDelegate.presentationOptions(sessionID: id), [.banner, .sound, .list])
        }
        func handle(_ fields: [String: String], action: String = "tap") async {
            await withCheckedContinuation { continuation in
                delegate.handle(fields, action: action, text: "") { continuation.resume() }
            }
        }
        BotMonitor.shared.requestedConversationID = nil
        let bot = ["botConversationID": "chat"]
        await handle(["elo_uplink": "invalid", "botConversationID": "wrong"])
        await handle(bot, action: "approve")
        await handle(bot, action: "reply")
        await handle(["sessionID": "incomplete"])
        XCTAssertNil(BotMonitor.shared.requestedConversationID)
        await MoshiNotificationDelegate.respond(["botConversationID": "chat"], action: "tap", text: "")
        XCTAssertEqual(BotMonitor.shared.requestedConversationID, "chat")
    }

    func testSessionCardShowsLiveTranscriptApprovalAndCompletionAndCoalescesTokenWrites() async throws {
        let bridge = W09AppBridge()
        let store = try await bridge.connectedStore(state: "working")
        let system = TestCards()
        let activity = SessionActivity(system: system.environment)
        store.preferences.liveActivityEnabled = true
        await activity.update(store)
        XCTAssertTrue(system.cards.isEmpty)
        store.preferences.lastTerminalMacFingerprint = store.macClient?.credentials.fingerprint
        store.preferences.lastTerminalSessionID = "mac-core"
        await activity.update(store)
        let card = try XCTUnwrap(system.cards.first)
        XCTAssertEqual(card.attributes.sessionID, "mac-core")
        XCTAssertEqual(card.content.state.state, "working")
        XCTAssertEqual(card.content.state.detail, "Ready")
        XCTAssertTrue(try XCTUnwrap(card.content.state.context).contains("MacBook Pro"))
        let started = try XCTUnwrap(card.content.state.startedAt)
        XCTAssertEqual(system.registrations, 1)
        await activity.update(store)
        XCTAssertEqual(card.content.state.startedAt, started)
        XCTAssertEqual(bridge.bodies(for: "/v1/notifications/status").count, 1)
        XCTAssertEqual(bridge.commands.map { $0["command"] }, ["mobile:session-chat"])
        let registrations = bridge.bodies(for: "/v1/notifications/register")
        XCTAssertEqual(registrations.map { $0["kind"] }, ["activity", "alert"])
        XCTAssertEqual(registrations.map { $0["token"] }, ["00abff", "alert-test"])
        await bridge.refresh(store, state: "waiting")
        await activity.update(store)
        XCTAssertEqual(card.content.state.detail, "Bash：ls")
        XCTAssertEqual(card.content.state.approval, .session(hostID: "mac", sessionID: "mac-core", permissionSeq: 3))
        XCTAssertNil(card.content.state.startedAt)
        await bridge.refresh(store, state: "completed")
        await activity.update(store)
        XCTAssertEqual(card.content.state.state, "working")
        XCTAssertNil(card.content.state.approval)
        system.clock += .seconds(8)
        await activity.update(store)
        XCTAssertEqual(card.content.state.status, "本轮已完成")
        XCTAssertEqual(card.content.state.detail, "Ready")
        await activity.update(store)
        XCTAssertEqual(bridge.commands.filter { $0["command"] == "mobile:session-chat" }.count, 3)
        XCTAssertEqual(system.cards.count, 1)
        await activity.disable()
        XCTAssertTrue(card.ended)
        XCTAssertEqual(bridge.bodies(for: "/v1/notifications/remove").count, 1)
        await activity.disable()
        XCTAssertEqual(bridge.bodies(for: "/v1/notifications/remove").count, 1)
    }

    func testQuietSessionOnlyRegistersAlertAndEndsStaleCards() async throws {
        let bridge = W09AppBridge()
        let store = try await bridge.connectedStore()
        let system = TestCards()
        let activity = SessionActivity(system: system.environment)
        let obsolete = system.addCard(mac: "old", session: "old")
        let other = system.addCard(mac: try XCTUnwrap(store.macClient?.credentials.fingerprint), session: "other")
        store.preferences.liveActivityEnabled = true
        store.preferences.lastTerminalMacFingerprint = store.macClient?.credentials.fingerprint
        store.preferences.lastTerminalSessionID = "mac-core"
        await activity.update(store)
        XCTAssertTrue(obsolete.ended && other.ended)
        XCTAssertEqual(bridge.bodies(for: "/v1/notifications/register").map { $0["kind"] }, ["alert"])
        XCTAssertEqual(activity.status, "锁屏由 Mac 更新")
        store.preferences.liveActivityEnabled = false
        await activity.update(store)
        XCTAssertEqual(bridge.bodies(for: "/v1/notifications/remove").count, 1)
    }

    func testForegroundOnlyAndCardCreationFailure() async throws {
        let bridge = W09AppBridge()
        bridge.configured.withLock { $0 = false }
        let store = try await bridge.connectedStore(state: "working")
        store.preferences.liveActivityEnabled = true
        store.preferences.lastTerminalMacFingerprint = store.macClient?.credentials.fingerprint
        store.preferences.lastTerminalSessionID = "mac-core"
        let system = TestCards()
        system.requestFails = true
        let activity = SessionActivity(system: system.environment)
        await activity.update(store)
        XCTAssertEqual(activity.status, "Test unavailable")
        system.requestFails = false
        await activity.update(store)
        XCTAssertEqual(system.cards.count, 1)
        XCTAssertTrue(try XCTUnwrap(activity.status).contains("APNs"))
        XCTAssertTrue(bridge.bodies(for: "/v1/notifications/register").isEmpty)
        await activity.disable()
    }

    func testNotificationSettingsReflectInitialDisabledPreferences() throws {
        let store = WorkspaceStore()
        store.preferences.liveActivityEnabled = false
        store.preferences.botNotificationsEnabled = false
        let host = UIHostingController(rootView: SessionNotificationSettings().environment(store))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        host.view.layoutIfNeeded()
        let switches = descendants(of: host.view).compactMap { $0 as? UISwitch }
        XCTAssertFalse(switches.isEmpty)
        XCTAssertFalse(try XCTUnwrap(switches.first).isOn)
    }

    private func descendants(of view: UIView) -> [UIView] {
        view.subviews + view.subviews.flatMap { descendants(of: $0) }
    }
}

@MainActor private final class TestCards {
    var cards: [TestSessionCard] = []
    var registrations = 0
    var requestFails = false
    var clock = ContinuousClock.now

    var environment: SessionActivitySystem {
        SessionActivitySystem(
            cards: { self.cards.filter { !$0.ended } },
            request: { attributes, content in
                if self.requestFails { throw MacError.server("Test unavailable") }
                let card = TestSessionCard(attributes: attributes, content: content)
                self.cards.append(card)
                return card
            },
            registerForPush: { self.registrations += 1 }, alertToken: { "alert-test" }, now: { self.clock }
        )
    }

    func addCard(mac: String, session: String) -> TestSessionCard {
        let attributes = MoshiActivityAttributes(sessionID: session, hostID: "mac", title: "Old", macFingerprint: mac, scheme: "moshi")
        let content = MoshiActivityAttributes.ContentState(status: "", state: "idle", updatedAt: 0)
        let card = TestSessionCard(attributes: attributes, content: ActivityContent(state: content, staleDate: nil))
        cards.append(card)
        return card
    }
}

@MainActor private final class TestSessionCard: SessionActivityCard {
    let id = UUID().uuidString
    let attributes: MoshiActivityAttributes
    let pushToken: Data? = Data([0, 0xab, 0xff])
    var content: ActivityContent<MoshiActivityAttributes.ContentState>
    var ended = false

    init(attributes: MoshiActivityAttributes, content: ActivityContent<MoshiActivityAttributes.ContentState>) {
        self.attributes = attributes
        self.content = content
    }

    func endImmediately() async { ended = true }
    func display(_ content: ActivityContent<MoshiActivityAttributes.ContentState>) async { self.content = content }
    func watchTokens(_ receive: @MainActor (Data) async -> Void) async {}
}

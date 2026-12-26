import AppIntents
import AVFoundation
import Foundation
@testable import MoshiCore
import UIKit
import XCTest
@testable import Moshi

final class W08FeatureBOptTests: XCTestCase {
    @MainActor
    func testActivityIntentDeliversBothDecisionsAndToleratesMissingHandler() async throws {
        let saved = ActivityDecisions.handler
        let savedToken = ActivityDecisions.tokenHandler
        defer { ActivityDecisions.handler = saved; ActivityDecisions.tokenHandler = savedToken }
        ActivityDecisions.tokenHandler = nil
        var answers: [String: Bool] = [:]
        ActivityDecisions.handler = { id, value in answers[id] = value }
        _ = DecideActivityIntent()
        _ = try await DecideActivityIntent(activityID: "one", approve: true).perform()
        _ = try await DecideActivityIntent(activityID: "two", approve: false).perform()
        ActivityDecisions.handler = nil
        await ActivityDecisions.decide(activityID: "expired", approve: true)
        XCTAssertEqual(answers, ["one": true, "two": false])

        // Token mismatch during unlock window must abort without approving the newer request.
        let older = ActivityApproval.session(hostID: "h", sessionID: "s", permissionSeq: 1)
        let newer = ActivityApproval.session(hostID: "h", sessionID: "s", permissionSeq: 2)
        XCTAssertNotEqual(older.token, ActivityApproval.session(hostID: "h", sessionID: "s", permissionSeq: 1.5).token)
        var published = false
        let state = MoshiActivityAttributes.ContentState(status: "waiting", state: "waiting", updatedAt: 1, approval: newer)
        await OutsideActions.decide(state: state, approve: true, expectedApprovalToken: older.token, store: WorkspaceStore()) { _ in
            published = true
        }
        XCTAssertFalse(published)
    }

    func testCardRoutesAndLegacyState() throws {
        var card = MoshiActivityAttributes(sessionID: "s&", hostID: "h", title: "Claude / 2",
                                           macFingerprint: "m ?", scheme: "moshi-dev3")
        XCTAssertEqual(card.agentBrand, .claude)
        XCTAssertFalse(card.isBot)
        for route in ["session", "bot"] {
            let parts = try XCTUnwrap(URLComponents(url: XCTUnwrap(card.url), resolvingAgainstBaseURL: false))
            XCTAssertEqual(parts.scheme, "moshi-dev3")
            XCTAssertEqual(parts.host, route)
            XCTAssertEqual(parts.queryItems, [
                URLQueryItem(name: "id", value: route == "bot" ? "c+#" : "s&"),
                URLQueryItem(name: "mac", value: "m ?")
            ])
            card.kind = "bot"
            card.conversationID = "c+#"
        }
        typealias State = MoshiActivityAttributes.ContentState
        let legacy = Data(#"{"status":"running","state":"working","updatedAt":123}"#.utf8)
        var state = try JSONDecoder().decode(State.self, from: legacy)
        XCTAssertNil(state.approval)
        for answer in [ActivityApproval.bot(executionID: "e", approvalID: "a"),
                       .session(hostID: "h", sessionID: "s", permissionSeq: 1.5)] {
            state.approval = answer
            XCTAssertEqual(try JSONDecoder().decode(State.self, from: JSONEncoder().encode(state)), state)
        }
    }

    func testBrandResolutionPrefersExplicitProviderAndWholeWords() {
        let cases: [(String?, String, AgentBrand, String?)] = [
            (nil, "AGY Code", .antigravity, "agent-antigravity-color"),
            ("antigravity", "", .antigravity, "agent-antigravity-color"),
            (" claude-code ", "codex", .claude, "agent-claude"),
            ("OpenAI", "", .codex, "agent-codex"),
            ("GPT-5", "", .codex, "agent-codex"),
            (" ", "Codex", .codex, "agent-codex"),
            (nil, "Gemini", .gemini, "agent-gemini"),
            ("codexhelper", "Claude", .generic, nil)
        ]
        for (provider, title, brand, asset) in cases {
            let parsed = AgentBrand(agentType: provider, title: title)
            XCTAssertEqual(parsed, brand)
            XCTAssertEqual(parsed.assetName, asset)
        }
    }

    func testDeepLinksAndControlRoutes() throws {
        for link in [MoshiDeepLink.triage, .diagnostics, .archived,
                     .fileCitation(hostID: nil, path: "/a+b", line: nil),
                     .fileCitation(hostID: "m", path: "/a#中", line: 42)] {
            XCTAssertEqual(MoshiDeepLink.parse(link.url()), link)
        }
        for invalid in ["file", "file?path=", "file?path=a&line=0", "file?path=a&line=no"] {
            XCTAssertNil(MoshiDeepLink.parse(try XCTUnwrap(URL(string: "moshi://" + invalid))))
        }
        XCTAssertEqual(MoshiWidgetStore.ControlRoute.pendingBoard.deepLink, .pendingBoard)
        XCTAssertEqual(MoshiWidgetStore.ControlRoute.voicePrompt.deepLink, .voicePrompt)
    }

    func testTopSixMatchesStableFullSortForLargeWorkspaceAndTies() {
        typealias Item = MoshiWidgetSessionItem
        let statuses: [Item.Status] = [.waiting, .running, .done, .offline, .failed, .idle]
        let items = (0..<2048).map { index -> Item in
            let date: Date? = index % 3 == 0 ? nil : Date(timeIntervalSince1970: Double(index % 31))
            return Item(id: "\(index % 17)", name: "\(index)", hostName: "mac", status: statuses[index % 6],
                        subtitle: "", updatedAt: date)
        }
        func priority(_ item: Item) -> Int { item.status == .waiting ? 0 : item.status == .running ? 1 : 2 }
        for count in [0, 1, 5, 6, 7, 33, 256, items.count] {
            let input = Array(items.prefix(count))
            let expected = input.sorted {
                if priority($0) != priority($1) { return priority($0) < priority($1) }
                if $0.updatedAt != $1.updatedAt { return ($0.updatedAt ?? .distantPast) > ($1.updatedAt ?? .distantPast) }
                return $0.id < $1.id
            }
            let snapshot = MoshiWidgetSnapshot(updatedAt: .now, macName: "Mac", connected: true,
                                                waitingCount: 0, runningCount: 0, sessions: input, quotas: [])
            XCTAssertEqual(snapshot.sessions, Array(expected.prefix(6)))
        }
    }

    func testInboxCanonicalIDsMismatchedRecordsAndUnrelatedEntries() throws {
        let root = URL.temporaryDirectory.appending(component: UUID().uuidString)
        let manager = FileManager.default
        defer { try? manager.removeItem(at: root) }
        let inbox = MoshiShareInboxStore(containerURL: root)
        let record = MoshiSharedPayload(id: "é", text: "original")
        try inbox.enqueue(record)
        let pending = root.appending(path: "MoshiShareInbox/Pending")
        let original = pending.appending(path: "id-c3a9.json")
        try manager.copyItem(at: original, to: pending.appending(path: "id-62.json"))
        let directory = pending.appending(path: "id-61.json")
        try manager.createDirectory(at: directory, withIntermediateDirectories: false)
        let link = pending.appending(path: "id-63.json")
        try manager.createSymbolicLink(at: link, withDestinationURL: original)
        XCTAssertEqual(inbox.pending(), [record])
        try inbox.consume(id: "e\u{301}")
        XCTAssertTrue(inbox.pending().isEmpty)
        try inbox.clearAll()
        XCTAssertEqual(Set(try manager.contentsOfDirectory(atPath: pending.path)), ["id-61.json", "id-63.json"])
    }

    @MainActor
    func testTextShareAvoidsAttachmentStagingAndCancellationDoesNotPublish() async throws {
        let root = URL.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let inbox = MoshiShareInboxStore(containerURL: root)
        let item = NSExtensionItem()
        item.attributedContentText = NSAttributedString(string: "hello")
        let share = try await SharePayloadExtractor.extract(from: [item], store: inbox)
        XCTAssertFalse(FileManager.default.fileExists(atPath: inbox.attachmentsURL.path))
        let task = Task { try await SharePayloadExtractor.extract(from: [item], store: inbox) }
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("cancelled share was published")
        } catch is CancellationError {}
        XCTAssertEqual(inbox.pending(), [share.payload])
    }

    func testPendingControlRoutesConsumeOnceAndRequireGroup() throws {
        let suite = "W08.Control.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertThrowsError(try MoshiWidgetStore.savePendingControlRoute(.voicePrompt, to: nil))
        for route in [MoshiWidgetStore.ControlRoute.pendingBoard, .voicePrompt] {
            try MoshiWidgetStore.savePendingControlRoute(route, to: defaults)
            XCTAssertEqual(MoshiWidgetStore.takePendingControlRoute(from: defaults), route)
            XCTAssertNil(MoshiWidgetStore.takePendingControlRoute(from: defaults))
        }
        let group = MoshiShareInboxStore.defaultAppGroupIdentifier
        if FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) == nil {
            XCTAssertThrowsError(try MoshiWidgetStore.savePendingControlRoute(.pendingBoard))
            XCTAssertNil(MoshiWidgetStore.takePendingControlRoute())
        }
        XCTAssertEqual(MoshiDeepLink.appURLScheme(from: [[:]]), "moshi-dev")
    }

    func testNotificationCachePreservesLegacyFieldsTimezoneAndMinuteBounds() throws {
        let suite = "W08.Notification.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(Data("broken".utf8), forKey: NotificationPrefsLocalCache.storageKey)
        XCTAssertEqual(NotificationPrefsLocalCache.load(defaults: defaults), MobileNotificationPrefs())
        var prefs = MobileNotificationPrefs(notifyCompleted: false, notifyBell: true, quietHoursEnabled: true,
                                            quietStartMinutes: -60, quietEndMinutes: 1500, timeZone: "UTC")
        defaults.set(try JSONEncoder().encode(prefs), forKey: NotificationPrefsLocalCache.storageKey)
        var expected = prefs
        expected.quietStartMinutes = 1380
        expected.quietEndMinutes = 60
        XCTAssertEqual(NotificationPrefsLocalCache.load(defaults: defaults), expected)
        prefs.allowApprovalsDuringQuietHours = false
        NotificationPrefsLocalCache.save(prefs, defaults: defaults)
        let stored = try XCTUnwrap(defaults.data(forKey: NotificationPrefsLocalCache.storageKey))
        expected.allowApprovalsDuringQuietHours = false
        XCTAssertEqual(try JSONDecoder().decode(MobileNotificationPrefs.self, from: stored), expected)
        let midnight = Date(timeIntervalSince1970: 0)
        XCTAssertTrue(NotificationPrefsLocalCache.isWithinQuietHours(at: midnight, defaults: defaults))
        XCTAssertFalse(NotificationPrefsLocalCache.shouldDeliver(kind: .approval, at: midnight, defaults: defaults))
        XCTAssertTrue(NotificationPrefsLocalCache.shouldDeliver(kind: .bell, at: midnight.addingTimeInterval(3600), defaults: defaults))
    }

    @MainActor
    func testDebounceSerializesSavesAndKeepsOnlyLatestPendingEdit() async {
        let saves = DebouncedSettingsSave()
        let began = expectation(description: "first write in flight")
        let finished = expectation(description: "last edit sent")
        var release: CheckedContinuation<Void, Never>?
        var events: [String] = []
        saves.schedule(after: .zero) { _ in
            events.append("start")
            await withCheckedContinuation { release = $0; began.fulfill() }
            events.append("end")
        }
        await fulfillment(of: [began], timeout: 2)
        for _ in 0..<20 {
            saves.schedule(after: .milliseconds(250)) { _ in XCTFail("a superseded edit was sent") }
        }
        saves.schedule(after: .milliseconds(1)) { revision in
            XCTAssertEqual(revision, saves.revision)
            events.append("latest")
            finished.fulfill()
        }
        try? await Task.sleep(for: .milliseconds(15))
        XCTAssertEqual(events, ["start"])
        release?.resume()
        await fulfillment(of: [finished], timeout: 2)
        XCTAssertEqual(events, ["start", "end", "latest"])
        saves.schedule(after: .zero) { _ in XCTFail("invalidated edit was sent") }
        saves.invalidate()
        await Task.yield()
        XCTAssertFalse(saves.isBusy)
    }

    @MainActor
    func testSettingsCoalesceRefreshAndDiscardStaleResponse() async throws {
        let page = SettingsPageState()
        let store = try await connectedStore()
        let scope = { @MainActor in SettingsConnection(store, capability: "mobile:ai-settings-get") }
        let started = expectation(description: "loading")
        var release: CheckedContinuation<Int, Never>?
        let first = Task {
            await page.load(hasSnapshot: false, connection: scope) {
                await withCheckedContinuation { release = $0; started.fulfill() }
            }
        }
        await fulfillment(of: [started], timeout: 2)
        XCTAssertTrue(page.isLoading)
        let redundant = await page.load(hasSnapshot: false, connection: scope) { XCTFail("duplicate fetch"); return 2 }
        XCTAssertNil(redundant)
        page.reset()
        let fresh = await page.load(hasSnapshot: false, connection: scope) { 3 }
        XCTAssertEqual(fresh, 3)
        release?.resume(returning: 1)
        let stale = await first.value
        XCTAssertNil(stale)
        XCTAssertFalse(page.isLoading)
        let _: Int? = await page.load(hasSnapshot: true, connection: scope) { throw URLError(.timedOut) }
        XCTAssertNotNil(page.actionError)
        XCTAssertNil(page.loadError)
        page.reset()
        let _: Int? = await page.load(hasSnapshot: false, connection: scope) { throw URLError(.timedOut) }
        XCTAssertNotNil(page.loadError)
        XCTAssertNil(page.actionError)
    }

    func testServerInboxBucketsPreserveOrderAndMarkableEvents() throws {
        let items = try ["inbox", "settled", "working", "inbox"].enumerated().map { index, bucket in
            let data: [String: Any] = [
                "threadKey": "\(index)", "eventId": "e\(index)", "source": "session",
                "bucket": bucket, "state": "idle", "title": "item", "priority": 0, "timestamp": 0,
                "unread": index != 1, "bell": false, "archived": index == 1,
                "actions": index == 2 ? [] : ["markRead"]
            ]
            return try JSONDecoder().decode(MobileInboxItem.self, from: JSONSerialization.data(withJSONObject: data))
        }
        let groups = ServerInboxGroups(items)
        XCTAssertEqual(groups.inbox.map(\.threadKey), ["0", "3"])
        XCTAssertEqual(groups.settled, [items[1]])
        XCTAssertEqual(groups.working, [items[2]])
        XCTAssertEqual(groups.unread, [items[0].event, items[3].event])
    }

    func testVoiceMeterSilentRMSAndClipping() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024))
        XCTAssertEqual(ContinuousVoiceMeter.level(buffer), 0)
        let samples = try XCTUnwrap(buffer.floatChannelData?[0])
        buffer.frameLength = 1024
        for index in 0..<1024 { samples[index] = index.isMultiple(of: 2) ? 0.03 : -0.04 }
        XCTAssertEqual(ContinuousVoiceMeter.level(buffer), sqrt(0.00125) * 12, accuracy: 0.00001)
        samples[0] = 8
        XCTAssertEqual(ContinuousVoiceMeter.level(buffer), 1)
    }

    @MainActor
    func testSimulatorStopCancelsActualCatalogRequest() async throws {
        let started = expectation(description: "listing")
        let cancelled = expectation(description: "cancelled")
        let store = try await connectedStore()
        let controller = SessionSimulatorController { _, feature, _ in
            XCTAssertEqual(feature, .simulatorList)
            started.fulfill()
            do { try await Task.sleep(for: .seconds(10)) }
            catch is CancellationError { cancelled.fulfill() }
            return ["devices": []]
        }
        controller.activate(store: store)
        await fulfillment(of: [started], timeout: 2)
        controller.stop()
        await fulfillment(of: [cancelled], timeout: 2)
        XCTAssertEqual(controller.connection, .idle)
        XCTAssertNil(controller.url)
    }

    @MainActor
    func testPreviewEncodingAndCancelledScreenshot() async throws {
        let size = CGSize(width: 80, height: 120)
        let image = UIGraphicsImageRenderer(size: size).image { $0.fill(CGRect(origin: .zero, size: size)) }
        let png = await PreviewScreenshot.encode(image)
        XCTAssertEqual(UIImage(data: try XCTUnwrap(png))?.cgImage?.width, image.cgImage?.width)
        let point = SimulatorUIAnnotation(number: 1, deviceName: "sim", x: 0.5, y: 0.5)
        let jpeg = await SessionSimulatorController.annotatedJPEG(image, at: point)
        XCTAssertEqual(UIImage(data: try XCTUnwrap(jpeg))?.size, size)
        let capture = PreviewScreenshot()
        capture.capture(nil, page: "page", send: { _, _ in
            XCTFail("stale screenshot sent")
            return nil
        }, failure: { _ in XCTFail("cancelled capture failed") }, finish: { XCTFail("cancelled capture dismissed") })
        XCTAssertTrue(capture.isSending)
        capture.cancel()
        await Task.yield()
        XCTAssertFalse(capture.isSending)
        XCTAssertNil(capture.notice)
        let url = try XCTUnwrap(URL(string: "http://localhost:8080/a%2Fb?q=a%26b#section"))
        XCTAssertEqual(LocalPreviewSheet.requestPath(url), "/a%2Fb?q=a%26b#section")
    }

    @MainActor
    func testNativeH264EnqueueStopAndRestart() async throws {
        // Same avcC + IDR as the WebKit transport test, through the real stream parser.
        let sample = try XCTUnwrap(Data(base64Encoded: "AAAAJwAAAAEAAAAgAAAAQAFCwAr/4QAXZ0LACtkImwEQAAADABAAAAMDKPEiZIABAAVoy4PLIAAAAB0AAAACAAAAIAAAAEAAAAAZZYiEBLxGKAAKi8cAASjY4AAvrSddddddeA=="))
        let origin = try XCTUnwrap(URL(string: "https://127.0.0.1:1"))
        let pin = String(repeating: "a", count: 64)
        let paired = PairedMac(baseURL: origin, fingerprint: pin, token: "fixture", name: "Fixture", deviceID: "test")
        let transport = PinnedHTTPTransport(origin: origin, fingerprint: pin, pool: PinnedConnectionPool()) { _, _, _ in
            FixtureConnection { _ in
                var response = Data("HTTP/1.1 200 OK\r\nContent-Type: video/h264\r\nTransfer-Encoding: chunked\r\n\r\n".utf8)
                for part in [sample.prefix(7), sample.dropFirst(7)] {
                    response.append(Data("\(String(part.count, radix: 16))\r\n".utf8))
                    response.append(part)
                    response.append(Data("\r\n".utf8))
                }
                return response
            }
        }
        let player = NativeSimulatorPlayer(client: MacClient(credentials: paired, transport: transport), simulatorID: "sim")
        player.onFatalError = { XCTFail($0) }
        defer { player.stop() }
        for _ in 0..<2 {
            player.start()
            let deadline = ContinuousClock.now + .seconds(5)
            while !player.hasFrame && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
            XCTAssertTrue(player.hasFrame)
            XCTAssertNotNil(player.displayLayer.controlTimebase)
            player.stop()
            XCTAssertFalse(player.hasFrame)
            XCTAssertNil(player.displayLayer.controlTimebase)
            XCTAssertFalse(player.sendInput(["type": "tap"]))
        }
    }

    @MainActor private func connectedStore() async throws -> WorkspaceStore {
        let mac = PairedMac(baseURL: try XCTUnwrap(URL(string: "https://example.invalid")),
                            fingerprint: "w08", token: "", name: "Test Mac", deviceID: "test")
        let store = WorkspaceStore()
        try await store.connect(to: MacClient(credentials: mac), persistence: PreviewPersistence())
        return store
    }
}

private final class PreviewPersistence: WorkspacePersistence {
    func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
}

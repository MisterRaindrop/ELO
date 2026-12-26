import Foundation
import XCTest
@testable import Moshi
@testable import MoshiCore

final class MoshiWidgetSnapshotTests: XCTestCase {
    @MainActor func testPublicationRevisionIgnoresAppearanceAndTracksSystemChangesAndDisconnect() {
        let store = WorkspaceStore()
        let initial = WorkspaceProjectionPublisher.Revision(store)
        store.preferences.terminalSize += 1
        XCTAssertEqual(WorkspaceProjectionPublisher.Revision(store), initial)
        store.preferences.liveActivityEnabled = !initial.live
        let live = WorkspaceProjectionPublisher.Revision(store)
        XCTAssertNotEqual(live, initial)
        XCTAssertEqual(live.topology, initial.topology)
        store.detach()
        XCTAssertNotEqual(WorkspaceProjectionPublisher.Revision(store).generation, live.generation)
    }

    func testPrioritizesWaitingThenRunningThenMostRecentAndCapsAtSix() {
        let items = [
            session("idle", .idle, 100), session("done", .done, 70), session("offline", .offline),
            session("waiting-old", .waiting, 20), session("waiting-new", .waiting, 24),
            session("running", .running, 0), session("running-new", .running, 40), session("failed", .failed, 80),
        ]

        XCTAssertEqual(snapshot(sessions: items).sessions.map(\.id),
                       ["waiting-new", "waiting-old", "running-new", "running", "idle", "failed"])
        XCTAssertEqual(snapshot(sessions: [session("nil", .idle), session("dated", .idle, 0)]).sessions.map(\.id),
                       ["dated", "nil"])
    }

    func testDecodingAlsoOrdersAndCapsSessions() throws {
        let payload: [String: Any] = [
            "updatedAt": 0, "macName": "Test Mac", "connected": true, "waitingCount": 1, "runningCount": 1,
            "sessions": (0..<7).map { index in
                ["id": "\(index)", "name": "Session", "hostName": "Test Mac", "subtitle": "",
                 "status": index == 0 ? "waiting" : index == 1 ? "running" : "idle", "updatedAt": index] as [String: Any]
            },
            "quotas": [],
        ]
        let data = try JSONSerialization.data(withJSONObject: payload)
        let decoded = try JSONDecoder().decode(MoshiWidgetSnapshot.self, from: data)
        XCTAssertEqual(decoded.sessions.map(\.id), ["0", "1", "6", "5", "4", "3"])
    }

    func testDecodesLegacySnapshotWithoutQuotaWindowFields() throws {
        let data = Data("""
            {
              "updatedAt": 0, "macName": "Test Mac", "connected": true, "waitingCount": 0, "runningCount": 0,
              "sessions": [],
              "quotas": [
                {"provider": "codex", "displayName": "Codex", "accountLabel": "Work",
                 "remainingPercent": 92, "resetLabel": "Tomorrow", "canResetCredit": true},
                {"provider": "gemini", "displayName": "Gemini", "accountLabel": "Work", "canResetCredit": false}
              ]
            }
            """.utf8)
        let decoded = try JSONDecoder().decode(MoshiWidgetSnapshot.self, from: data)
        XCTAssertEqual(decoded.quotas, [
            .init(provider: .codex, displayName: "Codex", accountLabel: "Work", remainingPercent: 92,
                  resetLabel: "Tomorrow", canResetCredit: true),
            .init(provider: .gemini, displayName: "Gemini", accountLabel: "Work", remainingPercent: nil),
        ])
        XCTAssertEqual(decoded.quotas.map(\.primaryUsedPercent), [8, nil])
        XCTAssertEqual(decoded.quotas.map(\.hasAnyQuota), [true, false])
    }

    func testCompactQuotaCountdown() {
        let now = Date(timeIntervalSinceReferenceDate: 100)
        let cases: [(seconds: TimeInterval, expected: String)] = [
            (5 * 86_400 + 8 * 3_600 + 59 * 60, "5d8h"),
            (3 * 3_600 + 26 * 60 + 59, "3h26m"),
            (42 * 60, "42m"),
            (86_400, "1d"),
            (3_600, "1h"),
            (60, "1m"),
            (59, "即将重置"),
            (0, "即将重置"),
            (-3_600, "即将重置"),
        ]
        for test in cases {
            XCTAssertEqual(MoshiWidgetQuotaFormatter.compactCountdown(until: now.addingTimeInterval(test.seconds), now: now),
                           test.expected, "\(test.seconds) seconds until reset")
        }
        XCTAssertNil(MoshiWidgetQuotaFormatter.compactCountdown(until: nil, now: now))
    }

    func testQuotaResetCountdownsAdvanceAndExpire() throws {
        let now = Date(timeIntervalSinceReferenceDate: 100)
        let fiveHourReset = now.addingTimeInterval(3_600)
        let weeklyReset = now.addingTimeInterval(2 * 86_400)
        let quota = MoshiWidgetQuotaItem(provider: .claude, displayName: "Claude", accountLabel: "Work", remainingPercent: 90,
                                        fiveHourResetShort: "1h", fiveHourResetAt: fiveHourReset,
                                        weeklyResetShort: "2d", weeklyResetAt: weeklyReset)
        let decoded = try JSONDecoder().decode(MoshiWidgetQuotaItem.self, from: JSONEncoder().encode(quota))
        XCTAssertEqual(decoded, quota)
        XCTAssertEqual(decoded.fiveHourResetDisplay(at: now), "1h")
        XCTAssertEqual(decoded.fiveHourResetDisplay(at: now.addingTimeInterval(15 * 60)), "45m")
        XCTAssertEqual(decoded.fiveHourResetDisplay(at: fiveHourReset.addingTimeInterval(-30)), "即将重置")
        XCTAssertNil(decoded.fiveHourResetDisplay(at: fiveHourReset))
        XCTAssertEqual(decoded.weeklyResetDisplay(at: now), "2d")
        XCTAssertEqual(decoded.weeklyResetDisplay(at: now.addingTimeInterval(4 * 3_600)), "1d20h")
        XCTAssertNil(decoded.weeklyResetDisplay(at: weeklyReset.addingTimeInterval(60)))
    }

    func testDecodesLegacySnapshotAndFallsBackToStoredCountdowns() throws {
        let data = Data("""
            {
              "updatedAt": 0, "macName": "Test Mac", "connected": true, "waitingCount": 0, "runningCount": 0,
              "sessions": [],
              "quotas": [
                {"provider": "codex", "displayName": "Codex", "accountLabel": "Work", "canResetCredit": false,
                 "fiveHourResetShort": "45m", "weeklyResetShort": "2d"},
                {"provider": "gemini", "displayName": "Gemini", "accountLabel": "Work", "canResetCredit": false,
                 "fiveHourResetShort": ""}
              ]
            }
            """.utf8)
        let snapshot = try JSONDecoder().decode(MoshiWidgetSnapshot.self, from: data)
        let now = snapshot.updatedAt.addingTimeInterval(3_600)
        XCTAssertEqual(snapshot.quotas.map(\.fiveHourResetAt), [nil, nil])
        XCTAssertEqual(snapshot.quotas.map(\.weeklyResetAt), [nil, nil])
        XCTAssertEqual(snapshot.quotas.map { $0.fiveHourResetDisplay(at: now) }, ["45m", nil])
        XCTAssertEqual(snapshot.quotas.map { $0.weeklyResetDisplay(at: now) }, ["2d", nil])
    }

    func testStoreRoundTripsDualWindowSnapshotAndRejectsMissingOrCorruptData() throws {
        let suiteName = "MoshiWidgetSnapshotTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let source = snapshot(sessions: [session("waiting", .waiting, 1)])

        XCTAssertNil(MoshiWidgetStore.load(from: defaults))
        MoshiWidgetStore.save(source, to: defaults)
        XCTAssertNotNil(defaults.data(forKey: MoshiWidgetStore.snapshotKey))
        XCTAssertEqual(MoshiWidgetStore.load(from: defaults), source)

        defaults.set(Data("invalid JSON".utf8), forKey: MoshiWidgetStore.snapshotKey)
        XCTAssertNil(MoshiWidgetStore.load(from: defaults))
    }

    func testAppAndWidgetResolveToTheSameGroupForEachBuild() {
        for prefix in ["com.misterraindrop", "com.example.elo"] {
            for channel in ["", ".dev", ".dev2", ".dev3"] {
                let group = "group.\(prefix).moshi\(channel).shared"
                let appID = "\(prefix).moshi.ios\(channel)"
                XCTAssertEqual(MoshiWidgetStore.appGroupIdentifier(for: appID), group)
                XCTAssertEqual(MoshiWidgetStore.appGroupIdentifier(for: appID + ".widgets"), group)
                XCTAssertEqual(MoshiShareInboxStore.appGroupIdentifier(for: appID + ".share"), group)
            }
        }
        let fallback = "group.com.misterraindrop.moshi.shared"
        XCTAssertEqual(MoshiWidgetStore.appGroupIdentifier(for: "com.example.unrelated"), fallback)
        XCTAssertEqual(MoshiWidgetStore.appGroupIdentifier(for: nil), fallback)
    }

    @MainActor func testSyncUsesStandardDefaultsWhenGroupContainerIsUnavailable() throws {
        let groupID = MoshiWidgetStore.appGroupIdentifier(for: Bundle.main.bundleIdentifier)
        try XCTSkipIf(FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupID) != nil,
                      "This test covers a build without an App Group container.")
        let defaults = UserDefaults.standard
        let key = MoshiWidgetStore.snapshotKey
        let previousValue = defaults.object(forKey: key)
        defer { defaults.set(previousValue, forKey: key) }
        let store = WorkspaceStore()
        let topology = WorkspaceTopology(snapshot: store.snapshot, preferences: store.preferences)

        WidgetSnapshotSync.sync(store: store, topology: topology, usage: [:])

        let data = try XCTUnwrap(defaults.data(forKey: key))
        let stored = try JSONDecoder().decode(MoshiWidgetSnapshot.self, from: data)
        XCTAssertEqual(MoshiWidgetStore.load(), stored)
        XCTAssertFalse(stored.connected)
        XCTAssertTrue(stored.sessions.isEmpty)
    }

    @MainActor func testPreviewWorkspaceIsNotPublished() {
        let store = WorkspaceStore()
        let topology = WorkspaceTopology(snapshot: store.snapshot, preferences: store.preferences)
        let result = WidgetSnapshotSync.makeSnapshot(store: store, topology: topology, usage: [:], updatedAt: .now)

        XCTAssertFalse(result.connected)
        XCTAssertTrue(result.sessions.isEmpty)
    }

    @MainActor func testProjectsConnectedAndInterruptedWorkspace() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = WorkspaceStore()
        let credentials = PairedMac(baseURL: try XCTUnwrap(URL(string: "https://example.invalid")),
                                    fingerprint: "paired-mac", token: "test", name: "Paired Mac", deviceID: "device")
        try await store.connect(to: MacClient(credentials: credentials),
                          persistence: FileWorkspacePersistence(url: directory.appending(path: "workspace.json")))
        let host = Host(id: "host", name: "Build host", address: "example.invalid", username: "test", port: 22, online: true)
        let states = ["waiting_permission", "working", "ready", "completed", "failed", "offline", "unknown"]
        let sessions = states.enumerated().map { index, state in
            TerminalSession(id: index == 0 ? "waiting + &" : state, hostID: host.id, name: state,
                            kind: .tmux, directory: "/project", state: state, agentType: "codex",
                            lastActivityAt: "2026-12-10T12:00:00.00\(states.count - index)Z")
        }
        let workspace = WorkspaceSnapshot(hosts: [host], stages: [], tasks: [], sessions: sessions, bots: [], messages: [])
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: workspace, name: "Live Mac", version: "test", protocol: 1,
                                capabilities: ["mobile:codex-reset-credit"])
        })
        let topology = WorkspaceTopology(snapshot: store.snapshot, preferences: store.preferences)
        let usage: [MoshiWidgetQuotaItem.Provider: WidgetSnapshotSync.QuotaUsage] = [
            .codex: .init(accountLabel: "Work", usedPercent: 91, resetsAt: nil, resetCredits: 1),
        ]
        let result = WidgetSnapshotSync.makeSnapshot(store: store, topology: topology, usage: usage, updatedAt: .now)

        XCTAssertTrue(result.connected)
        XCTAssertEqual(result.macName, "Live Mac")
        XCTAssertEqual(result.waitingCount, 1)
        XCTAssertEqual(result.runningCount, 1)
        XCTAssertEqual(result.sessions.map(\.status), [.waiting, .running, .idle, .done, .failed, .offline])
        XCTAssertEqual(result.quotas.first?.remainingPercent, 9)
        XCTAssertEqual(result.quotas.first?.canResetCredit, true)
        let first = try XCTUnwrap(result.sessions.first)
        XCTAssertEqual(first.hostName, host.name)
        XCTAssertEqual(first.agentType, "codex")
        XCTAssertNotNil(first.updatedAt)
        let link = try XCTUnwrap(URLComponents(url: XCTUnwrap(first.deepLinkURL), resolvingAgainstBaseURL: false))
        let scheme = Bundle.main.object(forInfoDictionaryKey: "MoshiURLScheme") as? String ?? "moshi"
        XCTAssertEqual(link.scheme, scheme)
        XCTAssertEqual(link.host, "session")
        XCTAssertEqual(link.queryItems, [URLQueryItem(name: "id", value: "waiting + &"),
                                         URLQueryItem(name: "mac", value: credentials.fingerprint)])

        await store.refreshRemote(using: { throw URLError(.notConnectedToInternet) })
        let offline = WidgetSnapshotSync.makeSnapshot(store: store, topology: topology, usage: usage, updatedAt: .now)
        XCTAssertFalse(offline.connected)
        XCTAssertEqual(offline.waitingCount, 0)
        XCTAssertEqual(offline.runningCount, 0)
        XCTAssertTrue(offline.sessions.allSatisfy { $0.status == .offline })
        XCTAssertEqual(offline.quotas.first?.canResetCredit, false)
    }

    @MainActor func testProjectsQuotaWindowsForClaudeCodexAndGemini() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = WorkspaceStore()
        let credentials = PairedMac(baseURL: try XCTUnwrap(URL(string: "https://example.invalid")),
                                    fingerprint: "paired-mac", token: "test", name: "Paired Mac", deviceID: "device")
        try await store.connect(to: MacClient(credentials: credentials),
                          persistence: FileWorkspacePersistence(url: directory.appending(path: "workspace.json")))
        let workspace = WorkspaceSnapshot(hosts: [], stages: [], tasks: [], sessions: [], bots: [], messages: [])
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: workspace, name: "Live Mac", version: "test", protocol: 1,
                                capabilities: ["mobile:codex-reset-credit"])
        })
        let topology = WorkspaceTopology(snapshot: store.snapshot, preferences: store.preferences)
        let now = Date(timeIntervalSinceReferenceDate: 100)
        let claudeFiveHourReset = now.addingTimeInterval(3 * 3_600 + 26 * 60)
        let claudeWeeklyReset = now.addingTimeInterval(5 * 86_400 + 8 * 3_600)
        let codexWeeklyReset = now.addingTimeInterval(4 * 86_400)
        let geminiFiveHourReset = now.addingTimeInterval(42 * 60)
        let usage: [MoshiWidgetQuotaItem.Provider: WidgetSnapshotSync.QuotaUsage] = [
            .claude: .init(accountLabel: "Personal", usedPercent: 19.4, resetsAt: claudeFiveHourReset,
                           fiveHourUsedPercent: 19.4, fiveHourResetsAt: claudeFiveHourReset,
                           weeklyUsedPercent: 63.6, weeklyResetsAt: claudeWeeklyReset),
            .codex: .init(accountLabel: "Work", usedPercent: 8, resetsAt: codexWeeklyReset, resetCredits: 1.6,
                          weeklyUsedPercent: 8, weeklyResetsAt: codexWeeklyReset),
            .gemini: .init(accountLabel: nil, usedPercent: 22, resetsAt: nil,
                           fiveHourUsedPercent: -1, fiveHourResetsAt: geminiFiveHourReset,
                           weeklyUsedPercent: 102, weeklyResetsAt: now),
        ]

        let result = WidgetSnapshotSync.makeSnapshot(store: store, topology: topology, usage: usage, updatedAt: now)

        XCTAssertEqual(result.quotas, [
            .init(provider: .claude, displayName: "Claude Code", accountLabel: "Personal", remainingPercent: 81,
                  resetLabel: claudeFiveHourReset.formatted(date: .abbreviated, time: .shortened),
                  fiveHourUsedPercent: 19, fiveHourResetShort: "3h26m", fiveHourResetAt: claudeFiveHourReset,
                  weeklyUsedPercent: 64, weeklyResetShort: "5d8h", weeklyResetAt: claudeWeeklyReset),
            .init(provider: .codex, displayName: "Codex", accountLabel: "Work", remainingPercent: 92,
                  resetLabel: codexWeeklyReset.formatted(date: .abbreviated, time: .shortened), canResetCredit: true,
                  weeklyUsedPercent: 8, weeklyResetShort: "4d", weeklyResetAt: codexWeeklyReset, resetCreditsCount: 2),
            .init(provider: .gemini, displayName: "Gemini", accountLabel: "当前账号", remainingPercent: 78,
                  fiveHourUsedPercent: 0, fiveHourResetShort: "42m", fiveHourResetAt: geminiFiveHourReset,
                  weeklyUsedPercent: 100, weeklyResetShort: "即将重置", weeklyResetAt: now),
        ])
        XCTAssertEqual(result.quotas.map(\.primaryUsedPercent), [19, 8, 0])
        XCTAssertTrue(result.quotas.allSatisfy(\.hasAnyQuota))
    }

    private func session(_ id: String, _ status: MoshiWidgetSessionItem.Status, _ time: TimeInterval? = nil) -> MoshiWidgetSessionItem {
        MoshiWidgetSessionItem(id: id, name: id, hostName: "Host", agentType: "codex", status: status,
                               subtitle: "Task", deepLinkURL: URL(string: "moshi://session?id=\(id)&mac=test"),
                               updatedAt: time.map { Date(timeIntervalSince1970: $0) })
    }

    private func snapshot(sessions: [MoshiWidgetSessionItem]) -> MoshiWidgetSnapshot {
        MoshiWidgetSnapshot(updatedAt: Date(timeIntervalSince1970: 100), macName: "Test Mac", connected: true,
                            waitingCount: 2, runningCount: 2, sessions: sessions,
                            quotas: [.init(provider: .codex, displayName: "Codex", accountLabel: "Work",
                                           remainingPercent: 4, resetLabel: "Tomorrow", canResetCredit: true,
                                           fiveHourUsedPercent: 96, fiveHourResetShort: "1h",
                                           weeklyUsedPercent: 51, weeklyResetShort: "5d8h", resetCreditsCount: 2)])
    }
}

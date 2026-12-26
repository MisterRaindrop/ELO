import Foundation
import Testing
@testable import MoshiCore

@MainActor struct WorkspaceStoreTests {
    @Test func focusSpansHostsAndStages() {
        let store = WorkspaceStore()
        store.preferences.selectedHostID = "mac"
        store.preferences.selectedStageID = "plan"
        #expect(store.focusedTasks.map(\.id) == ["v1", "v2", "dev1"])
        #expect(store.tasks(in: "verify").map(\.id) == ["v3"])
        store.toggleFocus("v3")
        store.toggleFocus("v1")
        store.toggleFocus("nonexistent")
        #expect(store.focusedTasks.map(\.id) == ["v2", "dev1", "v3"])
    }

    @Test func attentionCollectsWaitingAgentsAcrossStagesAndRespectsHostFilter() {
        let store = WorkspaceStore()
        #expect(store.attentionTasks.map(\.id) == ["v1", "dev1", "r1"])
        store.preferences.selectedHostID = "aurora"
        #expect(store.attentionTasks.map(\.id) == ["v1", "dev1", "r1"])
        store.preferences.selectedHostID = "build"
        #expect(store.attentionTasks.isEmpty)
    }

    @Test func preferencesAndEditsSurviveRelaunch() async throws {
        let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString).appending(path: "workspace.json")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let disk = FileWorkspacePersistence(url: url)
        let first = await WorkspaceStore(persistence: disk)
        first.preferences.appearance = .beige
        first.preferences.terminalFont = .menlo
        #expect(first.setTerminalSize("18"))
        #expect(!first.setTerminalSize("abc"))
        #expect(!first.setTerminalSize(""))
        #expect(first.preferences.terminalSize == 18)
        first.toggleConversationPinned("conversation-1")
        #expect(first.isConversationPinned("conversation-1"))
        try first.renameTask("v1", title: "测试持久化")
        first.deleteTask("v2")
        await first.flushPersistence()
        let second = await WorkspaceStore(persistence: disk)
        #expect(second.preferences.appearance == .beige)
        #expect(second.preferences.terminalFont == .menlo)
        #expect(second.preferences.terminalSize == 18)
        #expect(second.isConversationPinned("conversation-1"))
        second.toggleConversationPinned("conversation-1")
        #expect(!second.isConversationPinned("conversation-1"))
        #expect(second.snapshot.tasks.first { $0.id == "v1" }?.title == "测试持久化")
        #expect(!second.snapshot.tasks.contains { $0.id == "v2" })
        #expect(!second.isFocused("v2"))
        #expect(second.setTerminalSize("999"))
        #expect(second.preferences.terminalSize == 24)
        #expect(second.setTerminalSize("-1"))
        #expect(second.preferences.terminalSize == 10)
    }

    @Test func invalidAndDuplicateHostsAreRejected() throws {
        let store = WorkspaceStore()
        #expect(throws: WorkspaceError.invalidHost) { try store.addHost(name: "new", address: "test host", username: "dev", port: "22") }
        #expect(throws: WorkspaceError.invalidHost) { try store.addHost(name: "new", address: "test", username: "dev", port: "65536") }
        #expect(throws: WorkspaceError.duplicateHost) { try store.addHost(name: "duplicate", address: "AURORA.tailnet", username: "dev", port: "22") }
        let host = try store.addHost(name: "Studio", address: "studio.tailnet", username: "dev", port: "2222")
        #expect(store.host(host.id)?.port == 2222)
    }

    @Test func deletingHostPreservesTasksButPreventsOpeningItsSessions() throws {
        let store = WorkspaceStore()
        let task = try #require(store.snapshot.tasks.first { $0.id == "v1" })
        let count = store.snapshot.tasks.count
        store.preferences.selectedHostID = "aurora"
        store.removeHost("aurora")
        #expect(store.snapshot.tasks.count == count)
        #expect(store.preferences.selectedHostID == nil)
        #expect(store.snapshot.bots.first { $0.id == "code" }?.runHostID == nil)
        #expect(throws: WorkspaceError.missingHost) { try store.requireSession(for: task) }
    }

    @Test func sessionValidationAndOfflineGuards() throws {
        let store = WorkspaceStore()
        #expect(throws: WorkspaceError.offlineHost) { try store.createSession(hostID: "win", name: "test", directory: "", kind: .tmux) }
        #expect(throws: WorkspaceError.invalidSession) { try store.createSession(hostID: "mac", name: "a:b", directory: "", kind: .tmux) }
        #expect(throws: WorkspaceError.duplicateSession) { try store.createSession(hostID: "mac", name: "moshi-core", directory: "", kind: .tmux) }
        let session = try store.createSession(hostID: "mac", name: "ios-dev", directory: "~/moshi", kind: .tmux)
        #expect(store.session(session.id)?.hostID == "mac")
        #expect(store.session(session.id)?.directory == "~/moshi")
    }

    @Test func botHostChoiceAndMessagesStayLocal() throws {
        let store = WorkspaceStore()
        #expect(throws: WorkspaceError.emptyName) { try store.createBot(name: " ", symbol: "sparkles", responsibility: "", runHostID: nil, hostIDs: []) }
        #expect(throws: WorkspaceError.missingHost) { try store.createBot(name: "Test", symbol: "sparkles", responsibility: "", runHostID: "missing", hostIDs: []) }
        let bot = try store.createBot(name: "发布助手", symbol: "hammer", responsibility: "检查发布", runHostID: "build", hostIDs: ["build", "mac"])
        #expect(bot.runHostID == "build")
        #expect(Set(bot.hostIDs) == ["build", "mac"])
        try store.savePreviewMessage("检查一下", botID: bot.id)
        let messages = store.snapshot.messages.filter { $0.botID == bot.id }
        #expect(messages.count == 1)
        #expect(messages.first?.author == .user)
    }

    @Test func corruptedDataIsNotOverwritten() async throws {
        let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let bytes = Data("invalid-json".utf8)
        try bytes.write(to: url)
        let store = await WorkspaceStore(persistence: FileWorkspacePersistence(url: url))
        #expect(store.persistenceError != nil)
        store.preferences.appearance = .black
        await store.flushPersistence()
        #expect(try Data(contentsOf: url) == bytes)
    }

    @Test func stageNavigationWraps() {
        let store = WorkspaceStore()
        store.preferences.selectedStageID = "plan"
        store.moveStage(-1)
        #expect(store.preferences.selectedStageID == "done")
        store.moveStage(1)
        #expect(store.preferences.selectedStageID == "plan")
    }

    private func testClient(_ name: String) -> MacClient {
        MacClient(credentials: PairedMac(baseURL: URL(string: "https://127.0.0.1:48847")!, fingerprint: String(repeating: "a", count: 64), token: "temporary-test-token", name: name, deviceID: name))
    }

    @Test func olderDocumentsWithoutOptionalFieldsStillDecode() throws {
        var legacy = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(Preferences())) as? [String: Any])
        legacy.removeValue(forKey: "pinnedConversationIDs")
        // Documents written while discussions existed carry keys this version no longer reads.
        legacy["discussionComposers"] = ["d": ["text": "old draft", "backend": "default", "codexModel": ""]]
        let decoded = try JSONDecoder().decode(Preferences.self, from: JSONSerialization.data(withJSONObject: legacy))
        #expect(decoded.pinnedConversationIDs == nil)
    }

    @Test func damagedLiveCacheKeepsConnectionWithoutPreviewOrOverwrite() async throws {
        let url = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let original = Data("damaged-cache".utf8); try original.write(to: url)
        let store = WorkspaceStore(); let client = testClient("one")
        await #expect(throws: (any Error).self) { try await store.connect(to: client, persistence: FileWorkspacePersistence(url: url)) }
        #expect(store.isRemote && store.macClient === client)
        #expect(store.snapshot.tasks.isEmpty && store.snapshot.hosts.isEmpty)
        #expect(store.preferences.focusedTaskIDs.isEmpty)
        #expect(store.persistenceError != nil)
        store.preferences.appearance = .black
        await store.flushPersistence()
        #expect(try Data(contentsOf: url) == original)
    }

    @Test func credentialRestoreFailureDoesNotExposePreviewWorkspace() {
        let store = WorkspaceStore()
        store.connectionRestorationFailed(CocoaError(.fileReadNoPermission))
        #expect(store.snapshot.tasks.isEmpty && store.snapshot.bots.isEmpty)
        #expect(store.connectionError != nil)
    }
}

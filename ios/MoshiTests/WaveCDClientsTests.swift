import Foundation
import SwiftUI
import Synchronization
import UIKit
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class WaveCDClientsTests: XCTestCase {
    func testCapabilitiesRequireExactCommandNames() async throws {
        let (store, server) = try await connect()
        let artifacts = "mobile:artifacts-list"
        let notes = "mobile:notes-list"
        let cliStatus = "mobile:cli-status"
        let cliUpdate = "mobile:cli-update"
        let doctor = "mobile:env-doctor"
        let commands = [artifacts, notes, cliStatus, cliUpdate, doctor]
        let lookalikes = commands.map { "\($0)-v2" } + ["mobile:notes-save", "mobile:notes-delete"]

        for capabilities in [[], lookalikes, commands] + commands.map({ [$0] }) {
            await store.refreshRemote(using: {
                MacSnapshotResponse(workspace: store.snapshot, name: "Fixture", version: "test", protocol: 1,
                                    capabilities: capabilities)
            })
            XCTAssertEqual(ArtifactsNotesClient.supportsArtifacts(store), capabilities.contains(artifacts))
            XCTAssertEqual(ArtifactsNotesClient.supportsNotes(store), capabilities.contains(notes))
            XCTAssertEqual(EnvDoctorClient.supportsCliStatus(store), capabilities.contains(cliStatus))
            XCTAssertEqual(EnvDoctorClient.supportsCliUpdate(store), capabilities.contains(cliUpdate))
            XCTAssertEqual(EnvDoctorClient.supportsDoctor(store), capabilities.contains(doctor))
        }
        XCTAssertTrue(server.commands.isEmpty)
    }

    func testListArtifactsSendsSessionIDAndDecodesMetadata() async throws {
        let command = "mobile:artifacts-list"
        let (store, server) = try await connect(results: [command: [[
            "sessionId": "session-1", "artifacts": [
                ["id": "code-1", "kind": "code", "title": "Swift 示例", "subtitle": "2 行",
                 "content": "let value = 1\nprint(value)", "language": "swift", "filePath": "/repo/Test.swift",
                 "messageId": "message-1", "createdAt": .number(123.5)],
                ["id": "plan-1", "kind": "markdown", "title": "Plan", "subtitle": "Markdown", "content": "# Plan"],
            ],
        ]]])

        let artifacts = try await ArtifactsNotesClient.listArtifacts(store: store, sessionID: "session-1")

        XCTAssertEqual(artifacts, [
            ArtifactItem(id: "code-1", kind: "code", title: "Swift 示例", subtitle: "2 行",
                         content: "let value = 1\nprint(value)", language: "swift", filePath: "/repo/Test.swift",
                         messageId: "message-1", createdAt: 123.5),
            ArtifactItem(id: "plan-1", kind: "markdown", title: "Plan", subtitle: "Markdown", content: "# Plan"),
        ])
        XCTAssertEqual(server.commands, [.init(name: command, input: ["sessionId": "session-1"])])
    }

    func testListNotesOmitsNilAndEmptyProjectPathsAndDecodesNotes() async throws {
        let command = "mobile:notes-list"
        let projectPath = "/repo/项目 A"
        let note: JSONValue = [
            "id": "note-1", "projectPath": .string(projectPath), "title": "排查笔记", "content": "# 复现\n- 再试一次",
            "tags": ["debug", "待验证"], "sourceSessionId": "session-2", "createdAt": 100, "updatedAt": .number(101.25),
        ]
        let (store, server) = try await connect(results: [command: [["notes": []], ["notes": []], ["notes": [note]]]])

        let all = try await ArtifactsNotesClient.listNotes(store: store)
        let empty = try await ArtifactsNotesClient.listNotes(store: store, projectPath: "")
        let scoped = try await ArtifactsNotesClient.listNotes(store: store, projectPath: projectPath)

        XCTAssertEqual(all, [])
        XCTAssertEqual(empty, [])
        XCTAssertEqual(scoped, [ProjectNote(
            id: "note-1", projectPath: projectPath, title: "排查笔记", content: "# 复现\n- 再试一次",
            tags: ["debug", "待验证"], sourceSessionId: "session-2", createdAt: 100, updatedAt: 101.25
        )])
        XCTAssertEqual(server.commands, [
            .init(name: command, input: .object([:])),
            .init(name: command, input: .object([:])),
            .init(name: command, input: ["projectPath": .string(projectPath)]),
        ])
    }

    func testSaveNoteEncodesTagsAndEachOptionalFieldIndependently() async throws {
        let command = "mobile:notes-save"
        let content = "# 调查\n保留行尾\n"
        let created: JSONValue = [
            "id": "note-1", "projectPath": "/repo", "title": "记录", "content": .string(content),
            "tags": [], "createdAt": 100, "updatedAt": 100,
        ]
        let updated: JSONValue = [
            "id": "note-1", "projectPath": "/repo", "title": "记录", "content": .string(content),
            "tags": ["待验证", "ios"], "sourceSessionId": "session-3", "createdAt": 100, "updatedAt": 102,
        ]
        let (store, server) = try await connect(results: [command: [
            ["note": created], ["note": created], ["note": created], ["note": created], ["note": updated],
        ]])

        let saved = try await ArtifactsNotesClient.saveNote(store: store, projectPath: "/repo", title: "记录", content: content)
        _ = try await ArtifactsNotesClient.saveNote(
            store: store, id: "", projectPath: "/repo", title: "记录", content: content, sourceSessionId: ""
        )
        _ = try await ArtifactsNotesClient.saveNote(
            store: store, id: "note-1", projectPath: "/repo", title: "记录", content: content, sourceSessionId: ""
        )
        _ = try await ArtifactsNotesClient.saveNote(
            store: store, id: "", projectPath: "/repo", title: "记录", content: content, sourceSessionId: "session-3"
        )
        let edited = try await ArtifactsNotesClient.saveNote(
            store: store, id: "note-1", projectPath: "/repo", title: "记录", content: content,
            tags: ["待验证", "ios"], sourceSessionId: "session-3"
        )

        XCTAssertEqual(saved, ProjectNote(
            id: "note-1", projectPath: "/repo", title: "记录", content: content, tags: [],
            sourceSessionId: nil, createdAt: 100, updatedAt: 100
        ))
        XCTAssertEqual(edited, ProjectNote(
            id: "note-1", projectPath: "/repo", title: "记录", content: content, tags: ["待验证", "ios"],
            sourceSessionId: "session-3", createdAt: 100, updatedAt: 102
        ))
        let baseInput: [String: JSONValue] = ["projectPath": "/repo", "title": "记录", "content": .string(content), "tags": []]
        XCTAssertEqual(server.commands, [
            .init(name: command, input: .object(baseInput)),
            .init(name: command, input: .object(baseInput)),
            .init(name: command, input: .object(baseInput.merging(["id": "note-1"]) { _, option in option })),
            .init(name: command, input: .object(baseInput.merging(["sourceSessionId": "session-3"]) { _, option in option })),
            .init(name: command, input: .object(baseInput.merging([
                "id": "note-1", "sourceSessionId": "session-3", "tags": ["待验证", "ios"],
            ]) { _, option in option })),
        ])
    }

    func testDeleteNoteSendsIDAndReturnsDeletionResult() async throws {
        let command = "mobile:notes-delete"
        let (store, server) = try await connect(results: [command: [
            ["id": "note-1", "deleted": true], ["id": "missing", "deleted": false],
        ]])

        let deleted = try await ArtifactsNotesClient.deleteNote(store: store, id: "note-1")
        let missing = try await ArtifactsNotesClient.deleteNote(store: store, id: "missing")

        XCTAssertEqual(deleted, ProjectNoteDeleteResponse(deleted: true, id: "note-1"))
        XCTAssertEqual(missing, ProjectNoteDeleteResponse(deleted: false, id: "missing"))
        XCTAssertEqual(server.commands, [
            .init(name: command, input: ["id": "note-1"]), .init(name: command, input: ["id": "missing"]),
        ])
    }

    func testCliStatusSendsEmptyObjectAndDecodesInstalledAndMissingTools() async throws {
        let command = "mobile:cli-status"
        let (store, server) = try await connect(results: [command: [[
            "checkedAt": .number(210.5), "tools": [
                ["id": "codex", "name": "Codex", "installed": true, "version": "1.0.0", "latestVersion": "1.1.0",
                 "updateAvailable": true, "binaryPath": "/opt/bin/codex"],
                ["id": "claude", "name": "Claude", "installed": false, "updateAvailable": false, "error": "未安装"],
            ],
        ]]])

        let status = try await EnvDoctorClient.cliStatus(store: store)

        XCTAssertEqual(status.checkedAt, 210.5)
        XCTAssertEqual(status.tools, [
            CliToolStatus(id: "codex", name: "Codex", installed: true, version: "1.0.0", latestVersion: "1.1.0",
                          updateAvailable: true, binaryPath: "/opt/bin/codex", error: nil),
            CliToolStatus(id: "claude", name: "Claude", installed: false, version: nil, latestVersion: nil,
                          updateAvailable: false, binaryPath: nil, error: "未安装"),
        ])
        XCTAssertEqual(server.commands, [.init(name: command, input: .object([:]))])
    }

    func testUpdateCliSendsToolIDAndDecodesSuccessAndFailureResults() async throws {
        let command = "mobile:cli-update"
        let (store, server) = try await connect(results: [command: [
            ["ok": true, "toolId": "codex", "previousVersion": "1.0.0", "newVersion": "1.1.0", "message": "更新完成"],
            ["ok": false, "toolId": "claude", "message": "当前无法更新"],
        ]])

        let updated = try await EnvDoctorClient.updateCli(store: store, toolId: "codex")
        let failed = try await EnvDoctorClient.updateCli(store: store, toolId: "claude")

        XCTAssertEqual(updated, CliUpdateResponse(
            ok: true, toolId: "codex", previousVersion: "1.0.0", newVersion: "1.1.0", message: "更新完成"
        ))
        XCTAssertEqual(failed, CliUpdateResponse(
            ok: false, toolId: "claude", previousVersion: nil, newVersion: nil, message: "当前无法更新"
        ))
        XCTAssertEqual(server.commands, [
            .init(name: command, input: ["toolId": "codex"]), .init(name: command, input: ["toolId": "claude"]),
        ])
    }

    func testCliUpdatePollsPendingReceiptWithTheSameRequestID() async throws {
        let command = "mobile:cli-update"
        let (store, server) = try await connect(results: [command: [[
            "ok": true, "toolId": "codex", "message": "Updated",
        ]]], pendingCommand: command)
        let updated = try await EnvDoctorClient.updateCli(store: store, toolId: "codex")
        XCTAssertTrue(updated.ok)
        XCTAssertEqual(server.requestIDs.count, 2)
        XCTAssertEqual(Set(server.requestIDs).count, 1)
    }

    func testDoctorSendsEmptyObjectAndDecodesChecksWithAndWithoutDetail() async throws {
        let command = "mobile:env-doctor"
        let (store, server) = try await connect(results: [command: [[
            "checkedAt": .number(303.75), "checks": [
                ["id": "disk", "category": "system", "title": "磁盘空间", "status": "ok", "summary": "充足"],
                ["id": "git", "category": "cli", "title": "Git", "status": "warn", "summary": "需要检查",
                 "detail": "Git could not be found on PATH."],
            ],
        ]]])

        let report = try await EnvDoctorClient.doctor(store: store)

        XCTAssertEqual(report.checkedAt, 303.75)
        XCTAssertEqual(report.checks, [
            EnvDoctorCheck(id: "disk", category: "system", title: "磁盘空间", status: "ok", summary: "充足", detail: nil),
            EnvDoctorCheck(id: "git", category: "cli", title: "Git", status: "warn", summary: "需要检查",
                           detail: "Git could not be found on PATH."),
        ])
        XCTAssertEqual(server.commands, [.init(name: command, input: .object([:]))])
    }

    func testShortcutOptionsMatchBuiltInWorkflowIDs() {
        let options = Set(MoshiWorkflowPresetOption.allCases)
        XCTAssertEqual(Set(options.map(\.rawValue)), Set(WorkflowTemplateEngine.builtInPresets.map(\.id)))
        XCTAssertEqual(Set(MoshiWorkflowPresetOption.caseDisplayRepresentations.keys), options)
    }

    func testWorkflowShortcutQueuesTheRenderedPrompt() async throws {
        let router = MoshiDeepLinkRouter.shared
        XCTAssertTrue(router.pending.isEmpty)
        defer { _ = router.dequeue() }
        let intent = RunWorkflowPresetIntent()
        intent.preset = .review
        _ = try await intent.perform()
        let queued = try XCTUnwrap(router.pending.last)
        guard case .newTask(nil, nil, let prompt) = queued else { return XCTFail("Expected a new session with a prompt") }
        let workflow = try XCTUnwrap(WorkflowTemplateEngine.builtInPresets.first { $0.id == "review" })
        let context = WorkflowTemplateContext(
            branch: "当前", directory: "任务工作目录", changedFiles: [], lastError: "", sessionName: "（待指定）"
        )
        XCTAssertEqual(prompt, WorkflowTemplateEngine.render(workflow.template, context: context))
    }

    func testLiveActivityReadsOldAttributesAndMinimalPushState() throws {
        let decoder = JSONDecoder()
        let legacy = #"{"sessionID":"s","hostID":"h","title":"repo-codex","macFingerprint":"pin","scheme":"moshi"}"#
        let attributes = try decoder.decode(MoshiActivityAttributes.self, from: Data(legacy.utf8))
        XCTAssertNil(attributes.agentType)
        XCTAssertNil(attributes.hostName)
        XCTAssertNil(attributes.branch)
        XCTAssertEqual(attributes.agentBrand, .codex)
        XCTAssertEqual(attributes.url?.absoluteString, "moshi://session?id=s&mac=pin")

        let push = #"{"status":"需要你确认","state":"waiting","updatedAt":1760000000.125}"#
        let state = try decoder.decode(MoshiActivityAttributes.ContentState.self, from: Data(push.utf8))
        XCTAssertEqual(state.updatedAt, 1_760_000_000.125)
        XCTAssertNil(state.approval)
        XCTAssertNil(state.headline)
        XCTAssertNil(state.startedAt)
    }

    func testLiveActivityBrandAssetsAreInTheBuiltWidgetBundle() throws {
        let plugins = try XCTUnwrap(Bundle.main.builtInPlugInsURL)
        let widget = try XCTUnwrap(Bundle(url: plugins.appending(path: "MoshiWidgets.appex")))
        for (agent, asset) in [
            ("antigravity", "agent-antigravity-color"), ("Claude Code", "agent-claude"),
            ("codex", "agent-codex"), ("gemini-cli", "agent-gemini"),
        ] {
            XCTAssertEqual(AgentBrand(agentType: agent, title: "Unrelated").assetName, asset)
            XCTAssertNotNil(UIImage(named: asset, in: widget, compatibleWith: nil))
        }
        XCTAssertNil(AgentBrand(agentType: "opencode", title: "Claude").assetName)
        XCTAssertNil(AgentBrand(agentType: nil, title: "Legacy repo").assetName)
    }

    func testAdaptiveCockpitKeepsMountedPanesAcrossWidthChanges() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let fixture = CockpitWidthFixture()
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: CockpitWidthFixtureView(fixture: fixture))
        window.isHidden = false
        defer { window.isHidden = true }

        try await fixture.waitForLayout(chatWidth: 390, terminalWidth: 390)
        let chatView = try XCTUnwrap(fixture.chat)
        let terminalView = try XCTUnwrap(fixture.terminal)
        fixture.width = 810
        try await fixture.waitForLayout(chatWidth: 400, terminalWidth: 400)
        XCTAssertTrue(fixture.chat === chatView)
        XCTAssertTrue(fixture.terminal === terminalView)

        fixture.width = 390
        try await fixture.waitForLayout(chatWidth: 390, terminalWidth: 390)
        XCTAssertTrue(fixture.chat === chatView)
        XCTAssertTrue(fixture.terminal === terminalView)
    }

    private func connect(results: [String: [JSONValue]] = [:], pendingCommand: String? = nil) async throws -> (WorkspaceStore, WaveCDCommandFixture) {
        let directory = FileManager.default.temporaryDirectory.appending(path: "WaveCDClientsTests-\(UUID().uuidString)")
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }

        let store = WorkspaceStore()
        let workspace = WorkspaceSnapshot(hosts: [], stages: [], tasks: [], sessions: [], bots: [], messages: [])
        let fixture = try WaveCDCommandFixture(results: results, workspace: workspace, pendingCommand: pendingCommand)
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:1"))
        let pin = String(repeating: "a", count: 64)
        let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "fixture", name: "Fixture", deviceID: "phone")
        let transport = PinnedHTTPTransport(origin: url, fingerprint: pin, pool: PinnedConnectionPool()) { _, _, _ in
            FixtureConnection(reply: fixture.reply)
        }
        let persistence = FileWorkspacePersistence(url: directory.appending(path: "workspace.json"))
        try await store.connect(to: MacClient(credentials: credentials, requestTimeout: 1, transport: transport), persistence: persistence)
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: workspace, name: "Fixture", version: "test", protocol: 1,
                                capabilities: results.keys.sorted())
        })
        return (store, fixture)
    }
}

@MainActor @Observable private final class CockpitWidthFixture {
    var width: CGFloat = 390
    @ObservationIgnored weak var chat: UIView?
    @ObservationIgnored weak var terminal: UIView?

    func waitForLayout(chatWidth: CGFloat, terminalWidth: CGFloat) async throws {
        for _ in 0..<100 {
            if chat?.bounds.width == chatWidth, terminal?.bounds.width == terminalWidth { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(chat?.bounds.width, chatWidth)
        XCTAssertEqual(terminal?.bounds.width, terminalWidth)
    }
}

private struct CockpitWidthFixtureView: View {
    let fixture: CockpitWidthFixture

    var body: some View {
        let split = SplitWorkspaceLayoutPrefs.shouldUseSplit(width: fixture.width, isRegularWidth: false)
        AdaptiveSplitSessionView(
            session: nil, transcriptEntries: [], split: split, chatVisible: true, terminalVisible: split,
            rightPaneVisible: .constant(true), selectedPane: .constant(.terminal), splitRatio: .constant(0.5),
            onResizeEnded: {}, onUploadPreviewScreenshot: { _, _ in nil }, onJumpToMessage: { _ in },
            chatPane: { PaneProbe { fixture.chat = $0 } },
            terminalPane: { PaneProbe { fixture.terminal = $0 } }
        )
        .frame(width: fixture.width, height: 240)
    }
}

private struct PaneProbe: UIViewRepresentable {
    let didMount: (UIView) -> Void

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        didMount(view)
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {}
}

private final class WaveCDCommandFixture: Sendable {
    struct Command: Equatable, Sendable {
        let name: String
        let input: JSONValue
    }

    private let requests = Mutex<[(Command, String)]>([])
    private let replies: [String: [Data]]
    private let pendingCommand: String?

    var commands: [Command] { requests.withLock { $0.map(\.0) } }
    var requestIDs: [String] { requests.withLock { $0.map(\.1) } }

    init(results: [String: [JSONValue]], workspace: WorkspaceSnapshot, pendingCommand: String?) throws {
        self.pendingCommand = pendingCommand
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let workspaceJSON = String(decoding: try encoder.encode(workspace), as: UTF8.self)
        replies = try results.mapValues { values in
            try values.map { result in
                let resultJSON = String(decoding: try encoder.encode(result), as: UTF8.self)
                let body = Data(#"{"result":\#(resultJSON),"workspace":\#(workspaceJSON)}"#.utf8)
                return Data("HTTP/1.1 200 OK\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body
            }
        }
    }

    func reply(_ request: Data) -> Data {
        let unexpected = Data("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n".utf8)
        guard request.starts(with: "POST /v1/command ".utf8),
              let headerEnd = request.range(of: Data("\r\n\r\n".utf8)),
              let body = try? JSONDecoder().decode(JSONValue.self, from: request[headerEnd.upperBound...]),
              let name = body["command"].string, let requestID = body["requestId"].string else { return unexpected }
        return requests.withLock { requests in
            var index = requests.filter { $0.0.name == name }.count
            requests.append((Command(name: name, input: body["input"]), requestID))
            if name == pendingCommand {
                if index == 0 {
                    let pending = Data(#"{"error":"Pending","code":"operation_pending"}"#.utf8)
                    return Data("HTTP/1.1 504 Gateway Timeout\r\nContent-Length: \(pending.count)\r\n\r\n".utf8) + pending
                }
                index -= 1
            }
            guard let responses = replies[name], responses.indices.contains(index) else { return unexpected }
            return responses[index]
        }
    }
}

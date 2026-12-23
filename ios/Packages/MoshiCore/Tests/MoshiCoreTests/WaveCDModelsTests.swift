import Foundation
import Testing
@testable import MoshiCore

struct WaveCDModelsTests {
    @Test func artifactsDecodeMacMetadataAndNullableFields() throws {
        let response = try decode(ArtifactsListResponse.self, #"""
            {"sessionId":"s1","artifacts":[
              {"id":"f1","kind":"file","title":"设计.md","subtitle":"/repo","content":"",
               "filePath":"/repo/含 空格/设计.md","messageId":"m1","createdAt":1760000000123.5,"language":null},
              {"id":"m2","kind":"markdown","title":"报告","subtitle":"Markdown","content":"## 结论"}
            ]}
            """#)
        #expect(response.sessionId == "s1")
        #expect(response.artifacts == [
            ArtifactItem(id: "f1", kind: "file", title: "设计.md", subtitle: "/repo", content: "",
                         filePath: "/repo/含 空格/设计.md", messageId: "m1", createdAt: 1760000000123.5),
            ArtifactItem(id: "m2", kind: "markdown", title: "报告", subtitle: "Markdown", content: "## 结论"),
        ])
        #expect(Set(response.artifacts).count == 2)
        try expectRoundTrip(response)
    }

    @Test func projectNotesDecodeListSaveAndDeleteResponses() throws {
        let noteJSON = #"""
            {"id":"n1","projectPath":"/repo/项目","title":"发布计划","content":"- [x] 验证\n- [ ] 发布",
             "tags":["发布","Swift"],"sourceSessionId":"s1","createdAt":10.25,"updatedAt":20.5}
            """#
        let standalone = #"{"id":"n2","projectPath":"/repo","title":"草稿","content":"","tags":[],"createdAt":30,"updatedAt":30}"#
        let list = try decode(ProjectNotesListResponse.self, #"{"notes":[\#(noteJSON),\#(standalone)]}"#)
        let saved = try decode(ProjectNoteSaveResponse.self, #"{"note":\#(noteJSON)}"#)
        let deleted = try decode(ProjectNoteDeleteResponse.self, #"{"deleted":true,"id":"n1"}"#)
        let missing = try decode(ProjectNoteDeleteResponse.self, #"{"deleted":false,"id":"missing"}"#)

        #expect(list.notes.map(\.id) == ["n1", "n2"])
        #expect(list.notes.first == saved.note)
        #expect(list.notes.last?.sourceSessionId == nil)
        #expect(list.notes.last?.tags == [])
        #expect(saved.note.projectPath == "/repo/项目")
        #expect(saved.note.title == "发布计划")
        #expect(saved.note.content == "- [x] 验证\n- [ ] 发布")
        #expect(saved.note.tags == ["发布", "Swift"])
        #expect(saved.note.sourceSessionId == "s1")
        #expect(saved.note.createdAt == 10.25 && saved.note.updatedAt == 20.5)
        #expect(deleted.deleted && deleted.id == saved.note.id)
        #expect(!missing.deleted && missing.id == "missing")
        #expect(Set(list.notes).count == 2)
        try expectRoundTrip(list)
        try expectRoundTrip(saved)
        try expectRoundTrip(deleted)
        try expectRoundTrip(missing)
    }

    @Test func extractorPreservesFenceContentAndHandlesDelimitersAndCRLF() {
        let lines = [
            "Before", "  ~~~Mermaid title=flow", "  graph TD", "    A --> B", "  ~~~~ ",
            "````Swift", "func test() {", "    let line = 1", "```", "    let next = line + 1", "    print(next)", "}", "````",
            "```", "one", "two", "three", "four", "five", "six", "```",
        ]
        let artifacts = LocalArtifactExtractor.extract(from: [entry("msg", lines.joined(separator: "\r\n"))])

        #expect(artifacts.map(\.kind) == ["mermaid", "code", "code"])
        #expect(artifacts.map(\.language) == ["mermaid", "swift", nil])
        #expect(artifacts.map(\.content) == [
            "graph TD\n  A --> B", "func test() {\n    let line = 1\n```\n    let next = line + 1\n    print(next)\n}",
            "one\ntwo\nthree\nfour\nfive\nsix",
        ])
        #expect(artifacts.allSatisfy { $0.messageId == "msg" && $0.filePath == nil && $0.createdAt == nil })
        #expect(artifacts.allSatisfy { !$0.title.isEmpty && !$0.subtitle.isEmpty })
        #expect(Set(artifacts.map(\.id)).count == 3)
    }

    @Test func extractorSkipsShortEmptyAndUnclosedFencesAndNonAssistantEntries() {
        let input = [
            entry("user", "```mermaid\nA --> B\n```", kind: "user"),
            entry("tool", "```mermaid\nA --> B\n```", kind: "tool"),
            entry("short", "```swift\n1\n2\n3\n4\n5\n```"),
            entry("blank", "```mermaid\n \n```\n```\n\n\n\n\n\n\n```"),
            entry("unclosed", "~~~mermaid\nA --> B\n```"),
            entry("math", "$$\n1\n2\n3\n4\n5\n6\n$$"),
        ]
        #expect(LocalArtifactExtractor.extract(from: input).isEmpty)
    }

    @Test func extractorFindsSubstantialMarkdownInHeadingAndChecklistMessages() {
        let heading = "## 上线步骤 ##\n\n"
        let atThreshold = heading + String(repeating: "验", count: 240 - heading.count)
        let checklist = "1. [X] 验证\n2. [ ] 发布\n" + String(repeating: "检查依赖。", count: 55)
        let setext = "回归报告\n========\n\n" + String(repeating: "本地验证。", count: 55)
        let artifacts = LocalArtifactExtractor.extract(from: [
            entry("short", String(atThreshold.dropLast())), entry("heading", atThreshold),
            entry("checklist", checklist), entry("setext", setext),
        ])

        #expect(artifacts.map(\.kind) == ["markdown", "markdown", "markdown"])
        #expect(artifacts.map(\.messageId) == ["setext", "checklist", "heading"])
        #expect(artifacts.map(\.title) == ["回归报告", "会话计划", "上线步骤"])
        #expect(artifacts.map(\.content) == [setext, checklist, atThreshold])
    }

    @Test func extractorIgnoresMarkdownMarkersInsideFencesAndPlainProse() {
        let prose = String(repeating: "Ordinary prose referencing #tag and [x]. ", count: 12)
        let fencedMarkers = "```text\n# Example\n- [x] Example\n```\n\n" + prose
        let quotedMarkers = "> # Example\n> - [x] Example\n\n" + prose
        #expect(LocalArtifactExtractor.extract(from: [
            entry("code", fencedMarkers), entry("quote", quotedMarkers), entry("prose", prose),
            entry("user", "# Report\n\n" + prose, kind: "user"),
        ]).isEmpty)
    }

    @Test func extractorOrdersRecentMessagesAndKeepsIDsStableAcrossLimits() {
        let diagram = "```mermaid\nA --> B\n```"
        let older = (0..<34).map { entry("old-\($0)", diagram) }
        let latest = entry("latest", "# Report\n\n" + String(repeating: "details ", count: 35) + "\n\n\(diagram)\n\n\(diagram)")
        let transcript = older + [latest]
        let artifacts = LocalArtifactExtractor.extract(from: transcript)

        #expect(artifacts.count == 30)
        #expect(Array(artifacts.prefix(4).map(\.messageId)) == ["latest", "latest", "latest", "old-33"])
        #expect(Array(artifacts.prefix(3).map(\.kind)) == ["mermaid", "mermaid", "markdown"])
        #expect(Set(artifacts.map(\.id)).count == artifacts.count)
        #expect(LocalArtifactExtractor.extract(from: [latest], limit: 2) == Array(artifacts.prefix(2)))
        #expect(LocalArtifactExtractor.extract(from: transcript, limit: 0).isEmpty)
        #expect(LocalArtifactExtractor.extract(from: transcript, limit: -1).isEmpty)
        #expect(LocalArtifactExtractor.extract(from: []).isEmpty)
    }

    @Test func builtInViewsFilterByStatusAndAgentWithStableIdentity() {
        let views = SavedViewsEngine.builtInViews
        #expect(views.map(\.name) == ["待确认", "运行中", "Codex 任务", "Claude 任务"])
        #expect(views.allSatisfy { $0.isBuiltIn && !$0.icon.isEmpty })
        #expect(Set(views.map(\.id)).count == 4)

        let sessions = [
            session("permission", state: "waiting_permission", agentType: "CODEX"),
            session("question", state: "waiting", agentType: "Claude"),
            session("blocked", state: "blocked"),
            session("working", state: "working", agentType: "codex"),
            session("running", state: "Running", agentType: "claude"),
            session("idle", state: "idle"),
        ]
        #expect(views.map { view in SavedViewsEngine.filter(sessions, using: view).map(\.id) } == [
            ["permission", "question", "blocked"], ["working", "running"], ["permission", "working"], ["question", "running"],
        ])
    }

    @Test func savedViewCombinesHostProjectAgentStateAndUnreadFilters() {
        let view = SavedSessionView(
            name: "Unread Database", hostIDs: ["mac", "studio"], projectKeyword: "  DataBASE  ",
            agentTypes: ["CoDeX", "CLAUDE"], states: ["WAITING", "IDLE"], onlyUnread: true
        )
        let sessions = [
            session("by-path", hostID: "studio", directory: "/src/database", state: "needs_you", agentType: "codex"),
            session("by-name", name: "Database migration", state: "Idle", agentType: "claude"),
            session("no-agent", name: "Database shell", state: "idle"),
            session("wrong-agent", name: "Database search", state: "idle", agentType: "gemini"),
            session("wrong-host", hostID: "other", directory: "/src/Database", state: "waiting", agentType: "codex"),
            session("wrong-keyword", directory: "/src/website", state: "idle", agentType: "codex"),
            session("wrong-state", directory: "/src/database", state: "working", agentType: "codex"),
            session("unknown-state", directory: "/src/database", agentType: "codex"),
            session("read", directory: "/src/database", state: "idle", agentType: "codex"),
        ]
        let unread = Set(sessions.dropLast().map(\.id))
        #expect(SavedViewsEngine.filter(sessions, using: view, unreadSessionIDs: unread).map(\.id) == ["by-path", "by-name"])
        #expect(SavedViewsEngine.filter(sessions, using: view).isEmpty)
    }

    @Test func savedViewDefaultsMatchAllSessionsAndAllowExplicitAdditionalStates() throws {
        let view = SavedSessionView(name: "All")
        let sessions = [session("shell"), session("failed", state: "failed"), session("idle", state: "idle")]
        #expect(view.hostIDs.isEmpty && view.projectKeyword.isEmpty && view.agentTypes.isEmpty && view.states.isEmpty)
        #expect(!view.onlyUnread && !view.pinned && !view.isBuiltIn && !view.icon.isEmpty)
        #expect(view.id != SavedSessionView(name: "All").id)
        #expect(SavedViewsEngine.filter(sessions, using: view) == sessions)
        let failures = SavedSessionView(name: "Failed", projectKeyword: " \n\t", states: ["FAILED"])
        #expect(SavedViewsEngine.filter(sessions, using: failures).map(\.id) == ["failed"])
        try expectRoundTrip(view)
    }

    @Test func savedViewStorePersistsFieldsAndKeepsBuiltInsAndCustomOrder() throws {
        try withDefaults { defaults in
            let builtIns = SavedViewsEngine.builtInViews
            let pinned = SavedSessionView(id: "first", name: "数据库", icon: "server.rack", hostIDs: ["mac"],
                                          projectKeyword: "db", agentTypes: ["claude"], states: ["idle"], onlyUnread: true, pinned: true)
            let other = SavedSessionView(id: "second", name: "Everything")
            #expect(SavedViewsStore.loadCustom(defaults: defaults).isEmpty)
            #expect(SavedViewsStore.allViews(defaults: defaults) == builtIns)

            SavedViewsStore.saveCustom([other, pinned], defaults: defaults)
            let data = try #require(defaults.data(forKey: "moshi.savedViews.v1"))
            #expect(try JSONDecoder().decode([SavedSessionView].self, from: data) == [other, pinned])
            #expect(SavedViewsStore.loadCustom(defaults: defaults) == [other, pinned])
            #expect(SavedViewsStore.allViews(defaults: defaults) == builtIns + [other, pinned])

            SavedViewsStore.saveCustom([], defaults: defaults)
            #expect(SavedViewsStore.allViews(defaults: defaults) == builtIns)
        }
    }

    @Test func savedViewStoreHandlesCorruptDataAndProtectsBuiltInIDs() throws {
        try withDefaults { defaults in
            let key = "moshi.savedViews.v1"
            defaults.set(Data("invalid json".utf8), forKey: key)
            #expect(SavedViewsStore.loadCustom(defaults: defaults).isEmpty)

            let builtIn = try #require(SavedViewsEngine.builtInViews.first)
            let collision = SavedSessionView(id: builtIn.id, name: "Override")
            let custom = SavedSessionView(id: "custom", name: "Custom")
            let duplicate = SavedSessionView(id: custom.id, name: "Duplicate")
            let stored = [builtIn, custom, collision, duplicate]

            defaults.set(try JSONEncoder().encode(stored), forKey: key)
            #expect(SavedViewsStore.loadCustom(defaults: defaults) == [custom])
            SavedViewsStore.saveCustom(stored, defaults: defaults)
            let data = try #require(defaults.data(forKey: key))
            #expect(try JSONDecoder().decode([SavedSessionView].self, from: data) == [custom])
        }
    }

    @Test func cliStatusDecodesInstalledMissingAndUnknownVersionTools() throws {
        let response = try decode(CliStatusResponse.self, #"""
            {"checkedAt":1760000000123.5,"tools":[
              {"id":"codex","name":"Codex","installed":true,"version":"1.2.0","latestVersion":"1.3.0",
               "updateAvailable":true,"binaryPath":"/opt/homebrew/bin/codex"},
              {"id":"claude","name":"Claude","installed":false,"version":null,"latestVersion":null,
               "updateAvailable":false,"binaryPath":null,"error":"Not found"},
              {"id":"git","name":"Git","installed":true,"updateAvailable":false}
            ]}
            """#)

        #expect(response.checkedAt == 1760000000123.5)
        #expect(response.tools.map(\.id) == ["codex", "claude", "git"])
        #expect(response.tools.map(\.name) == ["Codex", "Claude", "Git"])
        #expect(response.tools.map(\.installed) == [true, false, true])
        #expect(response.tools.map(\.updateAvailable) == [true, false, false])
        #expect(response.tools.map(\.version) == ["1.2.0", nil, nil])
        #expect(response.tools.map(\.latestVersion) == ["1.3.0", nil, nil])
        #expect(response.tools.map(\.binaryPath) == ["/opt/homebrew/bin/codex", nil, nil])
        #expect(response.tools.map(\.error) == [nil, "Not found", nil])
        #expect(Set(response.tools).count == 3)
        try expectRoundTrip(response)
    }

    @Test func cliUpdateDecodesSuccessAndFailureWithOptionalVersions() throws {
        let success = try decode(CliUpdateResponse.self,
                                 #"{"ok":true,"toolId":"codex","previousVersion":"1.2.0","newVersion":"1.3.0","message":"Updated"}"#)
        let failure = try decode(CliUpdateResponse.self,
                                 #"{"ok":false,"toolId":"claude","previousVersion":null,"message":"Unavailable"}"#)
        #expect(success.ok && success.toolId == "codex" && success.message == "Updated")
        #expect(success.previousVersion == "1.2.0" && success.newVersion == "1.3.0")
        #expect(!failure.ok && failure.toolId == "claude" && failure.message == "Unavailable")
        #expect(failure.previousVersion == nil && failure.newVersion == nil)
        try expectRoundTrip(success)
        try expectRoundTrip(failure)
    }

    @Test func envDoctorDecodesAllCheckStatusesAndDetailedMessages() throws {
        let response = try decode(EnvDoctorResponse.self, #"""
            {"checkedAt":42.25,"checks":[
              {"id":"git","category":"tools","title":"Git","status":"ok","summary":"Installed"},
              {"id":"path","category":"shell","title":"PATH","status":"warn","summary":"Incomplete","detail":"/usr/local/bin"},
              {"id":"network","category":"network","title":"Network","status":"error","summary":"Offline","detail":null}
            ]}
            """#)
        #expect(response.checkedAt == 42.25)
        #expect(response.checks.map(\.id) == ["git", "path", "network"])
        #expect(response.checks.map(\.category) == ["tools", "shell", "network"])
        #expect(response.checks.map(\.title) == ["Git", "PATH", "Network"])
        #expect(response.checks.map(\.status) == ["ok", "warn", "error"])
        #expect(response.checks.map(\.summary) == ["Installed", "Incomplete", "Offline"])
        #expect(response.checks.map(\.detail) == [nil, "/usr/local/bin", nil])
        #expect(Set(response.checks).count == 3)
        try expectRoundTrip(response)
    }

    @Test(arguments: ["mobile:artifacts-list", "mobile:notes-list", "mobile:cli-status", "mobile:env-doctor"])
    func macClientRetriesReadCommandsAfterAConnectionReset(_ command: String) async throws {
        let body = Data(#"{"result":{},"workspace":{"hosts":[],"stages":[],"tasks":[],"sessions":[],"bots":[],"messages":[]}}"#.utf8)
        let reset = TestPinnedConnection(.resetAfterRequest)
        let retry = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: body)]))
        let client = phase2Client { _, _, _ in reset.sent.isEmpty ? reset : retry }

        _ = try await client.command(command, requestID: "wave-read")
        #expect(reset.sent.count == 1)
        #expect(retry.sent == reset.sent)
    }

    @Test func splitPanesExposeStableIdentityDisplayAndShortcutMetadata() throws {
        let panes = SplitWorkspacePane.allCases
        #expect(panes.map(\.id) == ["terminal", "git", "preview", "artifacts"])
        #expect(panes.map(\.title) == ["终端", "Git 变更", "网页预览", "产出物"])
        #expect(panes.map(\.systemImage) == ["terminal", "arrow.triangle.branch", "globe", "doc.richtext"])
        #expect(panes.map(\.shortcutDigit) == ["1", "2", "3", "4"])
        #expect(try decode(SplitWorkspacePane.self, #""preview""#) == .preview)
        try expectRoundTrip(panes)
    }

    @Test func splitRequiresEnoughWidthInBothSizeClassesAndClampsRatio() {
        #expect(!SplitWorkspaceLayoutPrefs.shouldUseSplit(width: 599, isRegularWidth: true))
        #expect(SplitWorkspaceLayoutPrefs.shouldUseSplit(width: 600, isRegularWidth: true))
        #expect(!SplitWorkspaceLayoutPrefs.shouldUseSplit(width: 739.9, isRegularWidth: false))
        #expect(SplitWorkspaceLayoutPrefs.shouldUseSplit(width: 740, isRegularWidth: false))
        #expect(SplitWorkspaceLayoutPrefs.shouldUseSplit(width: 1024, isRegularWidth: false))
        #expect(SplitWorkspaceLayoutPrefs.minRatio == 0.34)
        #expect(SplitWorkspaceLayoutPrefs.maxRatio == 0.66)
        #expect(SplitWorkspaceLayoutPrefs.clampRatio(0.20) == 0.34)
        #expect(SplitWorkspaceLayoutPrefs.clampRatio(0.34) == 0.34)
        #expect(SplitWorkspaceLayoutPrefs.clampRatio(0.45) == 0.45)
        #expect(SplitWorkspaceLayoutPrefs.clampRatio(0.66) == 0.66)
        #expect(SplitWorkspaceLayoutPrefs.clampRatio(0.80) == 0.66)
        #expect(SplitWorkspaceLayoutPrefs.clampRatio(-.infinity) == 0.34)
        #expect(SplitWorkspaceLayoutPrefs.clampRatio(.infinity) == 0.66)
        #expect(SplitWorkspaceLayoutPrefs.clampRatio(.nan) == 0.5)
    }

    @Test func artifactMergeKeepsRemoteMetadataAndDistinctBlocksInTheSameMessage() {
        let diagram = "graph TD\n  A --> B"
        let remote = ArtifactItem(id: "server-1", kind: "mermaid", title: "Mermaid diagram", subtitle: "Mermaid",
                                  content: diagram, messageId: "msg", createdAt: 1760000000123)
        let local = LocalArtifactExtractor.extract(from: [
            entry("msg", "  ~~~Mermaid\n  graph TD\n    A --> B\n  ~~~\n\n```mermaid\nC --> D\n```"),
        ])
        let merged = LocalArtifactExtractor.merge(remote: [remote, remote], local: local)
        #expect(merged.count == 2)
        #expect(merged.first == remote)
        #expect(merged.last?.content == "C --> D")
    }

    @Test func splitPreferencesPersistRatioVisibilityAndSelectedPaneIndependently() throws {
        try withDefaults { defaults in
            #expect(SplitWorkspaceLayoutPrefs.loadRatio(defaults: defaults) == 0.5)
            #expect(SplitWorkspaceLayoutPrefs.loadRightPaneVisible(defaults: defaults))
            #expect(SplitWorkspaceLayoutPrefs.loadSelectedPane(defaults: defaults) == .terminal)

            SplitWorkspaceLayoutPrefs.saveRatio(0.80, defaults: defaults)
            SplitWorkspaceLayoutPrefs.saveRightPaneVisible(false, defaults: defaults)
            SplitWorkspaceLayoutPrefs.saveSelectedPane(.artifacts, defaults: defaults)
            #expect(SplitWorkspaceLayoutPrefs.loadRatio(defaults: defaults) == 0.66)
            #expect(!SplitWorkspaceLayoutPrefs.loadRightPaneVisible(defaults: defaults))
            #expect(SplitWorkspaceLayoutPrefs.loadSelectedPane(defaults: defaults) == .artifacts)

            SplitWorkspaceLayoutPrefs.saveRatio(0.42, defaults: defaults)
            SplitWorkspaceLayoutPrefs.saveRightPaneVisible(true, defaults: defaults)
            #expect(SplitWorkspaceLayoutPrefs.loadRatio(defaults: defaults) == 0.42)
            #expect(SplitWorkspaceLayoutPrefs.loadRightPaneVisible(defaults: defaults))
            #expect(SplitWorkspaceLayoutPrefs.loadSelectedPane(defaults: defaults) == .artifacts)
        }
    }

    @Test func splitPreferencesRecoverFromInvalidStoredValues() throws {
        try withDefaults { defaults in
            defaults.set("wide", forKey: "moshi.splitWorkspace.ratio.v1")
            defaults.set("unknown", forKey: "moshi.splitWorkspace.rightPaneVisible.v1")
            defaults.set("retired-pane", forKey: "moshi.splitWorkspace.selectedPane.v1")
            #expect(SplitWorkspaceLayoutPrefs.loadRatio(defaults: defaults) == 0.5)
            #expect(SplitWorkspaceLayoutPrefs.loadRightPaneVisible(defaults: defaults))
            #expect(SplitWorkspaceLayoutPrefs.loadSelectedPane(defaults: defaults) == .terminal)

            defaults.set(0.1, forKey: "moshi.splitWorkspace.ratio.v1")
            #expect(SplitWorkspaceLayoutPrefs.loadRatio(defaults: defaults) == 0.34)
        }
    }

    private func entry(_ id: String, _ text: String, kind: String = "assistant") -> AgentTranscriptEntry {
        AgentTranscriptEntry(["id": .string(id), "kind": .string(kind), "text": .string(text)])
    }

    private func session(
        _ id: String, hostID: String = "mac", name: String = "Shell", directory: String = "",
        state: String? = nil, agentType: String? = nil
    ) -> TerminalSession {
        TerminalSession(id: id, hostID: hostID, name: name, kind: .tmux, directory: directory, state: state, agentType: agentType)
    }

    private func withDefaults(_ body: (UserDefaults) throws -> Void) throws {
        let suite = "MoshiCoreTests.WaveCD.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        try body(defaults)
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    private func expectRoundTrip<T: Codable & Equatable>(_ value: T) throws {
        let data = try JSONEncoder().encode(value)
        #expect(try JSONDecoder().decode(T.self, from: data) == value)
    }
}

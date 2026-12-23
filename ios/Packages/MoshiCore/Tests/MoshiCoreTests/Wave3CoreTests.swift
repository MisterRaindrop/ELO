import Foundation
import Testing
import MoshiCore

struct Wave3CoreTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    @Test func citationsKeepSourceOrderAndDeduplicateEquivalentReferences() {
        let citations = FileCitationParser.extract(from: """
            See `src/main/foo.ts:42`, ios/Moshi/Features/HomeView.swift:12-30 and README.md:5.
            Also file:///path/to/foo.swift#L10-L20, then ./src/main/foo.ts#L42 and src/main/foo.ts:43:2.
            The Markdown link [same range](file:///path/to/foo.swift#L10-L20) and
            file:///My%20Files/设计.swift#L3. See `My Files/RemoteGitView.swift:42-88`.
            """)
        #expect(citations.map(\.path) == [
            "src/main/foo.ts", "ios/Moshi/Features/HomeView.swift", "README.md", "/path/to/foo.swift",
            "src/main/foo.ts", "/My Files/设计.swift", "My Files/RemoteGitView.swift",
        ])
        #expect(citations.map(\.displayLabel) == [
            "foo.ts:42", "HomeView.swift:12-30", "README.md:5", "foo.swift:10-20",
            "foo.ts:43", "设计.swift:3", "RemoteGitView.swift:42-88",
        ])
        #expect(citations.map(\.startLine) == [42, 12, 5, 10, 43, 3, 42])
        #expect(citations.map(\.endLine) == [nil, 30, nil, 20, nil, nil, 88])
        #expect(citations.first?.rawText == "src/main/foo.ts:42")
        #expect(Set(citations.map(\.id)).count == citations.count)
    }

    @Test func citationsIgnoreWebAddressesAndMalformedLocations() {
        let citations = FileCitationParser.extract(from: """
            https://example.com/src/foo.ts:54
            <HTTP://example.com/README.md#L5>
            [remote](https://[::1]/file.swift:1?file=src/main.swift:22)
            https://example.com/(nested.swift:2) www@example.com:5
            `https://example.com/foo.swift:4` time 12:30 version 0.8.1.
            disallow.swift:0 backwards.swift:12-4 overflow.swift:92233720368547758089
            file://other-host/path/to/foo.swift#L10
            """)
        #expect(citations.isEmpty)
        #expect(FileCitationParser.extract(from: "See `A.swift:3, B.swift:4` and Makefile.").map(\.displayLabel)
                == ["A.swift:3", "B.swift:4", "Makefile"])
        let withoutLine = FileCitationParser.extract(from: "docs/guide.md")
        #expect(withoutLine.map(\.displayLabel) == ["guide.md"])
        #expect(withoutLine.first?.startLine == nil)
    }

    @Test func citationsPreferAbsoluteAndRelativePathsInTheFirstLabelSlot() {
        let citations = FileCitationParser.extract(from: """
            orcSplit.cpp:181-196, orcReadParser.cpp:188, and other.swift:3.
            See `src/orcSplit.cpp:181-196`, `/repo/orcReadParser.cpp:188`, and orcReadParser.cpp:188.
            Also [orcReadParser.cpp:188](file:///repo/orcReadParser.cpp#L188) and another/orcSplit.cpp:181-196.
            See OrcSplit.cpp:181-196, orcSplit.cpp:181, and orcReadParser.cpp:189.
            """)
        #expect(citations.map(\.path) == [
            "src/orcSplit.cpp", "/repo/orcReadParser.cpp", "other.swift", "another/orcSplit.cpp",
            "OrcSplit.cpp", "orcSplit.cpp", "orcReadParser.cpp",
        ])
        #expect(citations.map(\.displayLabel) == [
            "orcSplit.cpp:181-196", "orcReadParser.cpp:188", "other.swift:3", "orcSplit.cpp:181-196",
            "OrcSplit.cpp:181-196", "orcSplit.cpp:181", "orcReadParser.cpp:189",
        ])
    }

    @Test func citationMarkdownDestinationCanReplaceMatchingRelativeAndBarePaths() {
        let citations = FileCitationParser.extract(from: """
            `src/orcSplit.cpp:181-196` followed by notes.md and orcSplit.cpp:181-196.
            [orcSplit.cpp:181-196](file:///absolute/src/orcSplit.cpp#L181-L196) and /other/orcSplit.cpp:181-196.
            """)
        #expect(citations.map(\.path) == ["/absolute/src/orcSplit.cpp", "notes.md", "/other/orcSplit.cpp"])
        #expect(citations.first?.rawText == "file:///absolute/src/orcSplit.cpp#L181-L196")
    }

    @Test func citationsDeduplicatePathsOnlyAtTheSameLocation() {
        let citations = FileCitationParser.extract(from: """
            a/Models.swift:10, b/Models.swift:10, and /repo/aa/Models.swift:10.
            ./a/Models.swift:10:2, /repo/a/Models.swift:10:3, /repo/a/Models.swift:10:2.
            """)
        #expect(citations.map(\.rawText) == [
            "a/Models.swift:10", "b/Models.swift:10", "/repo/aa/Models.swift:10",
            "/repo/a/Models.swift:10:2", "/repo/a/Models.swift:10:3",
        ])
        #expect(Set(citations.map(\.id)).count == citations.count)
    }

    @Test func snippetDefaultsMatchingAndCustomPersistence() throws {
        let (name, defaults) = try isolatedDefaults()
        defer { defaults.removePersistentDomain(forName: name) }
        let builtIns = PromptSnippetStore.allSnippets(defaults: defaults)
        #expect(builtIns.map(\.trigger) == ["test", "review", "commit", "explain", "fix", "ui"])
        #expect(builtIns.allSatisfy { $0.isBuiltIn && !$0.title.isEmpty && !$0.body.isEmpty })
        let custom = PromptSnippet(id: "logs", trigger: " /logs ", title: "汇总终端日志", body: "列出错误和时间")
        let duplicate = PromptSnippet(id: "logs", trigger: "other", title: "重复", body: "重复")
        PromptSnippetStore.saveCustom(builtIns + [custom, duplicate], to: defaults)
        let reopened = try #require(UserDefaults(suiteName: name))
        #expect(PromptSnippetStore.loadCustom(from: reopened) == [custom])
        let all = PromptSnippetStore.allSnippets(defaults: reopened)
        #expect(all == builtIns + [custom])
        #expect(PromptSnippetStore.matching(query: " /REv ", in: all).map(\.trigger) == ["review"])
        #expect(PromptSnippetStore.matching(query: "终端日志", in: all) == [custom])
        #expect(PromptSnippetStore.matching(query: "/", in: all) == all)
        #expect(PromptSnippetStore.matching(query: "missing", in: all).isEmpty)
        let legacy = Data(#"{"id":"old","trigger":"/hello","title":"旧提示","body":"hello"}"#.utf8)
        let decoded = try JSONDecoder().decode(PromptSnippet.self, from: legacy)
        #expect(decoded.trigger == "hello")
        #expect(!decoded.isBuiltIn)
        PromptSnippetStore.saveCustom([], to: reopened)
        #expect(PromptSnippetStore.allSnippets(defaults: defaults) == builtIns)
    }

    @Test func clipboardFoldingDetectsThresholdsAndContentKinds() {
        let stack = (["Traceback (most recent call last):"] + (1...17).map { "  File \"main.py\", line \($0)" })
            .joined(separator: "\r\n") + "\r\n"
        #expect(ClipboardContextDetector.shouldOfferFold(text: stack))
        #expect(ClipboardContextDetector.makeAttachment(from: stack).title == "错误堆栈 (18 行)")
        let code = (1...12).map { "let value\($0) = \($0)" }.joined(separator: "\n")
        #expect(ClipboardContextDetector.shouldOfferFold(text: code))
        #expect(ClipboardContextDetector.makeAttachment(from: code).title == "代码片段 (12 行)")
        let lineAtLimit = "ERROR " + String(repeating: "a", count: 314)
        #expect(!ClipboardContextDetector.shouldOfferFold(text: String(lineAtLimit.dropLast())))
        #expect(ClipboardContextDetector.shouldOfferFold(text: lineAtLimit))
        #expect(ClipboardContextDetector.makeAttachment(from: lineAtLimit).title == "日志片段 (1 行)")
        #expect(!ClipboardContextDetector.shouldOfferFold(text: String(repeating: "文字", count: 200)))
        #expect(!ClipboardContextDetector.shouldOfferFold(text: "短说明\n另外一行"))
        #expect(!ClipboardContextDetector.shouldOfferFold(text: String(repeating: "\n", count: 12)))
        let lines = (1...6).map { "段落 \($0)" }.joined(separator: "\n")
        #expect(ClipboardContextDetector.shouldOfferFold(text: lines))
        #expect(ClipboardContextDetector.makeAttachment(from: lines).title == "剪贴板片段 (6 行)")
    }

    @Test func composingContextPreservesContentAndProtectsNestedFences() {
        let file = ComposerContextAttachment(id: "file", kind: .file, title: "Test.swift", path: "/tmp/Test.swift")
        #expect(file.formattedPromptBlock() == "@/tmp/Test.swift")
        let snippet = ComposerContextAttachment(
            id: "clip", kind: .clipboardSnippet, title: "终端日志", content: "head\n```swift\nlet value = 1\n```\n"
        )
        let expected = "终端日志\n````\nhead\n```swift\nlet value = 1\n```\n````"
        #expect(snippet.formattedPromptBlock() == expected)
        #expect(ClipboardContextDetector.composeMessage(userText: "请检查", attachments: [file, snippet])
                == "请检查\n\n@/tmp/Test.swift\n\n" + expected)
        #expect(ClipboardContextDetector.composeMessage(userText: " \n", attachments: [snippet]) == expected)
        #expect(ClipboardContextDetector.composeMessage(userText: "  保留缩进", attachments: []) == "  保留缩进")
        #expect(ClipboardContextDetector.composeMessage(userText: "", attachments: []).isEmpty)
    }

    @Test func archivesPersistAndRemainSeparateFromTriageDismissals() throws {
        let (name, defaults) = try isolatedDefaults()
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set(["legacy", "legacy"], forKey: "moshi.archivedSessionIDs.v1")
        #expect(SessionArchiveStore.archivedIDs(defaults: defaults) == ["legacy"])
        #expect(SessionArchiveStore.setArchived(true, sessionID: "s1", defaults: defaults) == ["legacy", "s1"])
        #expect(SessionArchiveStore.setArchived(true, sessionID: "s1", defaults: defaults) == ["legacy", "s1"])
        let reopened = try #require(UserDefaults(suiteName: name))
        #expect(SessionArchiveStore.isArchived("s1", defaults: reopened))
        #expect(SessionArchiveStore.setArchived(false, sessionID: "legacy", defaults: reopened) == ["s1"])
        #expect(TriageDismissalStore.load(defaults: reopened).isEmpty)
        #expect(TriageDismissalStore.dismiss("approval:s1", defaults: reopened) == ["approval:s1"])
        #expect(TriageDismissalStore.dismiss("approval:s1", defaults: reopened) == ["approval:s1"])
        #expect(TriageDismissalStore.load(defaults: defaults) == ["approval:s1"])
        TriageDismissalStore.clearAll(defaults: reopened)
        #expect(TriageDismissalStore.load(defaults: defaults).isEmpty)
        #expect(SessionArchiveStore.archivedIDs(defaults: defaults) == ["s1"])
    }

    @Test func concurrentArchiveAndDismissalUpdatesKeepEveryID() throws {
        let (name, defaults) = try isolatedDefaults()
        defer { defaults.removePersistentDomain(forName: name) }
        DispatchQueue.concurrentPerform(iterations: 20) { index in
            guard let writer = UserDefaults(suiteName: name) else { return }
            SessionArchiveStore.setArchived(true, sessionID: "session-\(index)", defaults: writer)
            TriageDismissalStore.dismiss("approval:session-\(index)", defaults: writer)
        }
        #expect(SessionArchiveStore.archivedIDs(defaults: defaults) == Set((0..<20).map { "session-\($0)" }))
        #expect(TriageDismissalStore.load(defaults: defaults) == Set((0..<20).map { "approval:session-\($0)" }))
    }

    @Test func triageSortsCategoriesAndRecencyAndSkipsNonActionableSessions() throws {
        let recent = now.addingTimeInterval(-60)
        let sessions = try [
            session("old-wait", state: "waiting_permission", date: now.addingTimeInterval(-120)),
            session("review-done", state: "completed", date: recent, preview: "增加了连接失败重试"),
            session("error", state: "failed", preview: "构建失败"),
            session("waiting", state: "waiting", date: recent, attention: "plan"),
            session("stale", state: "idle", date: now.addingTimeInterval(-90_000), preview: "修复连接"),
            session("no-summary", state: "idle", date: now, preview: "  已完成。 "),
            session("no-date", state: "completed", preview: "修复了导入"),
            session("future", state: "done", date: now.addingTimeInterval(10), preview: "升级依赖"),
            session("missing-preview", state: "idle", date: recent, label: "Updated the login validation"),
            session("working", state: "running", date: now, preview: "正在构建"),
            session("archived", state: "error", date: now),
            session("dismissed", state: "waiting", date: now),
        ]
        let prA = TriagePRInput(number: 12, title: "Improve import", branch: "fix/import", workspaceName: "repo", hostID: "a")
        let prB = TriagePRInput(number: 12, title: "Build", branch: "fix/build", workspaceName: "repo", hostID: "b", updatedAt: now)
        let duplicate = TriagePRInput(number: 12, title: "Older title", branch: "fix/build", workspaceName: "repo", hostID: "b", updatedAt: recent)
        let items = TriageEngine.build(
            sessions: sessions, openPRs: [prA, duplicate, prB],
            dismissedIDs: ["approval:dismissed"], archivedSessionIDs: ["archived"], now: now
        )
        #expect(items.map(\.category) == [.approval, .approval, .error, .readyForReview, .readyForReview, .openPR, .openPR])
        #expect(items.compactMap(\.sessionID) == ["waiting", "old-wait", "error", "missing-preview", "review-done"])
        #expect(items.first?.actionHint == "等确认")
        #expect(items.first?.workspaceName == "repo")
        #expect(items.first(where: { $0.category == .error })?.timestamp == nil)
        #expect(items.suffix(2).map(\.title) == ["#12 Build", "#12 Improve import"])
        #expect(Set(items.map(\.id)).count == items.count)
        #expect(TriageCategory.allCases.map(\.priority) == [0, 1, 2, 3])
        #expect(TriageCategory.allCases.allSatisfy { !$0.title.isEmpty && !$0.symbolName.isEmpty })
    }

    @Test func timelineUsesUserTurnsAndExtractsPathsFromToolsAndAssistant() throws {
        let patch = (["*** Begin Patch", "*** Update File: src/foo.swift"]
            + Array(repeating: "+line", count: 410)
            + ["*** Add File: docs/second file.md", "*** Move to: docs/final.md", "*** End Patch"]).joined(separator: "\n")
        let patchInput = try encode(["command": ["apply_patch", patch]])
        let events: [JSONValue] = [
            ["id": "orphan", "kind": "assistant", "text": "Another turn: orphan.swift:1"],
            ["id": "u1", "kind": "user", "text": "  检查 这个\n文件  "],
            ["id": "a1", "kind": "assistant", "text": "Reading ./src/foo.swift:3"],
            ["id": "t1", "kind": "tool", "name": "Read", "text": #"{"file_path":"src/foo.swift","content":"ignored.swift:10"}"#],
            ["id": "t2", "kind": "tool", "name": "exec_command", "text": .string(patchInput), "callID": "t2"],
            ["id": "r1", "kind": "result", "callID": "t2", "text": "unrelated.swift:30"],
            ["id": "t3", "kind": "tool", "name": "exec_command", "text": #"{"cmd":"git diff -- src/foo.swift src/new.swift","workdir":"/work/repo"}"#],
            ["id": "search", "kind": "tool", "name": "Glob", "text": #"{"path":"/work/repo","pattern":"**/*.swift"}"#],
            ["id": "a2", "kind": "assistant", "text": "Changed docs/final.md:2 and added README.md:5."],
            ["id": "empty", "kind": "assistant", "text": " \n "],
            ["id": "u2", "kind": "user", "text": "Next"],
            ["id": "t4", "kind": "tool", "name": "ReadFiles", "text": #"{"paths":["/tmp/path with spaces/BUILD",{"path":"./src/next.swift"}]}"#],
            ["id": "u3", "kind": "user", "text": "Pending"],
        ]
        var transcript = AgentTranscript()
        try transcript.apply(["available": true, "identity": "one", "cursor": "tail", "events": .array(events)])
        let timeline = SessionTimelineBuilder.build(transcript: transcript, timestampsByMessageID: ["u1": now])
        #expect(timeline.map(\.turnIndex) == [1, 2, 3])
        #expect(timeline.map(\.id) == ["u1", "u2", "u3"])
        #expect(timeline.map(\.messageID) == timeline.map(\.id))
        #expect(timeline.map(\.promptSummary) == ["检查 这个 文件", "Next", "Pending"])
        #expect(timeline.map(\.assistantSummary) == ["Changed docs/final.md:2 and added README.md:5.", nil, nil])
        #expect(timeline.map(\.toolCount) == [4, 1, 0])
        #expect(timeline.map(\.touchedFiles) == [
            ["src/foo.swift", "docs/second file.md", "docs/final.md", "src/new.swift", "README.md"],
            ["/tmp/path with spaces/BUILD", "src/next.swift"], [],
        ])
        #expect(timeline.map(\.timestamp) == [now, nil, nil])
        #expect(SessionTimelineBuilder.build(entries: []).isEmpty)
        #expect(SessionTimelineBuilder.build(entries: [AgentTranscriptEntry(events[0])]).isEmpty)
    }

    @Test func usageAppliesLocalDayBoundariesAndRanksRealSnapshotFields() throws {
        let start = Calendar.current.startOfDay(for: now)
        let sessions = try [
            session("w", state: "working", agent: " Codex ", date: now),
            session("a", state: "waiting", agent: "claude", date: now, attention: "permission", fractional: true),
            session("d", state: "done", agent: "codex", date: start),
            session("y", state: "completed", agent: "claude", date: start.addingTimeInterval(-1)),
            session("future", state: "done", agent: "codex", date: now.addingTimeInterval(30)),
            session("terminal", state: nil, agent: nil, directory: "~", lastActivity: "invalid-date"),
            session("offline", state: "unavailable", agent: "codex"),
        ]
        let summary = SessionUsageStatsBuilder.build(sessions: sessions, now: now)
        #expect(summary.totalSessions == 7)
        #expect(summary.activeSessions == 2)
        #expect(summary.waitingApprovalCount == 1)
        #expect(summary.completedTodayCount == 1)
        #expect(summary.byAgent.map(\.agentKind) == ["codex", "claude", "terminal"])
        #expect(summary.byAgent.map(\.sessionCount) == [4, 2, 1])
        #expect(summary.byAgent.map(\.activeCount) == [1, 1, 0])
        #expect(summary.byAgent.map(\.turnEstimate) == [3, 2, 0])
        #expect(summary.topSessions.map(\.id) == ["future", "a", "w", "d", "y", "offline", "terminal"])
        let waiting = try #require(summary.topSessions.first(where: { $0.id == "a" }))
        #expect(waiting.workspaceName == "repo")
        #expect(waiting.statusLabel == "等批准")
        #expect(waiting.estimatedMinutes == 5)
        #expect(waiting.updatedAt == now)
        #expect(summary.topSessions.last?.updatedAt == nil)
        #expect(summary.topSessions.last?.estimatedMinutes == 0)
        let empty = SessionUsageStatsBuilder.build(sessions: [], now: now)
        #expect(empty.totalSessions == 0 && empty.byAgent.isEmpty && empty.topSessions.isEmpty)
    }

    @Test func usageDistinguishesQuestionsAndSignInFromApprovalRequests() throws {
        let sessions = try [
            session("question", state: "waiting", attention: "question"),
            session("sign-in", state: "waiting", programKind: "auth"),
            session("plan", state: "waiting", attention: "plan"),
            session("legacy", state: "waiting_permission"),
        ]
        let summary = SessionUsageStatsBuilder.build(sessions: sessions, now: now)
        #expect(summary.activeSessions == 4)
        #expect(summary.waitingApprovalCount == 2)
        #expect(Set(summary.topSessions.map(\.statusLabel)) == ["等批准", "等确认", "等登录", "等回答"])
    }

    @Test func quickCommandsPreservePayloadAndNewlinePreferenceAcrossDefaults() throws {
        let (name, defaults) = try isolatedDefaults()
        defer { defaults.removePersistentDomain(forName: name) }
        let presets = TerminalQuickCommandStore.allCommands(defaults: defaults)
        #expect(presets.map(\.command) == ["git status", "git diff --stat", "npm test", "swift test", "ls -la", "clear"])
        #expect(presets.allSatisfy { $0.isBuiltIn && $0.appendNewline && !$0.label.isEmpty })
        let custom = TerminalQuickCommand(id: "tail", label: "日志", command: "tail -n 50 'my file.log'", appendNewline: false)
        let blank = TerminalQuickCommand(id: "blank", label: "Empty", command: " \n ")
        TerminalQuickCommandStore.saveCustom(presets + [custom, blank, custom], to: defaults)
        let reopened = try #require(UserDefaults(suiteName: name))
        #expect(TerminalQuickCommandStore.loadCustom(from: reopened) == [custom])
        #expect(TerminalQuickCommandStore.allCommands(defaults: reopened) == presets + [custom])
        TerminalQuickCommandStore.saveCustom([], to: reopened)
        #expect(TerminalQuickCommandStore.loadCustom(from: defaults).isEmpty)
    }

    @Test func terminalCopyLinesStripEscapesAndKeepRecentIndentation() {
        let esc = "\u{001B}"
        let bell = "\u{0007}"
        let text = "old\n\(esc)[31mred\(esc)[0m  \r\n\t\n"
            + "\(esc)]0;window title\(bell)\(esc)[2K  indent\t\n"
            + "\(esc)]8;;https://example.com\(esc)\\link\(esc)]8;;\(esc)\\\n"
            + "\(esc)Ppayload\(esc)\\\(esc)[1 q\u{009B}32m最后一行\u{009B}0m \n\(esc)[0m\n"
        #expect(TerminalLineSplitter.extractCopyableLines(from: text) == ["old", "red", "  indent", "link", "最后一行"])
        #expect(TerminalLineSplitter.extractCopyableLines(from: text, maxLines: 2) == ["link", "最后一行"])
        #expect(TerminalLineSplitter.extractCopyableLines(from: text, maxLines: 0).isEmpty)
        #expect(TerminalLineSplitter.extractCopyableLines(from: text, maxLines: -1).isEmpty)
        #expect(TerminalLineSplitter.extractCopyableLines(from: "\(esc)[0m  \n\t").isEmpty)
        let large = (0..<250).map(String.init).joined(separator: "\n")
        #expect(TerminalLineSplitter.extractCopyableLines(from: large) == (50..<250).map(String.init))
    }

    private func isolatedDefaults() throws -> (String, UserDefaults) {
        let name = "MoshiCore.Wave3.\(UUID().uuidString)"
        return (name, try #require(UserDefaults(suiteName: name)))
    }

    private func session(
        _ id: String, state: String?, agent: String? = "codex", date: Date? = nil, preview: String? = nil,
        attention: String? = nil, label: String? = nil, programKind: String? = nil, directory: String = "/work/repo",
        fractional: Bool = false, lastActivity: String? = nil
    ) throws -> AgentSession {
        var values = ["id": id, "hostID": "mac", "name": id, "kind": "tmux", "directory": directory]
        values["state"] = state
        values["agentType"] = agent
        values["lastActivityAt"] = lastActivity ?? date?.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: fractional))
        values["preview"] = preview
        values["attentionType"] = attention
        values["programStatusLabel"] = label
        values["programStatusKind"] = programKind
        return try JSONDecoder().decode(AgentSession.self, from: JSONEncoder().encode(values))
    }

    private func encode<Value: Encodable>(_ value: Value) throws -> String {
        String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
    }
}

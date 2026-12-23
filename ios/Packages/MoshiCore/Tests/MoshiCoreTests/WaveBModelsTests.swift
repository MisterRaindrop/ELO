import Foundation
import Testing
@testable import MoshiCore

struct WaveBModelsTests {
    @Test func globalSearchRanksExactPrefixWordAndSubstringMatches() {
        let snapshot = workspace(sessions: [
            session("substring", name: "Prereview"),
            session("word", name: "Prereview and review"),
            session("prefix", name: "Review changes"),
            session("exact", name: "REVIEW"),
            session("unrelated", name: "Build"),
        ])

        let hits = LocalGlobalSearchEngine.search(query: " \tReViEw\n", snapshot: snapshot)
        #expect(hits.map(\.sessionId) == ["exact", "prefix", "word", "substring"])
        #expect(zip(hits, hits.dropFirst()).allSatisfy { left, right in left.score > right.score })
        #expect(hits.allSatisfy { $0.kind == "session" })
        #expect(LocalGlobalSearchEngine.search(query: "review", snapshot: snapshot, limit: 2) == Array(hits.prefix(2)))
    }

    @Test func globalSearchMatchesSessionMetadataAndReturnsNavigationFields() throws {
        var target = session("target", name: "修复索引", hostID: "mac", directory: "/代码/数据库", agentType: "Codex")
        target.preview = "调查查询计划"
        target.lastActivityAt = "2026-12-12T09:00:00Z"
        let host = MoshiCore.Host(id: "mac", name: "Studio Mac", address: "studio", username: "dev", port: 22, online: true)
        let snapshot = workspace(sessions: [target], hosts: [host])

        for query in ["数据库", "CoDeX", "Studio", "修复索引"] {
            let hit = try #require(LocalGlobalSearchEngine.search(query: query, snapshot: snapshot)
                .first { $0.kind == "session" })
            #expect(hit.id == "session:target")
            #expect(hit.title == target.name)
            #expect(hit.subtitle == "Studio Mac · /代码/数据库 · Codex")
            #expect(hit.sessionId == target.id)
            #expect(hit.hostId == host.id)
            #expect(hit.directory == target.directory)
            #expect(hit.agentType == target.agentType)
            #expect(hit.snippet == target.preview)
            #expect(hit.updatedAt == target.lastActivityAt)
            #expect(hit.messageId == nil)
        }
    }

    @Test func globalSearchDeduplicatesProjectsByHostAndFullDirectory() {
        let sessions = [
            session("one", name: "First", hostID: "mac", directory: "/repo/Moshi"),
            session("two", name: "Second", hostID: "mac", directory: "/repo/Moshi"),
            session("three", name: "Third", hostID: "linux", directory: "/repo/Moshi"),
            session("four", name: "Fourth", hostID: "mac", directory: "/other/Moshi"),
        ]
        let projects = LocalGlobalSearchEngine.search(query: "moshi", snapshot: workspace(sessions: sessions))
            .filter { $0.kind == "project" }

        #expect(projects.count == 3)
        #expect(Set(projects.map(\.id)).count == 3)
        #expect(projects.allSatisfy { $0.title == "Moshi" && $0.sessionId == nil })
        let matchingHosts = projects.filter { $0.directory == "/repo/Moshi" }.map(\.hostId)
        let matchingDirectories = projects.filter { $0.hostId == "mac" }.map(\.directory)
        #expect(matchingHosts == ["linux", "mac"])
        #expect(matchingDirectories == ["/other/Moshi", "/repo/Moshi"])
    }

    @Test func globalSearchUsesMacProjectIDsForMerge() throws {
        let directory = #"/repo/含"引号""#
        let snapshot = workspace(sessions: [session("s", name: "Build", directory: directory)])
        let local = LocalGlobalSearchEngine.search(query: "引号", snapshot: snapshot)
        let project = try #require(local.first { $0.kind == "project" })
        let remote = GlobalSearchHit(
            id: #"project:["mac","/repo/含\"引号\""]"#, kind: "project", title: "Remote project",
            subtitle: "Studio Mac", hostId: "mac", directory: directory, score: 80
        )

        #expect(project.id == remote.id)
        #expect(LocalGlobalSearchEngine.merge(local: local, remote: [remote]).filter { $0.kind == "project" } == [remote])
    }

    @Test func globalSearchHandlesBlankQueriesMissingHostsAndLimits() {
        let host = MoshiCore.Host(id: "host", name: "Studio", address: "studio", username: "dev", port: 22, online: true)
        let sessions = (0..<35).map { session("s\($0)", name: "Searchable", hostID: host.id, directory: " \t") }
        let snapshot = workspace(sessions: sessions, hosts: [host])
        #expect(LocalGlobalSearchEngine.search(query: " \n\t", snapshot: snapshot).isEmpty)
        #expect(LocalGlobalSearchEngine.search(query: "missing", snapshot: snapshot).isEmpty)
        #expect(LocalGlobalSearchEngine.search(query: "studio", snapshot: snapshot, limit: 0).isEmpty)
        #expect(LocalGlobalSearchEngine.search(query: "studio", snapshot: snapshot, limit: -1).isEmpty)
        let hits = LocalGlobalSearchEngine.search(query: "studio", snapshot: snapshot)
        #expect(hits.count == 25)
        #expect(hits.allSatisfy { $0.kind == "session" })
        #expect(hits.map(\.id) == hits.map(\.id).sorted())

        let missingHost = workspace(sessions: [session("offline", name: "Searchable", hostID: "unknown")])
        #expect(LocalGlobalSearchEngine.search(query: "searchable", snapshot: missingHost).first?.hostId == "unknown")
    }

    @Test func globalSearchMergeUsesRemoteMetadataAndPreservesMessageHits() {
        let local = GlobalSearchHit(id: "session:s", kind: "session", title: "Local name", subtitle: "Mac", score: 100)
        let remote = GlobalSearchHit(
            id: "session:s", kind: "session", title: "Remote name", subtitle: "Remote Mac",
            snippet: "Transcript match", sessionId: "s", hostId: "mac", score: 40
        )
        let message = GlobalSearchHit(
            id: "message:m", kind: "message", title: "Remote name", subtitle: "Transcript",
            snippet: "Exact match", sessionId: "s", messageId: "m", score: 90
        )
        let command = GlobalSearchHit(id: "command:open", kind: "command", title: "Open", subtitle: "", score: 50)
        let project = GlobalSearchHit(id: #"project:["mac","/repo"]"#, kind: "project", title: "Repo", subtitle: "Mac", score: 30)
        let weakerRemote = GlobalSearchHit(id: remote.id, kind: "session", title: "Old name", subtitle: "", score: 10)

        let localHits = [local, project, project]
        let remoteHits = [remote, command, message, weakerRemote]
        #expect(LocalGlobalSearchEngine.merge(local: localHits, remote: remoteHits) == [message, command, remote, project])
        #expect(LocalGlobalSearchEngine.merge(local: localHits, remote: remoteHits, limit: 2) == [message, command])
        #expect(LocalGlobalSearchEngine.merge(local: localHits, remote: remoteHits, limit: -1).isEmpty)
    }

    @Test func globalSearchMergeAppliesDefaultLimitAndBreaksScoreTiesByID() {
        let hits = (0..<35).map {
            GlobalSearchHit(id: "message:\($0)", kind: "message", title: "Result", subtitle: "", score: 25)
        }
        let merged = LocalGlobalSearchEngine.merge(local: [], remote: Array(hits.reversed()))
        #expect(merged.count == 30)
        #expect(merged.map(\.id) == Array(hits.map(\.id).sorted().prefix(30)))
    }

    @Test func globalSearchResponseDecodesWireKeysAndOptionalMetadata() throws {
        let response = try decode(GlobalSearchResponse.self, #"""
            {"query":"修复","hits":[
                {"id":"message:m","kind":"message","title":"索引","subtitle":"Studio","snippet":"修复完成",
                 "sessionId":"s","messageId":"m","hostId":"mac","directory":"/仓库","agentType":"codex",
                 "updatedAt":"2026-12-12T09:00:00Z","score":42.5},
                {"id":"command:open","kind":"command","title":"Open","subtitle":"","score":10}
            ]}
            """#)
        let message = GlobalSearchHit(
            id: "message:m", kind: "message", title: "索引", subtitle: "Studio", snippet: "修复完成",
            sessionId: "s", messageId: "m", hostId: "mac", directory: "/仓库", agentType: "codex",
            updatedAt: "2026-12-12T09:00:00Z", score: 42.5
        )
        let command = GlobalSearchHit(id: "command:open", kind: "command", title: "Open", subtitle: "", score: 10)
        #expect(response.query == "修复")
        #expect(response.hits == [message, command])
        #expect(Set(response.hits) == [message, command])
        try expectRoundTrip(response)
    }

    @Test func threadQueryRecognizesOnlyTheTrailingToken() {
        #expect(ThreadLinkHelper.activeThreadQuery(in: "#") == "")
        #expect(ThreadLinkHelper.activeThreadQuery(in: "#Review") == "Review")
        #expect(ThreadLinkHelper.activeThreadQuery(in: "参考\n\t#数据库") == "数据库")
        #expect(ThreadLinkHelper.activeThreadQuery(in: "前文　#甲 #乙") == "乙")
        #expect(ThreadLinkHelper.activeThreadQuery(in: "参考 ##会话") == "#会话")

        for draft in ["", "普通文字", "foo#bar", "#bar more", "#bar ", "#bar\n", "# 标题", "##", "##标题", "前文\r\n  ###标题", "## 标题"] {
            #expect(ThreadLinkHelper.activeThreadQuery(in: draft) == nil, "Unexpected query in \(draft.debugDescription)")
        }
    }

    @Test func removingThreadTokenPreservesTheRestOfTheDraft() {
        #expect(ThreadLinkHelper.removeTrailingThreadToken(from: "#") == "")
        #expect(ThreadLinkHelper.removeTrailingThreadToken(from: "  参考 #早先，再看\t #数据库") == "  参考 #早先，再看")
        #expect(ThreadLinkHelper.removeTrailingThreadToken(from: "参考  \r\n\t#数据库") == "参考  \r\n")
        for draft in ["  参考  ", "参考 #数据库 ", "前文\n  ##标题", "foo#bar"] {
            #expect(ThreadLinkHelper.removeTrailingThreadToken(from: draft) == draft)
        }
    }

    @Test func threadMatchingRanksByRelevanceAndExcludesTheCurrentSession() {
        let sessions = [
            session("current", name: "Review"),
            session("word", name: "Design Review", lastActivityAt: "2026-12-12T09:00:00Z"),
            session("prefix", name: "Review shell", lastActivityAt: "2026-12-12T08:00:00Z"),
            session("directory", name: "Work", directory: "/src/review", lastActivityAt: "2026-12-12T07:00:00Z"),
            session("unrelated", name: "Build"),
        ]
        let matches = ThreadLinkHelper.matchingSessions(query: "  ReViEw ", sessions: sessions, excludingSessionID: "current")
        #expect(matches.map(\.id) == ["prefix", "word", "directory"])
        #expect(ThreadLinkHelper.matchingSessions(query: "unknown", sessions: sessions, excludingSessionID: "current").isEmpty)
        #expect(ThreadLinkHelper.matchingSessions(query: "review", sessions: sessions, excludingSessionID: "current", limit: 0).isEmpty)
    }

    @Test func bareThreadTokenListsRecentSessionsUsingParsedDates() {
        let sessions = [
            session("older", name: "Older", lastActivityAt: "2026-12-12T15:30:00+08:00"),
            session("recent", name: "Recent", lastActivityAt: "2026-12-12T08:00:00.500Z"),
            session("middle", name: "Middle", lastActivityAt: "2026-12-12T08:00:00Z"),
            session("undated", name: "Undated"),
            session("current", name: "Current", lastActivityAt: "2026-12-12T09:00:00Z"),
        ]
        let matches = ThreadLinkHelper.matchingSessions(query: "", sessions: sessions, excludingSessionID: "current")
        #expect(matches.map(\.id) == ["recent", "middle", "older", "undated"])
        #expect(ThreadLinkHelper.matchingSessions(query: "", sessions: sessions, excludingSessionID: "current", limit: 2)
            .map(\.id) == ["recent", "middle"])

        let many = (0..<12).map { session("s\($0)", name: "Session") }
        #expect(ThreadLinkHelper.matchingSessions(query: "", sessions: many, excludingSessionID: "s0").count == 8)
    }

    @Test func threadSummaryDecodesAndBuildsAComposerAttachment() throws {
        let summary = try decode(ThreadSummaryResponse.self, #"""
            {"sessionId":"source","sessionName":"索引修复","directory":"/repo/数据库","branch":"fix/index",
             "summary":"已定位慢查询\n已调整索引","changedFiles":["Sources/入口.swift","Tests/IndexTests.swift"],
             "latestConclusion":"还需验证写入开销"}
            """#)
        let attachment = ThreadLinkHelper.makeAttachment(from: summary)

        #expect(summary.sessionId == "source")
        #expect(attachment.kind == .clipboardSnippet)
        #expect(attachment.title == "#索引修复")
        #expect(attachment.subtitle == "fix/index")
        #expect(attachment.path == "/repo/数据库")
        #expect(attachment.content.contains("目录：/repo/数据库"))
        #expect(attachment.content.contains("分支：fix/index"))
        #expect(attachment.content.contains("摘要\n已定位慢查询\n已调整索引"))
        #expect(attachment.content.contains("变更文件\n- Sources/入口.swift\n- Tests/IndexTests.swift"))
        #expect(attachment.content.contains("最新结论\n还需验证写入开销"))
        #expect(attachment.formattedPromptBlock().hasPrefix("#索引修复\n```\n"))
        try expectRoundTrip(summary)
    }

    @Test func threadAttachmentSupportsMissingBranchAndEmptyChangedFiles() {
        let summary = ThreadSummaryResponse(
            sessionId: "source", sessionName: "Review", directory: "/repo", branch: "",
            summary: "Reviewed", changedFiles: [], latestConclusion: "Ready"
        )
        let attachment = ThreadLinkHelper.makeAttachment(from: summary)
        #expect(attachment.subtitle == nil)
        #expect(attachment.content.contains("变更文件\n(无)"))
        #expect(attachment.content.contains("最新结论\nReady"))
    }

    @Test func handoffResponseDecodesAllFields() throws {
        let handoff = try decode(SessionHandoffResponse.self, #"""
            {"sessionId":"new","sourceSessionId":"old","summary":"审查完成","prompt":"继续验证\n保留现有记录"}
            """#)
        #expect(handoff.sessionId == "new")
        #expect(handoff.sourceSessionId == "old")
        #expect(handoff.summary == "审查完成")
        #expect(handoff.prompt == "继续验证\n保留现有记录")
        try expectRoundTrip(handoff)
    }

    @Test func projectScriptsDecodesSourcesCommandsAndNullableFields() throws {
        let response = try decode(ProjectScriptsResponse.self, #"""
            {"directory":"/repo/app","packageManager":"pnpm","scripts":[
                {"id":"package.json:test","name":"test","command":"pnpm run 'test'","source":"package.json","description":"运行测试"},
                {"id":"Makefile:build","name":"build","command":"make build","source":"Makefile","description":null},
                {"id":"workflow:lint.sh","name":"lint","command":"bash './.moshi/workflows/lint.sh'","source":"workflow"}
            ]}
            """#)
        #expect(response.directory == "/repo/app")
        #expect(response.packageManager == "pnpm")
        #expect(response.scripts.map(\.id) == ["package.json:test", "Makefile:build", "workflow:lint.sh"])
        #expect(response.scripts.map(\.name) == ["test", "build", "lint"])
        #expect(response.scripts.map(\.command) == ["pnpm run 'test'", "make build", "bash './.moshi/workflows/lint.sh'"])
        #expect(response.scripts.map(\.source) == ["package.json", "Makefile", "workflow"])
        #expect(response.scripts.map(\.description) == ["运行测试", nil, nil])
        #expect(Set(response.scripts).count == 3)
        try expectRoundTrip(response)

        for json in [#"{"directory":"/repo","scripts":[]}"#, #"{"directory":"/repo","packageManager":null,"scripts":[]}"#] {
            let empty = try decode(ProjectScriptsResponse.self, json)
            #expect(empty.packageManager == nil)
            #expect(empty.scripts.isEmpty)
        }
    }

    @Test func workflowRendersAllFieldsWithoutExpandingInsertedOrUnknownTokens() {
        let context = WorkflowTemplateContext(
            branch: "fix/搜索", directory: "/repo/含 空格", changedFiles: ["Sources/入口.swift", "", "Tests/搜索.swift"],
            lastError: "Error: {{branch}}\n  at search.swift", sessionName: "修复会话"
        )
        let rendered = WorkflowTemplateEngine.render(
            "{{session}} {{branch}}\n{{directory}}\n{{changed_files}}\n{{last_error}}\n{{branch}} {{unknown}}",
            context: context
        )
        #expect(rendered == """
            修复会话 fix/搜索
            /repo/含 空格
            - Sources/入口.swift
            - Tests/搜索.swift
            Error: {{branch}}
              at search.swift
            fix/搜索 {{unknown}}
            """)
    }

    @Test func workflowRendersEmptyAndWhitespaceOnlyValuesWithReadableFallbacks() {
        let context = WorkflowTemplateContext(
            branch: " ", directory: "", changedFiles: ["", " \t"], lastError: "\n", sessionName: ""
        )
        #expect(WorkflowTemplateEngine.render("{{branch}}/{{directory}}/{{changed_files}}/{{last_error}}/{{session}}", context: context)
            == "(无)/(无)/(无)/(无)/(无)")
        #expect(WorkflowTemplateEngine.render("plain text", context: context) == "plain text")
        #expect(WorkflowTemplateEngine.render("", context: context) == "")
    }

    @Test func allSixBuiltInWorkflowsHaveUniqueIDsAndRenderActionablePrompts() {
        let presets = WorkflowTemplateEngine.builtInPresets
        #expect(presets.map(\.title) == ["审查当前改动", "定位最近报错", "补全单元测试", "整理提交说明", "排查性能瓶颈", "生成交接摘要"])
        #expect(Set(presets.map(\.id)).count == presets.count)

        let context = WorkflowTemplateContext(
            branch: "main", directory: "/repo", changedFiles: ["Sources/Core.swift"], lastError: "Build failed", sessionName: "build"
        )
        for preset in presets {
            #expect(!preset.icon.isEmpty && !preset.subtitle.isEmpty)
            let prompt = WorkflowTemplateEngine.render(preset.template, context: context)
            #expect(prompt.contains("/repo"))
            #expect(!prompt.contains("{{"))
        }
    }

    @Test func issueThreadLaunchResponseDecodesBranchAndPreservesPrompt() throws {
        let response = try decode(IssueThreadLaunchResponse.self, #"""
            {"sessionId":"issue-11","directory":"/repo/worktrees/issue-11","branch":"fix/issue-11",
             "prompt":"检查 issue #11\nhttps://example.com/org/repo/issues/11"}
            """#)
        #expect(response.sessionId == "issue-11")
        #expect(response.directory == "/repo/worktrees/issue-11")
        #expect(response.branch == "fix/issue-11")
        #expect(response.prompt == "检查 issue #11\nhttps://example.com/org/repo/issues/11")
        try expectRoundTrip(response)
    }

    @Test func issueThreadLaunchResponseDecodesOmittedOrNullBranch() throws {
        for json in [
            #"{"sessionId":"pr-9","directory":"/repo","prompt":"Review PR #9"}"#,
            #"{"sessionId":"pr-9","directory":"/repo","branch":null,"prompt":"Review PR #9"}"#,
        ] {
            let response = try decode(IssueThreadLaunchResponse.self, json)
            #expect(response.branch == nil)
            #expect(response.prompt == "Review PR #9")
            try expectRoundTrip(response)
        }
    }

    private func workspace(sessions: [TerminalSession], hosts: [MoshiCore.Host] = []) -> WorkspaceSnapshot {
        WorkspaceSnapshot(hosts: hosts, stages: [], tasks: [], sessions: sessions, bots: [], messages: [])
    }

    private func session(
        _ id: String, name: String, hostID: String = "mac", directory: String = "",
        agentType: String? = nil, lastActivityAt: String? = nil
    ) -> TerminalSession {
        TerminalSession(
            id: id, hostID: hostID, name: name, kind: .tmux, directory: directory,
            agentType: agentType, lastActivityAt: lastActivityAt
        )
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    private func expectRoundTrip<T: Codable & Equatable>(_ value: T) throws {
        let data = try JSONEncoder().encode(value)
        #expect(try JSONDecoder().decode(T.self, from: data) == value)
    }
}

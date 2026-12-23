import Foundation
import Testing
@testable import MoshiCore

struct W09ModelTests {
    @Test func settingsExposeStableIdentifiersAndLocalizedTitles() {
        func check<T: Identifiable & RawRepresentable>(
            _ values: [T], _ title: KeyPath<T, String>, english: [String], chinese: [String],
            localized: (T, ResolvedAppLanguage) -> String
        ) where T.ID == String, T.RawValue == String {
            #expect(values.map(\.id) == values.map(\.rawValue))
            #expect(values.map { $0[keyPath: title] } == chinese)
            #expect(values.map { localized($0, .zhHans) } == chinese)
            #expect(values.map { localized($0, .en) } == english)
        }
        check(Appearance.allCases, \.title, english: ["Glass", "Black", "Beige", "White"],
              chinese: ["当前玻璃", "黑色", "米色", "白色"]) { $0.localizedTitle(in: $1) }
        check(ColorTheme.allCases, \.title, english: ["Light", "Dark", "System"],
              chinese: ["浅色", "深色", "跟随系统"]) { $0.localizedTitle(in: $1) }
        check(SessionStyle.allCases, \.title, english: ["Native Cards", "Claude TUI"],
              chinese: ["原生卡片", "Claude TUI"]) { $0.localizedTitle(in: $1) }
        check(DefaultSessionView.allCases, \.title, english: ["Native Chat", "Ghostty Terminal"],
              chinese: ["原生聊天", "Ghostty 终端"]) { $0.localizedTitle(in: $1) }
        check(TaskGrouping.allCases, \.title, english: ["Status", "List"],
              chinese: ["状态", "列表"]) { $0.localizedTitle(in: $1) }
        #expect(TerminalFont.allCases.map(\.id) == ["sfMono", "menlo", "courier"])
        #expect(TerminalFont.allCases.map(\.title) == ["SF Mono", "Menlo", "Courier"])
    }

    @Test func preferenceDefaultsAndExplicitOverridesSurviveRoundTrip() throws {
        var p = Preferences()
        #expect(p.resolvedTaskGrouping == .status)
        #expect(p.resolvedDefaultSessionView == .chat)
        #expect(p.resolvedConnectionPath == "Tailscale")
        #expect(p.resolvedLinkOpenMode == .inApp)
        #expect(p.resolvedQuotaAlertThresholdPercent == 15)
        for (appearance, theme) in [(Appearance.glass, ColorTheme.system), (.black, .dark), (.beige, .light), (.white, .light)] {
            p.appearance = appearance
            #expect(p.resolvedTheme == theme)
        }
        p.theme = .dark
        p.taskGrouping = .stage
        p.defaultSessionView = .terminal
        p.publicLinkOpenMode = .external
        p.preferredConnectionPath = "LAN"
        p.quotaAlertThresholdPercent = 0
        let decoded = try JSONDecoder().decode(Preferences.self, from: JSONEncoder().encode(p))
        #expect(decoded.resolvedTheme == .dark)
        #expect(decoded.resolvedTaskGrouping == .stage)
        #expect(decoded.resolvedDefaultSessionView == .terminal)
        #expect(decoded.resolvedLinkOpenMode == .external)
        #expect(decoded.resolvedConnectionPath == "LAN")
        #expect(decoded.resolvedQuotaAlertThresholdPercent == 0)
    }

    @Test func languageSelectionHonorsExplicitLanguageThenOverrideThenSystem() {
        #expect(AppLanguage.allCases.map(\.id) == ["system", "en", "zh-Hans"])
        #expect(AppLanguage.en.localizedTitle(in: .zhHans) == "English")
        #expect(AppLanguage.zhHans.localizedTitle(in: .en) == "简体中文")
        #expect(AppLanguage.system.resolved(preferredLanguages: []) == .en)
        let previous = EloL10n.override
        defer { EloL10n.setOverride(previous) }
        EloL10n.setOverride(.zhHans)
        #expect(EloL10n.isChinese)
        #expect(EloL10n.t("Home", zh: "主页") == "主页")
        #expect(EloL10n.currentLocale == ResolvedAppLanguage.zhHans.locale)
        #expect(EloL10n.resolve(.en).locale == Locale(identifier: "en"))
        EloL10n.override = .system
        #expect(EloL10n.resolve(preferredLanguages: ["en-US", "zh-CN"]) == .en)
    }

    @Test func previewDocumentMaintainsReferencesAndChecklistIdentity() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        var workspace = PreviewData.workspace(now: now)
        let check = TaskChecklist(title: "review")
        #expect(UUID(uuidString: check.id) != nil && !check.done)
        workspace.tasks[0].checklist = [check, TaskChecklist(id: "fixed", title: "build", done: true)]
        let document = WorkspaceDocument(snapshot: workspace)
        #expect(try JSONDecoder().decode(WorkspaceDocument.self, from: JSONEncoder().encode(document)) == document)
        let sessions = Set(workspace.sessions.map(\.id))
        #expect(workspace.tasks.allSatisfy { $0.updatedAt < now && $0.sessionID.map(sessions.contains) == true })
        #expect(Set(workspace.sessions.map(\.hostID)).isSubset(of: Set(workspace.hosts.map(\.id))))
    }

    @Test func workspaceErrorsExplainTheFailedOperation() {
        let cases: [(WorkspaceError, String)] = [
            (.invalidHost, "1–65535"), (.duplicateHost, "已存在"), (.offlineHost, "离线"),
            (.invalidSession, "绝对路径"), (.duplicateSession, "同名"), (.missingSession, "关联"),
            (.emptyName, "名称"), (.missingHost, "已移除"), (.emptyMessage, "消息"), (.incompatibleDocument, "已保留"),
        ]
        for (error, detail) in cases {
            #expect(error.errorDescription?.contains(detail) == true)
        }
    }

    @Test func checkpointAndDiffSectionsPreserveFileBoundaries() throws {
        let checkpoint = WaveAModels.SessionCheckpoint(
            id: "c", sessionId: "s", hostId: "mac", directory: "/repo/src", repositoryRoot: "/repo",
            treeHash: "abc", branch: "branch", label: "Before", createdAt: 12.5, summary: "Two changes"
        )
        let data = try JSONEncoder().encode(SessionCheckpointListResponse(checkpoints: [checkpoint]))
        #expect(try JSONDecoder().decode(SessionCheckpointListResponse.self, from: data).checkpoints == [checkpoint])
        let lines = [AgentDiffLine(kind: .context, text: "orphan"), .init(kind: .file, text: "a"), .init(kind: .added, text: "x")]
        #expect(InlineDiffReviewHelper.fileSection(at: -1, in: lines) == nil)
        let orphan = try #require(InlineDiffReviewHelper.fileSection(at: 0, in: lines))
        #expect(orphan.path == nil && orphan.rows == 0..<1)
        let named = try #require(InlineDiffReviewHelper.fileSection(at: 1, in: lines))
        #expect(named.path == "a" && named.rows == 2..<3)
    }

    @Test func localSearchKeepsFirstHostAndHighestScoringDuplicate() throws {
        var snapshot = PreviewData.workspace()
        snapshot.hosts[0].name = ""
        snapshot.hosts.append(snapshot.hosts[0])
        snapshot.sessions = [.init(id: "s", hostID: "mac", name: "Terminal", kind: .shell, directory: "/")]
        let hits = LocalGlobalSearchEngine.search(query: "mac", snapshot: snapshot)
        #expect(hits.first { $0.kind == "project" }?.title == "/")
        let hit = try #require(hits.first { $0.kind == "session" })
        #expect(hit.subtitle == "mac · /")
        let better = GlobalSearchHit(id: hit.id, kind: hit.kind, title: "updated", subtitle: "", score: hit.score + 1)
        #expect(LocalGlobalSearchEngine.merge(local: [hit, better], remote: []) == [better])
    }

    @Test func savedViewsUseResolvedHostStateAndManualWorktree() throws {
        var snapshot = PreviewData.workspace()
        let states = ["waiting_permission", "running", "done", "idle", "ready", "error", "connecting", "offline"]
        snapshot.sessions = states.map { TerminalSession(id: $0, hostID: "mac", name: "task", kind: .tmux, directory: "/src", state: $0) }
        var preferences = Preferences()
        preferences.manualSessionWorktrees = ["running": SessionWorktreeLink(
            hostID: "mac", projectName: "Berry", worktreeName: "fix", branch: "fix", path: "/tree"
        )]
        let topology = WorkspaceTopology(snapshot: snapshot, preferences: preferences)
        for (id, filter) in zip(states, ["waiting", "working", "completed", "ready", "idle", "failed", "connecting", "offline"]) {
            let resolved = try #require(topology.sessionsByID[id])
            let view = SavedSessionView(name: id, projectKeyword: id == "running" ? "berry" : "", states: [filter], onlyUnread: true)
            #expect(!SavedViewsEngine.matches(resolved, view: view))
            #expect(SavedViewsEngine.matches(resolved, view: view, unreadSessionIDs: [id]))
        }
    }
}

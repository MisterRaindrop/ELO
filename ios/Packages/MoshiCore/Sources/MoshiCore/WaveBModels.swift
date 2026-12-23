import Foundation

public struct GlobalSearchHit: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: String
    public let title: String
    public let subtitle: String
    public let snippet: String?
    public let sessionId: String?
    public let messageId: String?
    public let hostId: String?
    public let directory: String?
    public let agentType: String?
    public let updatedAt: String?
    public let score: Double

    public init(
        id: String, kind: String, title: String, subtitle: String, snippet: String? = nil,
        sessionId: String? = nil, messageId: String? = nil, hostId: String? = nil,
        directory: String? = nil, agentType: String? = nil, updatedAt: String? = nil, score: Double
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.subtitle = subtitle
        self.snippet = snippet
        self.sessionId = sessionId
        self.messageId = messageId
        self.hostId = hostId
        self.directory = directory
        self.agentType = agentType
        self.updatedAt = updatedAt
        self.score = score
    }
}

public struct GlobalSearchResponse: Codable, Equatable, Sendable {
    public let query: String
    public let hits: [GlobalSearchHit]
}

public enum LocalGlobalSearchEngine {
    public static func search(query: String, snapshot: WorkspaceSnapshot, limit: Int = 25) -> [GlobalSearchHit] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !query.isEmpty, limit > 0 else { return [] }

        let hostNames = Dictionary(snapshot.hosts.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        let projectIDEncoder = JSONEncoder()
        projectIDEncoder.outputFormatting = .withoutEscapingSlashes
        var hits: [GlobalSearchHit] = []
        var seenProjects: Set<[String]> = []
        for session in snapshot.sessions {
            let hostName = hostNames[session.hostID].flatMap { $0.isEmpty ? nil : $0 } ?? session.hostID
            let directory = session.directory
            let score = searchMatchScore(query, in: [session.name, directory, session.agentType ?? "", hostName])
            if score > 0 {
                let subtitle = [hostName, directory, session.agentType ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
                hits.append(GlobalSearchHit(
                    id: "session:\(session.id)", kind: "session", title: session.name, subtitle: subtitle,
                    snippet: session.preview, sessionId: session.id, hostId: session.hostID,
                    directory: directory, agentType: session.agentType, updatedAt: session.lastActivityAt, score: score
                ))
            }

            guard !directory.allSatisfy(\.isWhitespace) else { continue }
            let projectKey = [session.hostID, directory]
            guard seenProjects.insert(projectKey).inserted else { continue }
            let title = String(directory.split(separator: "/").last ?? Substring(directory))
            let projectScore = searchMatchScore(query, in: [title, directory, hostName])
            // Match the Mac search ID so its results replace local project hits.
            guard projectScore > 0, let keyData = try? projectIDEncoder.encode(projectKey) else { continue }
            hits.append(GlobalSearchHit(
                id: "project:\(String(decoding: keyData, as: UTF8.self))", kind: "project", title: title,
                subtitle: "\(hostName) · \(directory)", hostId: session.hostID, directory: directory, score: projectScore
            ))
        }

        return Array(hits.sorted(by: ranksFirst).prefix(limit))
    }

    public static func merge(local: [GlobalSearchHit], remote: [GlobalSearchHit], limit: Int = 30) -> [GlobalSearchHit] {
        guard limit > 0 else { return [] }

        var hitsByID = Dictionary(local.map { ($0.id, $0) }, uniquingKeysWith: higherScoredHit)
        let remoteByID = Dictionary(remote.map { ($0.id, $0) }, uniquingKeysWith: higherScoredHit)
        hitsByID.merge(remoteByID) { _, remoteHit in remoteHit }
        return Array(hitsByID.values.sorted(by: ranksFirst).prefix(limit))
    }

    private static func higherScoredHit(_ left: GlobalSearchHit, _ right: GlobalSearchHit) -> GlobalSearchHit {
        left.score >= right.score ? left : right
    }

    private static func ranksFirst(_ left: GlobalSearchHit, _ right: GlobalSearchHit) -> Bool {
        left.score == right.score ? left.id < right.id : left.score > right.score
    }
}

public struct ThreadSummaryResponse: Codable, Equatable, Sendable {
    public let sessionId: String
    public let sessionName: String
    public let directory: String
    public let branch: String
    public let summary: String
    public let changedFiles: [String]
    public let latestConclusion: String
}

public struct SessionHandoffResponse: Codable, Equatable, Sendable {
    public let sessionId: String
    public let sourceSessionId: String
    public let summary: String
    public let prompt: String
    public let launchError: String?
}

public enum ThreadLinkHelper {
    public static func activeThreadQuery(in draft: String) -> String? {
        trailingThreadToken(in: draft).map { String($0.dropFirst()) }
    }

    public static func matchingSessions(
        query: String, sessions: [TerminalSession], excludingSessionID: String, limit: Int = 8
    ) -> [TerminalSession] {
        guard limit > 0 else { return [] }
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matches = sessions.compactMap { session -> (session: TerminalSession, score: Double, date: Date?)? in
            guard session.id != excludingSessionID else { return nil }
            let score = query.isEmpty ? 0 : searchMatchScore(query, in: [session.name, session.directory, session.agentType ?? ""])
            guard query.isEmpty || score > 0 else { return nil }
            return (session, score, session.activityDate)
        }
        return matches.sorted { left, right in
            if left.score != right.score { return left.score > right.score }
            let leftDate = left.date ?? .distantPast
            let rightDate = right.date ?? .distantPast
            if leftDate != rightDate { return leftDate > rightDate }
            return left.session.id < right.session.id
        }.prefix(limit).map(\.session)
    }

    public static func removeTrailingThreadToken(from draft: String) -> String {
        guard let token = trailingThreadToken(in: draft) else { return draft }
        let prefix = draft[..<token.startIndex]
        let end = prefix.lastIndex { !$0.isWhitespace || $0.isNewline }.map { prefix.index(after: $0) } ?? prefix.startIndex
        return String(prefix[..<end])
    }

    public static func makeAttachment(from summary: ThreadSummaryResponse) -> ComposerContextAttachment {
        let changedFiles = summary.changedFiles.map { "- \($0)" }.joined(separator: "\n")
        let content = """
            目录：\(summary.directory)
            分支：\(summary.branch.isEmpty ? "(无)" : summary.branch)

            摘要
            \(summary.summary)

            变更文件
            \(changedFiles.isEmpty ? "(无)" : changedFiles)

            最新结论
            \(summary.latestConclusion)
            """
        return ComposerContextAttachment(
            id: "thread:\(summary.sessionId)", kind: .clipboardSnippet, title: "#\(summary.sessionName)", subtitle: summary.branch.isEmpty ? nil : summary.branch,
            content: content, path: summary.directory
        )
    }

    private static func trailingThreadToken(in draft: String) -> Substring? {
        guard draft.last?.isWhitespace == false else { return nil }
        let start = draft.lastIndex(where: \.isWhitespace).map { draft.index(after: $0) } ?? draft.startIndex
        let token = draft[start...]
        guard token.first == "#" else { return nil }
        if token.hasPrefix("##"),
           draft[..<start].reversed().prefix(while: { !$0.isNewline }).allSatisfy(\.isWhitespace) {
            return nil
        }
        return token
    }
}

public struct ProjectScriptItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let command: String
    public let source: String
    public let description: String?
}

public struct ProjectScriptsResponse: Codable, Equatable, Sendable {
    public let directory: String
    public let packageManager: String?
    public let scripts: [ProjectScriptItem]
}

public struct WorkflowTemplateContext: Equatable, Sendable {
    public let branch: String
    public let directory: String
    public let changedFiles: [String]
    public let lastError: String
    public let sessionName: String

    public init(branch: String, directory: String, changedFiles: [String], lastError: String, sessionName: String) {
        self.branch = branch
        self.directory = directory
        self.changedFiles = changedFiles
        self.lastError = lastError
        self.sessionName = sessionName
    }
}

public struct WorkflowPreset: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let subtitle: String
    public let icon: String
    public let template: String

    public init(id: String, title: String, subtitle: String, icon: String, template: String) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.icon = icon
        self.template = template
    }
}

public enum WorkflowTemplateEngine {
    public static let builtInPresets: [WorkflowPreset] = [
        WorkflowPreset(
            id: "review", title: "审查当前改动", subtitle: "找出回归和边界问题", icon: "magnifyingglass",
            template: "请审查 {{directory}} 中 {{branch}} 分支的当前改动。按严重程度列出问题、代码位置和复现条件。\n\n变更文件\n{{changed_files}}"
        ),
        WorkflowPreset(
            id: "debug", title: "定位最近报错", subtitle: "找出根因并验证修复", icon: "ladybug",
            template: "请在 {{directory}} 中定位会话 {{session}} 最近报错的触发条件和根因，给出最小修复及验证方法。\n\n最近报错\n{{last_error}}"
        ),
        WorkflowPreset(
            id: "test", title: "补全单元测试", subtitle: "覆盖关键行为和边界条件", icon: "checkmark.circle",
            template: "请在 {{directory}} 中补充当前改动缺少的单元测试，覆盖关键行为和边界条件，并运行相关测试。\n\n变更文件\n{{changed_files}}"
        ),
        WorkflowPreset(
            id: "commit", title: "整理提交说明", subtitle: "概括改动目的和验证结果", icon: "text.document",
            template: "请检查 {{directory}} 中 {{branch}} 分支的差异，拟一条提交说明，概括改动目的及验证结果。\n\n变更文件\n{{changed_files}}"
        ),
        WorkflowPreset(
            id: "performance", title: "排查性能瓶颈", subtitle: "测量耗时并定位热点", icon: "speedometer",
            template: "请检查 {{directory}} 中 {{branch}} 分支受当前改动影响的路径，找出可复现的性能瓶颈，并给出对比测量方法。\n\n变更文件\n{{changed_files}}"
        ),
        WorkflowPreset(
            id: "handoff", title: "生成交接摘要", subtitle: "记录进展、风险和下一步", icon: "arrow.right.circle",
            template: "请为会话 {{session}} 生成交接摘要，列出目标、已完成事项、验证结果、未解决问题和下一步。\n工作目录：{{directory}}\n分支：{{branch}}\n\n变更文件\n{{changed_files}}\n\n最近报错\n{{last_error}}"
        ),
    ]

    public static func render(_ template: String, context: WorkflowTemplateContext) -> String {
        let values: [Substring: String] = [
            "branch": context.branch,
            "directory": context.directory,
            "changed_files": context.changedFiles.filter { !$0.allSatisfy(\.isWhitespace) }
                .map { "- \($0)" }.joined(separator: "\n"),
            "last_error": context.lastError,
            "session": context.sessionName,
        ]
        return template.replacing(/\{\{([a-z_]+)\}\}/) { match in
            guard let value = values[match.1] else { return String(match.0) }
            return value.allSatisfy(\.isWhitespace) ? "(无)" : value
        }
    }
}

public struct IssueThreadLaunchResponse: Codable, Equatable, Sendable {
    public let sessionId: String
    public let directory: String
    public let branch: String?
    public let prompt: String
    public let launchError: String?
}

private func searchMatchScore(_ query: String, in fields: [String]) -> Double {
    var best = 0.0
    for field in fields {
        let field = field.lowercased()
        if field == query { return 100 }
        if field.hasPrefix(query) {
            best = max(best, 80)
        } else if field.contains(query) {
            let hasWord = field.split { !$0.isLetter && !$0.isNumber }.contains { $0 == query }
            best = max(best, hasWord ? 60 : 40)
        }
    }
    return best
}

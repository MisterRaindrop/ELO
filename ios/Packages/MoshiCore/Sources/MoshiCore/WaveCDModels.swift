import Foundation

public struct ArtifactItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: String
    public let title: String
    public let subtitle: String
    public let content: String
    public let language: String?
    public let filePath: String?
    public let messageId: String?
    public let createdAt: Double?

    public init(
        id: String, kind: String, title: String, subtitle: String, content: String,
        language: String? = nil, filePath: String? = nil, messageId: String? = nil, createdAt: Double? = nil
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.subtitle = subtitle
        self.content = content
        self.language = language
        self.filePath = filePath
        self.messageId = messageId
        self.createdAt = createdAt
    }
}

public struct ArtifactsListResponse: Codable, Equatable, Sendable {
    public let sessionId: String
    public let artifacts: [ArtifactItem]
}

public struct ProjectNote: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let projectPath: String
    public let title: String
    public let content: String
    public let tags: [String]
    public let sourceSessionId: String?
    public let createdAt: Double
    public let updatedAt: Double
}

public struct ProjectNotesListResponse: Codable, Equatable, Sendable {
    public let notes: [ProjectNote]
}

public struct ProjectNoteSaveResponse: Codable, Equatable, Sendable {
    public let note: ProjectNote
}

public struct ProjectNoteDeleteResponse: Codable, Equatable, Sendable {
    public let deleted: Bool
    public let id: String
}

public enum LocalArtifactExtractor {
    public static func merge(remote: [ArtifactItem], local: [ArtifactItem]) -> [ArtifactItem] {
        var ids = Set<String>()
        var artifacts: [ArtifactItem] = []
        for item in remote + local {
            guard ids.insert(item.id).inserted else { continue }
            let matches = artifacts.contains { existing in
                guard existing.kind == item.kind else { return false }
                if let path = item.filePath { return existing.filePath == path }
                guard let message = item.messageId, message == existing.messageId else { return false }
                if item.kind == "markdown" || existing.content == item.content { return true }
                // Server previews are capped at 32 KiB and may end up to three bytes earlier at a UTF-8 boundary.
                let bytes = existing.content.utf8
                return (32_765...32_768).contains(bytes.count) && item.content.utf8.starts(with: bytes)
            }
            if !matches { artifacts.append(item) }
        }
        return artifacts
    }

    /// Transcript entries arrive oldest first. Show recent messages first and keep
    /// fences from each message in reading order, followed by its full Markdown.
    public static func extract(from entries: [AgentTranscriptEntry], limit: Int = 30) -> [ArtifactItem] {
        guard limit > 0 else { return [] }
        var artifacts: [ArtifactItem] = []
        for entry in entries.reversed() where entry.kind == "assistant" {
            artifacts.append(contentsOf: extractArtifacts(in: entry, limit: limit - artifacts.count))
            if artifacts.count == limit { break }
        }
        return artifacts
    }

    private static func extractArtifacts(in entry: AgentTranscriptEntry, limit: Int) -> [ArtifactItem] {
        var artifacts: [ArtifactItem] = []
        var fence: MarkdownFence?
        var fenceNumber = 0
        var body: [Substring] = []
        var heading: String?
        var hasChecklist = false
        var previousLine: Substring = ""
        let idPrefix = "local:\(entry.id)"

        for line in entry.text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            if let open = fence {
                if open.closes(line) {
                    fence = nil
                    if let artifact = fencedArtifact(open, body: body, id: "\(idPrefix):fence:\(fenceNumber)", messageId: entry.id) {
                        artifacts.append(artifact)
                        if artifacts.count == limit { return artifacts }
                    }
                    fenceNumber += 1
                    body.removeAll(keepingCapacity: true)
                } else if open.mark != "$" {
                    let indent = line.prefix(open.indent).prefix(while: { $0 == " " }).count
                    body.append(line.dropFirst(indent))
                }
                continue
            }
            if let open = MarkdownFence(line) {
                fence = open
                previousLine = ""
                continue
            }

            if heading == nil {
                if let match = line.wholeMatch(of: /[ ]{0,3}#{1,6}[ \t]+(.+)/) {
                    let title = match.1.replacing(/[ \t]+#+[ \t]*$/, with: "").trimmingCharacters(in: .whitespaces)
                    if !title.isEmpty { heading = title }
                } else if line.wholeMatch(of: /[ ]{0,3}(?:=+|-+)[ \t]*/) != nil,
                          let match = previousLine.wholeMatch(of: /[ ]{0,3}([^\s#>].*)/) {
                    heading = match.1.trimmingCharacters(in: .whitespaces)
                }
            }
            if !hasChecklist {
                hasChecklist = line.wholeMatch(of: /[ \t]*(?:[-+*]|[0-9]{1,9}[.)])[ \t]+\[[ xX]\][ \t]+\S.*/) != nil
            }
            previousLine = line
        }

        if heading != nil || hasChecklist, entry.text.trimmingCharacters(in: .whitespacesAndNewlines).count >= 240 {
            artifacts.append(ArtifactItem(
                id: "\(idPrefix):markdown", kind: "markdown", title: heading ?? "会话计划", subtitle: "Markdown",
                content: entry.text, messageId: entry.id
            ))
        }
        return artifacts
    }

    private static func fencedArtifact(
        _ fence: MarkdownFence, body: [Substring], id: String, messageId: String
    ) -> ArtifactItem? {
        guard fence.mark != "$" else { return nil }
        let language = fence.info.split(whereSeparator: \.isWhitespace).first?.lowercased()
        let isMermaid = language == "mermaid"
        guard isMermaid || body.count >= 6,
              body.contains(where: { !$0.allSatisfy(\.isWhitespace) }) else { return nil }
        let title = isMermaid ? "Mermaid 图表" : language.map { "\($0) 代码" } ?? "代码片段"
        return ArtifactItem(
            id: id, kind: isMermaid ? "mermaid" : "code", title: title, subtitle: "\(body.count) 行",
            content: body.joined(separator: "\n"), language: language, messageId: messageId
        )
    }
}

public struct SavedSessionView: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public var name: String
    public var icon: String
    public var hostIDs: [String]
    public var projectKeyword: String
    public var agentTypes: [String]
    public var states: [String]
    public var onlyUnread: Bool
    public var pinned: Bool
    public let isBuiltIn: Bool

    public init(
        id: String = UUID().uuidString, name: String, icon: String = "line.3.horizontal.decrease.circle",
        hostIDs: [String] = [], projectKeyword: String = "", agentTypes: [String] = [], states: [String] = [],
        onlyUnread: Bool = false, pinned: Bool = false, isBuiltIn: Bool = false
    ) {
        self.id = id
        self.name = name
        self.icon = icon
        self.hostIDs = hostIDs
        self.projectKeyword = projectKeyword
        self.agentTypes = agentTypes
        self.states = states
        self.onlyUnread = onlyUnread
        self.pinned = pinned
        self.isBuiltIn = isBuiltIn
    }
}

public enum SavedViewsEngine {
    public static let builtInViews: [SavedSessionView] = [
        SavedSessionView(id: "builtin.waiting", name: "待确认", icon: "hand.raised", states: ["waiting"], isBuiltIn: true),
        SavedSessionView(id: "builtin.working", name: "运行中", icon: "bolt", states: ["working"], isBuiltIn: true),
        SavedSessionView(id: "builtin.codex", name: "Codex 任务", icon: "chevron.left.forwardslash.chevron.right", agentTypes: ["codex"], isBuiltIn: true),
        SavedSessionView(id: "builtin.claude", name: "Claude 任务", icon: "sparkles", agentTypes: ["claude"], isBuiltIn: true),
    ]

    public static func matches(_ resolved: ResolvedSession, view: SavedSessionView, unreadSessionIDs: Set<String> = []) -> Bool {
        let state: String = switch resolved.status {
        case .waiting: "waiting"
        case .working: "working"
        case .completed: "completed"
        case .idle, .ready: "idle"
        case .failed: "failed"
        case .connecting: "connecting"
        case .offline: "offline"
        }
        return matches(resolved.session, view: view, unreadSessionIDs: unreadSessionIDs, state: state,
                       location: [resolved.project?.name, resolved.worktree?.name, resolved.worktree?.path].compactMap { $0 })
    }

    public static func matches(_ session: TerminalSession, view: SavedSessionView, unreadSessionIDs: Set<String> = []) -> Bool {
        matches(session, view: view, unreadSessionIDs: unreadSessionIDs, state: session.state, location: [])
    }

    private static func matches(
        _ session: TerminalSession, view: SavedSessionView, unreadSessionIDs: Set<String>, state: String?, location: [String]
    ) -> Bool {
        guard view.hostIDs.isEmpty || view.hostIDs.contains(session.hostID),
              !view.onlyUnread || unreadSessionIDs.contains(session.id) else { return false }

        let keyword = view.projectKeyword.trimmingCharacters(in: .whitespacesAndNewlines)
        if !keyword.isEmpty,
           !(location + [session.name, session.directory]).contains(where: { $0.localizedCaseInsensitiveContains(keyword) }) { return false }

        if !view.agentTypes.isEmpty {
            guard let agentType = session.agentType,
                  view.agentTypes.contains(where: { $0.caseInsensitiveCompare(agentType) == .orderedSame }) else { return false }
        }
        if !view.states.isEmpty {
            guard let state = state.map(normalizedState),
                  view.states.contains(where: { normalizedState($0) == state }) else { return false }
        }
        return true
    }

    public static func filter(
        _ sessions: [TerminalSession], using view: SavedSessionView, unreadSessionIDs: Set<String> = []
    ) -> [TerminalSession] {
        sessions.filter { matches($0, view: view, unreadSessionIDs: unreadSessionIDs) }
    }

    private static func normalizedState(_ state: String) -> String {
        let normalized = state.lowercased()
        return switch normalized {
        case "waiting_permission", "waiting_approval", "waiting_user", "needs_you", "blocked": "waiting"
        case "running": "working"
        case "ready": "idle"
        default: normalized
        }
    }
}

public enum SavedViewsStore {
    private static let key = "moshi.savedViews.v1"

    public static func loadCustom(defaults: UserDefaults = .standard) -> [SavedSessionView] {
        guard let data = defaults.data(forKey: key),
              let views = try? JSONDecoder().decode([SavedSessionView].self, from: data) else { return [] }
        return customViews(views)
    }

    public static func saveCustom(_ views: [SavedSessionView], defaults: UserDefaults = .standard) {
        guard let data = try? JSONEncoder().encode(customViews(views)) else { return }
        defaults.set(data, forKey: key)
    }

    public static func allViews(defaults: UserDefaults = .standard) -> [SavedSessionView] {
        SavedViewsEngine.builtInViews + loadCustom(defaults: defaults)
    }

    private static func customViews(_ views: [SavedSessionView]) -> [SavedSessionView] {
        var ids = Set(SavedViewsEngine.builtInViews.map(\.id))
        return views.filter { !$0.isBuiltIn && ids.insert($0.id).inserted }
    }
}

public struct CliToolStatus: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let installed: Bool
    public let version: String?
    public let latestVersion: String?
    public let updateAvailable: Bool
    public let binaryPath: String?
    public let error: String?
}

public struct CliStatusResponse: Codable, Equatable, Sendable {
    public let tools: [CliToolStatus]
    public let checkedAt: Double
}

public struct CliUpdateResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let toolId: String
    public let previousVersion: String?
    public let newVersion: String?
    public let message: String
}

public struct EnvDoctorCheck: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let category: String
    public let title: String
    public let status: String
    public let summary: String
    public let detail: String?
}

public struct EnvDoctorResponse: Codable, Equatable, Sendable {
    public let checks: [EnvDoctorCheck]
    public let checkedAt: Double
}

public enum SplitWorkspacePane: String, CaseIterable, Identifiable, Codable, Hashable, Sendable {
    case terminal, git, preview, artifacts

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .terminal: "终端"
        case .git: "Git 变更"
        case .preview: "网页预览"
        case .artifacts: "产出物"
        }
    }

    public var systemImage: String {
        switch self {
        case .terminal: "terminal"
        case .git: "arrow.triangle.branch"
        case .preview: "globe"
        case .artifacts: "doc.richtext"
        }
    }

    public var shortcutDigit: String {
        switch self {
        case .terminal: "1"
        case .git: "2"
        case .preview: "3"
        case .artifacts: "4"
        }
    }
}

public enum SplitWorkspaceLayoutPrefs {
    public static let minRatio: Double = 0.34
    public static let maxRatio: Double = 0.66
    private static let defaultRatio = 0.5
    private static let ratioKey = "moshi.splitWorkspace.ratio.v1"
    private static let rightPaneVisibleKey = "moshi.splitWorkspace.rightPaneVisible.v1"
    private static let selectedPaneKey = "moshi.splitWorkspace.selectedPane.v1"

    public static func clampRatio(_ ratio: Double) -> Double {
        guard !ratio.isNaN else { return defaultRatio }
        return min(max(ratio, minRatio), maxRatio)
    }

    public static func shouldUseSplit(width: Double, isRegularWidth: Bool) -> Bool {
        width >= (isRegularWidth ? 600 : 740)
    }

    public static func loadRatio(defaults: UserDefaults = .standard) -> Double {
        clampRatio(defaults.object(forKey: ratioKey) as? Double ?? defaultRatio)
    }

    public static func saveRatio(_ ratio: Double, defaults: UserDefaults = .standard) {
        defaults.set(clampRatio(ratio), forKey: ratioKey)
    }

    public static func loadRightPaneVisible(defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: rightPaneVisibleKey) as? Bool ?? true
    }

    public static func saveRightPaneVisible(_ visible: Bool, defaults: UserDefaults = .standard) {
        defaults.set(visible, forKey: rightPaneVisibleKey)
    }

    public static func loadSelectedPane(defaults: UserDefaults = .standard) -> SplitWorkspacePane {
        defaults.string(forKey: selectedPaneKey).flatMap(SplitWorkspacePane.init(rawValue:)) ?? .terminal
    }

    public static func saveSelectedPane(_ pane: SplitWorkspacePane, defaults: UserDefaults = .standard) {
        defaults.set(pane.rawValue, forKey: selectedPaneKey)
    }
}

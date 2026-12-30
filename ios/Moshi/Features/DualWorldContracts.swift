import Foundation
import MoshiCore

// MARK: - Dual World & Navigation Contracts

/// Strictly isolated top-level worlds switched ONLY from the sidebar top segmented control.
enum AppWorld: String, Hashable, Sendable, CaseIterable {
    case chat
    case work

    var title: String {
        switch self {
        case .chat: "Chat"
        case .work: "Work"
        }
    }
}

/// Active root screen inside the Work world.
enum WorkRootPage: String, Hashable, Sendable {
    case home
    case board
    case bots
}

// MARK: - Sidebar Contracts

enum SidebarGroupBy: String, CaseIterable, Identifiable, Hashable, Sendable {
    case project
    case host
    case status

    var id: String { rawValue }

    var label: String {
        switch self {
        case .project: "按项目"
        case .host: "按主机"
        case .status: "按状态"
        }
    }

    var sectionTitle: String {
        switch self {
        case .project: "项目"
        case .host: "按主机"
        case .status: "按状态"
        }
    }
}

enum SidebarSortBy: String, CaseIterable, Identifiable, Hashable, Sendable {
    case recent
    case name

    var id: String { rawValue }

    var label: String {
        switch self {
        case .recent: "最近活跃"
        case .name: "按名称"
        }
    }
}

enum WorkHostKind: String, Hashable, Sendable {
    case local
    case cloud
    case ssh

    var shortDefaultLabel: String {
        switch self {
        case .local: "本机"
        case .cloud: "云端"
        case .ssh: "远端"
        }
    }
}

struct SidebarSessionRowItem: Identifiable, Equatable, Hashable, Sendable {
    let id: String
    let title: String
    let worktreeLabel: String
    let projectName: String
    let hostID: String
    let hostLabel: String
    let hostKind: WorkHostKind
    let isWorktree: Bool
    let column: SessionBoardColumn
    let lastActiveAt: Date

    init(id: String, title: String, worktreeLabel: String, projectName: String, hostID: String,
         hostLabel: String, hostKind: WorkHostKind, isWorktree: Bool, column: SessionBoardColumn, lastActiveAt: Date) {
        // The compact drawer renders just the title, and uses projectName + hostID as
        // its grouping key. Keep a cloud group distinct from a local clone of the same name.
        let cloud = worktreeLabel == title ? nil : CloudSessionLabel(rawValue: worktreeLabel)
        self.id = id
        self.title = cloud.map { "\($0.rawValue) · \(title)" } ?? title
        self.worktreeLabel = worktreeLabel
        self.projectName = cloud == nil ? projectName : "☁︎ \(projectName)"
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.hostKind = hostKind
        self.isWorktree = cloud == nil && isWorktree
        self.column = column
        self.lastActiveAt = lastActiveAt
    }
}

struct SidebarGroupModel: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let hostKind: WorkHostKind?
    let hostLabel: String
    let items: [SidebarSessionRowItem]
    let hasWaiting: Bool
    let hasRunning: Bool
}

// MARK: - Dual Quota Ring Contracts

struct DualQuotaRingData: Equatable, Sendable {
    /// 0...1 fraction for outer Claude ring; nil when unavailable.
    let claudeFraction: Double?
    /// 0...1 fraction for inner Codex ring; nil when unavailable.
    let codexFraction: Double?
    let claudeTitle: String
    let claudePercentText: String
    let claudeSubtitle: String?
    let codexTitle: String
    let codexPercentText: String
    let codexSubtitle: String?
    let isSynced: Bool

    static let placeholder = DualQuotaRingData(
        claudeFraction: nil,
        codexFraction: nil,
        claudeTitle: "Claude（外环）",
        claudePercentText: "—",
        claudeSubtitle: "连接 Mac 后自动同步",
        codexTitle: "Codex（内环）",
        codexPercentText: "—",
        codexSubtitle: "连接 Mac 后自动同步",
        isSynced: false
    )
}

// MARK: - Composer / Agent / Effort Contracts

enum MinimalEffortLevel: String, CaseIterable, Identifiable, Hashable, Sendable {
    case auto
    case low
    case medium
    case high
    case xhigh
    case max

    var id: String { rawValue }

    var label: String {
        switch self {
        case .auto: "自动"
        case .low: "低"
        case .medium: "中"
        case .high: "高"
        case .xhigh: "极高"
        case .max: "最高"
        }
    }

    init(apiValue: String) {
        switch apiValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "low", "minimal": self = .low
        case "none", "auto", "default": self = .auto
        case "medium": self = .medium
        case "high": self = .high
        case "xhigh": self = .xhigh
        case "max": self = .max
        default: self = .auto
        }
    }
}

struct MinimalAgentOption: Identifiable, Equatable, Hashable, Sendable {
    let id: String
    /// Brand asset key: "claude", "codex", "gemini", "antigravity", "opencode", etc.
    let brand: String
    let provider: String
    let model: String
    let shortLabel: String
    let isClaude: Bool
    /// CLI driver key used by `WorkspaceStore.startSession(agent:)` (e.g. "claude", "codex", "gemini", "agy").
    let agentCLI: String
    /// Optional DailyChatModelOption.id when mapped from live Mac models.
    let dailyChatModelID: String?
    var launchModelID: String? = nil
    var supportedEfforts: [MinimalEffortLevel] = []
    var variants: [String: String] = [:]

    var effortOptions: [MinimalEffortLevel] { [.auto] + supportedEfforts }

    func validEffort(_ level: MinimalEffortLevel) -> MinimalEffortLevel {
        supportedEfforts.contains(level) ? level : .auto
    }

    var cliModel: String {
        if let launchModelID { return launchModelID }
        guard let dailyChatModelID else { return "" }
        if dailyChatModelID.hasPrefix("[") {
            return (try? JSONDecoder().decode([String].self, from: Data(dailyChatModelID.utf8)))?.last ?? ""
        }
        return dailyChatModelID
    }

    func cliEffort(_ level: MinimalEffortLevel) -> String {
        validEffort(level) == .auto ? "" : level.rawValue
    }

    var displayName: String {
        model.isEmpty ? provider : "\(provider) \(model)"
    }

    func compactPillLabel(effort: MinimalEffortLevel) -> String {
        validEffort(effort) == .auto ? shortLabel : "\(shortLabel) · \(effort.label)"
    }

    static let defaults: [MinimalAgentOption] = [
        .init(id: "claude-opus", brand: "claude", provider: "Claude", model: "Opus 4.7", shortLabel: "Opus", isClaude: true, agentCLI: "claude", dailyChatModelID: nil,
              launchModelID: "opus", supportedEfforts: [.low, .medium, .high, .max]),
        .init(id: "claude-sonnet", brand: "claude", provider: "Claude", model: "Sonnet 4.6", shortLabel: "Sonnet", isClaude: true, agentCLI: "claude", dailyChatModelID: nil,
              launchModelID: "sonnet", supportedEfforts: [.low, .medium, .high]),
        .init(id: "codex", brand: "codex", provider: "Codex", model: "GPT-5.4", shortLabel: "GPT-5.4", isClaude: false, agentCLI: "codex", dailyChatModelID: nil,
              launchModelID: "", supportedEfforts: [.low, .medium, .high, .xhigh, .max]),
        .init(id: "gemini", brand: "gemini", provider: "Gemini", model: "3 Pro", shortLabel: "Gemini", isClaude: false, agentCLI: "gemini", dailyChatModelID: nil,
              launchModelID: "", supportedEfforts: []),
        .init(id: "agy", brand: "antigravity", provider: "Antigravity", model: "Neon", shortLabel: "Neon", isClaude: false, agentCLI: "antigravity", dailyChatModelID: nil,
              launchModelID: "gemini-4-neon", supportedEfforts: [.low, .medium, .high, .xhigh]),
    ]
}

enum MinimalComposerContext: Equatable, Sendable {
    case chat
    case work
}

// MARK: - Work Home Contracts

enum MinimalWorkHomeStatus: String, Equatable, Hashable, Sendable {
    case waiting
    case running
    case failed
    case unavailable
    case done
    case idle

    var label: String {
        switch self {
        case .waiting: "待确认"
        case .running: "运行中"
        case .failed: "失败"
        case .unavailable: "不可用"
        case .done: "已完成"
        case .idle: "空闲"
        }
    }
}

enum MinimalWorkHomeTarget: Equatable, Hashable, Sendable {
    case session(id: String)
    case botConversation(id: String)
}

struct MinimalWorkHomeItem: Identifiable, Equatable, Sendable {
    let id: String
    let target: MinimalWorkHomeTarget
    let hostID: String?
    let isBot: Bool
    let title: String
    let projectLabel: String
    let hostLabel: String
    let status: MinimalWorkHomeStatus
    let timeText: String
    let sortDate: Date

    var metaMonoText: String {
        "\(projectLabel) · \(hostLabel)"
    }
}

// MARK: - New Bot Contracts

struct MinimalBotTemplate: Identifiable, Equatable, Hashable, Sendable {
    let id: String
    let label: String
    let defaultName: String
    let defaultResponsibility: String
}

// MARK: - New Work & Host Directory Browser Contracts

/// Cloud agents launch through the paired Mac. WorkHostKind.cloud remains a VM.
enum WorkCloudProvider: String, CaseIterable, Identifiable, Sendable {
    case codex
    case agy

    var id: String { rawValue }
    var name: String { self == .codex ? "Codex" : "AGY" }
    var label: String { "\(name) 云端" }

    var agent: MinimalAgentOption {
        let cli = self == .codex ? "codex" : "antigravity"
        return MinimalAgentOption(id: rawValue, brand: cli, provider: name, model: "", shortLabel: name,
                                  isClaude: false, agentCLI: cli, dailyChatModelID: nil)
    }

    func target(for project: CloudProjectRecord?) -> CloudLaunchTarget {
        CloudLaunchTarget(provider: rawValue, projectId: project?.id,
                          envId: self == .codex ? project?.codexEnvId : nil,
                          project: self == .agy ? project?.agyProject : nil)
    }
}

struct WorkEnvSelection: Equatable, Hashable, Sendable {
    var kind: WorkHostKind
    var label: String
    var hostID: String
    var cloudProvider: WorkCloudProvider? = nil

    static let localDefault = WorkEnvSelection(kind: .local, label: "此计算机", hostID: "local")
}

struct WorkDirSelection: Equatable, Hashable, Sendable {
    var name: String
    var path: String
    var isGit: Bool
    var branch: String?
}

struct MinimalDirBreadcrumb: Identifiable, Equatable, Hashable, Sendable {
    let id: String
    let label: String
    let path: String
}

struct MinimalDirEntry: Identifiable, Equatable, Hashable, Sendable {
    let id: String
    let name: String
    let path: String
    let isDirectory: Bool
    let isGit: Bool
    let gitBranch: String?
    let itemCount: Int?
    let sizeBytes: Int64?
}

struct MinimalDirBookmark: Identifiable, Equatable, Hashable, Sendable {
    let id: String
    let label: String
    let path: String
    let isRootShortcut: Bool
    let isGit: Bool
    let branch: String?
}

// MARK: - Full-Screen Search Contracts

enum MinimalSearchScope: String, CaseIterable, Identifiable, Hashable, Sendable {
    case all
    case worktree
    case bot

    var id: String { rawValue }

    var label: String {
        switch self {
        case .all: "全部"
        case .worktree: "Worktree"
        case .bot: "Bots"
        }
    }
}

enum MinimalSearchResultKind: Equatable, Hashable, Sendable {
    case workSession(sessionID: String, messageID: String?, column: SessionBoardColumn)
    case bot(conversationID: String, isRunning: Bool)
    case dailyChat(chatID: String)
    case project(projectID: String, hostID: String)
}

struct MinimalSearchItem: Identifiable, Equatable, Sendable {
    let id: String
    let kind: MinimalSearchResultKind
    let title: String
    let subtitle: String
    let isMonoSubtitle: Bool
    let timeText: String
}

// MARK: - Settings Icon & Catalog Contracts

enum MinimalSettingsIconKind: String, CaseIterable, Hashable, Sendable {
    case link
    case gear
    case cloud
    case pulse
    case doctor
    case server
    case mcp
    case spark
    case sliders
    case gauge
    case refresh
    case mic
    case bot
    case branch
    case book
    case box
    case folder
    case bolt
    case term
    case globe
    case contrast
    case lang
    case bell
    case haptics
    case shield
    case drive
    case info
}

enum MinimalSettingsRowAction: Equatable, Hashable, Sendable {
    case route(SystemRoute)
    case publicLinkPicker
    case languagePicker
    case hapticsToggle
}

struct MinimalSettingsRowItem: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    let detail: String?
    let icon: MinimalSettingsIconKind
    let warning: Bool
    let accessibilityIdentifier: String?
    let action: MinimalSettingsRowAction
}

struct MinimalSettingsSectionModel: Identifiable, Equatable, Sendable {
    let id: String
    let title: String?
    let items: [MinimalSettingsRowItem]
}

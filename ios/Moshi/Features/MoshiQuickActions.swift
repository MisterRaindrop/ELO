import UIKit

public enum MoshiQuickActionKind: String, CaseIterable, Sendable {
    case pendingBoard
    case newSession
    case dailyChat
    case voicePrompt

    private static let typePrefix = "com.misterraindrop.moshi.quick-action."

    public var title: String {
        switch self {
        case .pendingBoard: "查看待确认"
        case .newSession: "新建会话"
        case .dailyChat: "打开日常对话"
        case .voicePrompt: "语音提问"
        }
    }

    public var subtitle: String {
        switch self {
        case .pendingBoard: "打开等待确认的会话"
        case .newSession: "选择主机和工作目录"
        case .dailyChat: "继续或开始一段对话"
        case .voicePrompt: "打开听写输入"
        }
    }

    public var systemImageName: String {
        switch self {
        case .pendingBoard: "checkmark.circle"
        case .newSession: "plus.rectangle"
        case .dailyChat: "bubble.left.and.bubble.right"
        case .voicePrompt: "mic"
        }
    }

    public var deepLink: MoshiDeepLink {
        switch self {
        case .pendingBoard: .pendingBoard
        case .newSession: .newTask(hostID: nil, worktreePath: nil, prompt: nil)
        case .dailyChat: .dailyChat(id: nil, prompt: nil)
        case .voicePrompt: .voicePrompt
        }
    }

    @MainActor public init?(shortcutItem: UIApplicationShortcutItem) {
        guard shortcutItem.type.hasPrefix(Self.typePrefix) else { return nil }
        self.init(rawValue: String(shortcutItem.type.dropFirst(Self.typePrefix.count)))
    }

    @MainActor public var shortcutItem: UIApplicationShortcutItem {
        UIApplicationShortcutItem(
            type: Self.typePrefix + rawValue,
            localizedTitle: title,
            localizedSubtitle: subtitle,
            icon: UIApplicationShortcutIcon(systemImageName: systemImageName)
        )
    }

    @MainActor public static func registerShortcutItems() {
        UIApplication.shared.shortcutItems = allCases.map { $0.shortcutItem }
    }
}

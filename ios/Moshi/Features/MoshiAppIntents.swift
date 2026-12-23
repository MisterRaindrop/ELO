import AppIntents
import Foundation
import MoshiCore
import Observation

@MainActor @Observable public final class MoshiDeepLinkRouter {
    public static let shared = MoshiDeepLinkRouter()
    public private(set) var pending: [MoshiDeepLink] = []
    private var launchErrors: [String: String] = [:]

    private init() {}

    public func enqueue(_ link: MoshiDeepLink) {
        pending.append(link)
    }

    func enqueueLaunchedSession(id: String, launchError: String?) {
        launchErrors[id] = launchError
        enqueue(.session(id: id))
    }

    func takeLaunchError(for id: String) -> String? {
        launchErrors.removeValue(forKey: id)
    }

    public func dequeue() -> MoshiDeepLink? {
        guard !pending.isEmpty else { return nil }
        return pending.removeFirst()
    }
}

@available(iOS 18.0, *)
public struct OpenPendingBoardIntent: AppIntent {
    public static let title: LocalizedStringResource = "查看 Moshi 待确认"
    public static let openAppWhenRun = true
    @available(iOS 26.0, *)
    public static var supportedModes: IntentModes { .foreground }

    public init() {}

    @MainActor public func perform() async throws -> some IntentResult {
        MoshiDeepLinkRouter.shared.enqueue(.pendingBoard)
        return .result()
    }
}

@available(iOS 18.0, *)
public struct SendMoshiTaskIntent: AppIntent {
    public static let title: LocalizedStringResource = "给 Moshi 发任务"
    public static let openAppWhenRun = true
    @available(iOS 26.0, *)
    public static var supportedModes: IntentModes { .foreground }

    @Parameter(title: "内容") public var prompt: String

    public static var parameterSummary: some ParameterSummary {
        Summary("给 Moshi 发任务 \(\.$prompt)")
    }

    public init() {}

    public init(prompt: String) {
        self.prompt = prompt
    }

    @MainActor public func perform() async throws -> some IntentResult {
        MoshiDeepLinkRouter.shared.enqueue(.newTask(hostID: nil, worktreePath: nil, prompt: prompt))
        return .result()
    }
}

@available(iOS 18.0, *)
public struct OpenDailyChatIntent: AppIntent {
    public static let title: LocalizedStringResource = "打开 Moshi 对话"
    public static let openAppWhenRun = true
    @available(iOS 26.0, *)
    public static var supportedModes: IntentModes { .foreground }

    public init() {}

    @MainActor public func perform() async throws -> some IntentResult {
        MoshiDeepLinkRouter.shared.enqueue(.dailyChat(id: nil, prompt: nil))
        return .result()
    }
}

@available(iOS 18.0, *)
public enum MoshiWorkflowPresetOption: String, AppEnum {
    case review, debug, test, commit, performance, handoff

    public static let typeDisplayRepresentation: TypeDisplayRepresentation = "工程工作流"
    public static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [
        .review: "审查当前改动",
        .debug: "定位最近报错",
        .test: "补全单元测试",
        .commit: "整理提交说明",
        .performance: "排查性能瓶颈",
        .handoff: "生成交接摘要",
    ]
}

@available(iOS 18.0, *)
public struct RunWorkflowPresetIntent: AppIntent {
    public static let title: LocalizedStringResource = "运行 Moshi 工作流"
    public static let openAppWhenRun = true
    @available(iOS 26.0, *)
    public static var supportedModes: IntentModes { .foreground }

    @Parameter(title: "工作流") public var preset: MoshiWorkflowPresetOption

    public static var parameterSummary: some ParameterSummary {
        Summary("运行 Moshi 工作流 \(\.$preset)")
    }

    public init() {}

    @MainActor public func perform() async throws -> some IntentResult {
        guard let workflow = WorkflowTemplateEngine.builtInPresets.first(where: { $0.id == preset.rawValue }) else {
            throw PresetError.unavailable
        }
        let context = WorkflowTemplateContext(
            branch: "当前", directory: "任务工作目录", changedFiles: [], lastError: "", sessionName: "（待指定）"
        )
        let renderedPrompt = WorkflowTemplateEngine.render(workflow.template, context: context)
        MoshiDeepLinkRouter.shared.enqueue(.newTask(hostID: nil, worktreePath: nil, prompt: renderedPrompt))
        return .result()
    }

    private enum PresetError: LocalizedError {
        case unavailable

        var errorDescription: String? { "所选工作流不可用。" }
    }
}

@available(iOS 18.0, *)
public struct MoshiAppShortcuts: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: OpenPendingBoardIntent(),
            phrases: ["查看\(.applicationName)待确认"],
            shortTitle: "查看待确认",
            systemImageName: "checkmark.circle"
        )
        AppShortcut(
            intent: SendMoshiTaskIntent(),
            phrases: ["给\(.applicationName)发任务"],
            shortTitle: "发任务",
            systemImageName: "plus.rectangle"
        )
        AppShortcut(
            intent: OpenDailyChatIntent(),
            phrases: ["打开\(.applicationName)对话"],
            shortTitle: "打开对话",
            systemImageName: "bubble.left.and.bubble.right"
        )
        AppShortcut(
            intent: RunWorkflowPresetIntent(),
            phrases: ["用\(.applicationName)运行\(\.$preset)"],
            shortTitle: "运行工作流",
            systemImageName: "checklist"
        )
    }
}

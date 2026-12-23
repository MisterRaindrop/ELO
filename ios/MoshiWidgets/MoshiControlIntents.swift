import AppIntents
import Foundation

@available(iOS 18.0, *)
public struct OpenMoshiPendingBoardControlIntent: AppIntent {
    public static let title: LocalizedStringResource = "打开待确认看板"
    public static let openAppWhenRun = true
    @available(iOS 26.0, *)
    public static var supportedModes: IntentModes { .foreground }

    public init() {}

    @MainActor public func perform() async throws -> some IntentResult {
        try routeControl(.pendingBoard)
        return .result()
    }
}

@available(iOS 18.0, *)
public struct OpenMoshiVoicePromptControlIntent: AppIntent {
    public static let title: LocalizedStringResource = "Moshi 语音发任务"
    public static let openAppWhenRun = true
    @available(iOS 26.0, *)
    public static var supportedModes: IntentModes { .foreground }

    public init() {}

    @MainActor public func perform() async throws -> some IntentResult {
        try routeControl(.voicePrompt)
        return .result()
    }
}

@MainActor private func routeControl(_ route: MoshiWidgetStore.ControlRoute) throws {
    #if MOSHI_HOST_APP
    // The foreground intent runs in the host, where the router also wakes its active scene.
    MoshiDeepLinkRouter.shared.enqueue(route.deepLink)
    #else
    try MoshiWidgetStore.savePendingControlRoute(route)
    #endif
}

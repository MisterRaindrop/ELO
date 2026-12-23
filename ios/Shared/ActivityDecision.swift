import AppIntents
import Foundation
import os

private let decisionLog = Logger(subsystem: "com.misterraindrop.moshi", category: "outside-actions")

/// 批准 or 拒绝 on a lock-screen card or in the Dynamic Island. The system runs it
/// in the app once the phone is unlocked; the app hands it to `ActivityDecisions`.
struct DecideActivityIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "处理 Agent 的确认"
    static let isDiscoverable = false
    /// Someone holding a locked phone must not approve a command: iOS asks for Face ID or
    /// the passcode first, and only then runs it.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication
    @Parameter(title: "卡片") var activityID: String
    @Parameter(title: "批准") var approve: Bool

    init() {}
    init(activityID: String, approve: Bool) {
        self.activityID = activityID
        self.approve = approve
    }

    func perform() async throws -> some IntentResult {
        if let bundle = Bundle.main.bundleIdentifier {
            decisionLog.info("intent perform in \(bundle, privacy: .public)")
        }
        await ActivityDecisions.decide(activityID: activityID, approve: approve)
        return .result()
    }
}

/// Set by the app at launch; the widget extension only draws the buttons.
@MainActor enum ActivityDecisions {
    static var handler: ((String, Bool) async -> Void)?
    static func decide(activityID: String, approve: Bool) async {
        guard let handler else {
            decisionLog.error("no handler for a card decision")
            return
        }
        await handler(activityID, approve)
    }
}

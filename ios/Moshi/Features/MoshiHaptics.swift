import UIKit

public enum MoshiHapticEvent: Sendable {
    case send
    case approvalArrived
    case buildSucceeded
    case errorOrAbort
    case selection
}

@MainActor
enum MoshiHaptics {
    static let defaultsKey = "moshi.haptics.enabled"

    static var isEnabled: Bool {
        get {
            let defaults = UserDefaults.standard
            return defaults.object(forKey: defaultsKey) == nil || defaults.bool(forKey: defaultsKey)
        }
        set { UserDefaults.standard.set(newValue, forKey: defaultsKey) }
    }

    private static let light = UIImpactFeedbackGenerator(style: .light)
    private static let medium = UIImpactFeedbackGenerator(style: .medium)
    private static let notification = UINotificationFeedbackGenerator()
    private static let selection = UISelectionFeedbackGenerator()

    static func play(_ event: MoshiHapticEvent) {
        guard isEnabled else { return }
        switch event {
        case .send:
            light.impactOccurred()
        case .approvalArrived:
            medium.impactOccurred()
            light.prepare()
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(110)) {
                guard isEnabled else { return }
                light.impactOccurred()
            }
        case .buildSucceeded:
            notification.notificationOccurred(.success)
        case .errorOrAbort:
            notification.notificationOccurred(.error)
        case .selection:
            selection.selectionChanged()
        }
    }
}

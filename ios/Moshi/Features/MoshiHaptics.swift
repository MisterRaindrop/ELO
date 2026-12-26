import UIKit

public enum MoshiHapticEvent: Sendable, Equatable {
    case tap
    case send
    case approvalArrived
    case buildSucceeded
    case errorOrAbort
    case selection
    case warning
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
    private static var gate = Gate()

    struct Gate {
        private var previous: (event: MoshiHapticEvent, time: TimeInterval)?

        mutating func accepts(_ event: MoshiHapticEvent, enabled: Bool, now: TimeInterval) -> Bool {
            guard enabled else { previous = nil; return false }
            let pulse = event == .tap ? .send : event
            if let previous, previous.event == pulse, now - previous.time < 0.08 { return false }
            previous = (pulse, now)
            return true
        }
    }

    static func play(_ event: MoshiHapticEvent) {
        guard gate.accepts(event, enabled: isEnabled, now: ProcessInfo.processInfo.systemUptime) else { return }
        switch event {
        case .tap, .send:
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
        case .warning:
            notification.notificationOccurred(.warning)
        }
    }
}

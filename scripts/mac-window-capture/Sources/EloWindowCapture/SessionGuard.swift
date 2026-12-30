import AppKit
import CoreGraphics
import Darwin
import Foundation

struct SessionLease {
    private(set) var deadline: ContinuousClock.Instant
    private(set) var closed = false

    init(now: ContinuousClock.Instant = .now) { deadline = now + .seconds(2) }

    mutating func check(at now: ContinuousClock.Instant, renew: Bool = false) -> Bool {
        guard !closed, now < deadline else { closed = true; return false }
        if renew { deadline = now + .seconds(2) }
        return true
    }

    mutating func revoke() { closed = true }
}

/// All failure paths cross this one-way gate, including during startCapture().
/// No call to ScreenCaptureKit, AX or a suspended task is needed to cut off I/O.
final class SessionGuard: @unchecked Sendable {
    private let lock = NSLock()
    private var lease = SessionLease()
    private var close: (@Sendable () -> Void)?

    init(onClose: @escaping @Sendable () -> Void) { close = onClose }

    @discardableResult
    func check(renew: Bool = false) -> Bool {
        let active = lock.withLock { lease.check(at: .now, renew: renew) }
        if !active { revoke() }
        return active
    }

    func revoke() {
        let callback = lock.withLock {
            lease.revoke()
            defer { close = nil }
            return close
        }
        callback?()
    }
}

final class PrivacyNotifications {
    static let distributedNames = [
        "com.apple.screenIsLocked", "com.apple.screensaver.didstart", "com.apple.screensaver.willstart"
    ].map { Notification.Name($0) }
    static let workspaceNames = [
        NSWorkspace.screensDidSleepNotification, NSWorkspace.willSleepNotification,
        NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willPowerOffNotification
    ]

    private var observers: [(NotificationCenter, NSObjectProtocol)] = []

    init(session: SessionGuard, distributed: NotificationCenter = DistributedNotificationCenter.default(),
         workspace: NotificationCenter = NSWorkspace.shared.notificationCenter) {
        for name in Self.distributedNames {
            let token = distributed.addObserver(forName: name, object: nil, queue: nil) { _ in session.revoke() }
            observers.append((distributed, token))
        }
        for name in Self.workspaceNames {
            let token = workspace.addObserver(forName: name, object: nil, queue: nil) { _ in session.revoke() }
            observers.append((workspace, token))
        }
    }

    deinit {
        for (center, token) in observers { center.removeObserver(token) }
    }
}

final class SessionWatchdog {
    private let notifications: PrivacyNotifications
    private let timer: DispatchSourceTimer
    private let permissions: DispatchSourceTimer
    private let process: DispatchSourceProcess
    private var signals: [DispatchSourceSignal] = []

    init(parent: pid_t, target: TargetWindowSnapshot, session: SessionGuard) {
        notifications = PrivacyNotifications(session: session)
        let queue = DispatchQueue(label: "elo.capture.lease", qos: .userInteractive)
        timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
        process = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: queue)
        permissions = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "elo.capture.privacy", qos: .userInitiated))
        process.setEventHandler { session.revoke() }
        process.activate()
        timer.schedule(deadline: .now(), repeating: .milliseconds(50))
        timer.setEventHandler {
            if parent <= 1 || getppid() != parent { session.revoke() }
            else { session.check() }
        }
        timer.activate()
        permissions.schedule(deadline: .now(), repeating: .milliseconds(200))
        permissions.setEventHandler {
            // Runs even if a stream reconfiguration or frame callback stalls.
            if !Self.canCapture() || WindowCatalog.refresh(target) == nil { session.revoke() }
        }
        permissions.activate()

        for number in [SIGTERM, SIGINT] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: queue)
            source.setEventHandler { session.revoke() }
            source.activate()
            signals.append(source)
        }

        // Cover launches while already locked, including a lock racing setup.
        if !Self.canCapture() { session.revoke() }
    }

    static func canCapture() -> Bool {
        guard let state = CGSessionCopyCurrentDictionary() as? [String: Any],
              state[kCGSessionOnConsoleKey as String] as? Bool == true,
              state[kCGSessionLoginDoneKey as String] as? Bool == true,
              state["CGSSessionScreenIsLocked"] as? Bool != true,
              CGDisplayIsAsleep(CGMainDisplayID()) == 0,
              NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.ScreenSaver.Engine").isEmpty
        else { return false }
        return CGPreflightScreenCaptureAccess()
    }

    deinit {
        timer.cancel()
        process.cancel()
        permissions.cancel()
        signals.forEach { $0.cancel() }
    }
}

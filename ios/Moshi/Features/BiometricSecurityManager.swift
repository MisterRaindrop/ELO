import Foundation
import Observation
import LocalAuthentication
import MoshiCore

@MainActor @Observable final class BiometricSecurityManager {
    static let shared = BiometricSecurityManager()

    private enum Key {
        static let appLockEnabled = "moshi.security.appLockEnabled"
        static let approvalBiometricRequired = "moshi.security.approvalBiometricRequired"
        static let relockSeconds = "moshi.security.relockSeconds"
    }

    private static let defaultRelockSeconds = 30
    private static let relockOptions: Set<Int> = [0, 30, 60, 300]

    private let defaults: UserDefaults
    private let makeContext: @Sendable () -> LAContext
    @ObservationIgnored private var backgroundedAt: ContinuousClock.Instant?
    @ObservationIgnored private var lockGeneration: UInt64 = 0

    private(set) var appLockEnabled: Bool {
        didSet {
            defaults.set(appLockEnabled, forKey: Key.appLockEnabled)
            if !appLockEnabled {
                backgroundedAt = nil
                isLocked = false
            }
        }
    }

    private(set) var approvalBiometricRequired: Bool {
        didSet { defaults.set(approvalBiometricRequired, forKey: Key.approvalBiometricRequired) }
    }

    private var relockSeconds: Int {
        didSet { defaults.set(relockSeconds, forKey: Key.relockSeconds) }
    }

    var relockAfterBackgroundSeconds: Int {
        get { relockSeconds }
        set {
            guard Self.relockOptions.contains(newValue) else { return }
            relockSeconds = newValue
        }
    }

    private(set) var isLocked: Bool
    private(set) var isAuthenticating = false
    private(set) var lastError: String?

    convenience init(defaults: UserDefaults = .standard) {
        self.init(defaults: defaults, makeContext: { LAContext() })
    }

    init(defaults: UserDefaults, makeContext: @escaping @Sendable () -> LAContext) {
        self.makeContext = makeContext
        self.defaults = defaults
        let appLockEnabled = defaults.bool(forKey: Key.appLockEnabled)
        self.appLockEnabled = appLockEnabled
        self.approvalBiometricRequired = defaults.bool(forKey: Key.approvalBiometricRequired)
        self.isLocked = appLockEnabled

        let savedSeconds = defaults.object(forKey: Key.relockSeconds) as? Int ?? Self.defaultRelockSeconds
        self.relockSeconds = Self.relockOptions.contains(savedSeconds) ? savedSeconds : Self.defaultRelockSeconds
    }

    var canUseBiometry: Bool {
        makeContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
    }

    var biometryDisplayName: String {
        let context = makeContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else {
            return EloL10n.t("Passcode", zh: "设备密码")
        }

        switch context.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        case .opticID: return "Optic ID"
        default: return EloL10n.t("Passcode", zh: "设备密码")
        }
    }

    var requiresForegroundApproval: Bool { appLockEnabled || approvalBiometricRequired }

    var isDeviceAuthAvailable: Bool {
        makeContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
    }

    func noteEnteredBackground(at now: ContinuousClock.Instant = .now) {
        backgroundedAt = now
        lockGeneration &+= 1
        if appLockEnabled && relockAfterBackgroundSeconds == 0 {
            lockNow()
        }
    }

    func needsForegroundRelock(at now: ContinuousClock.Instant = .now) -> Bool {
        guard appLockEnabled, let backgroundedAt else { return false }
        return backgroundedAt.duration(to: now) >= .seconds(relockAfterBackgroundSeconds)
    }

    func evaluateForegroundRelock(at now: ContinuousClock.Instant = .now) {
        if needsForegroundRelock(at: now) { lockNow() }
        backgroundedAt = nil
    }

    func lockNow() {
        // An unlock already in progress cannot clear a newer lock.
        lockGeneration &+= 1
        isLocked = true
    }

    func unlockApp() async -> Bool {
        let generation = lockGeneration
        guard await authenticate(reason: EloL10n.t("Unlock ELO", zh: "解锁 ELO")), generation == lockGeneration else { return false }
        isLocked = false
        return true
    }

    func setAppLockEnabled(_ enabled: Bool, reason: String) async -> Bool {
        guard await verifyWhileUnlocked(reason: reason) else { return false }
        appLockEnabled = enabled
        return true
    }

    func setApprovalBiometricRequired(_ enabled: Bool, reason: String) async -> Bool {
        if !enabled {
            guard await verifyWhileUnlocked(reason: reason) else { return false }
        } else {
            guard !isLocked, !isAuthenticating, isDeviceAuthAvailable else { return false }
        }
        approvalBiometricRequired = enabled
        return true
    }

    func authenticateForApproval(reason: String) async -> Bool {
        guard !isLocked else { return false }
        guard approvalBiometricRequired else { return true }
        let reason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        return await verifyWhileUnlocked(reason: reason.isEmpty ? "验证身份以确认审批" : reason)
    }

    func authenticateForSecret(reason: String) async -> Bool {
        await verifyWhileUnlocked(reason: reason)
    }

    private func verifyWhileUnlocked(reason: String) async -> Bool {
        let generation = lockGeneration
        guard !isLocked, await authenticate(reason: reason) else { return false }
        return !isLocked && generation == lockGeneration
    }

    private func authenticate(reason: String) async -> Bool {
        // Keep one prompt active across both entry points. A second request can retry after it ends.
        guard !isAuthenticating, !Task.isCancelled else { return false }
        isAuthenticating = true
        lastError = nil
        defer { isAuthenticating = false }

        let failure = await Self.authenticationFailure(reason: reason, makeContext: makeContext)
        lastError = Task.isCancelled ? EloL10n.t("Authentication cancelled.", zh: "身份验证已取消。") : failure
        return lastError == nil
    }

    private nonisolated static func authenticationFailure(
        reason: String, makeContext: @Sendable () -> LAContext
    ) async -> String? {
        let attempt = AuthenticationAttempt(context: makeContext())
        let context = attempt.context
        defer { context.invalidate() }
        var availabilityError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &availabilityError) else {
            return availabilityError.map { errorMessage(for: $0) } ?? EloL10n.t("Device authentication is unavailable.", zh: "当前无法验证设备身份。")
        }

        do {
            try Task.checkCancellation()
            let authenticated = try await withTaskCancellationHandler {
                try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            } onCancel: {
                attempt.cancel()
            }
            return authenticated ? nil : EloL10n.t("Authentication failed. Try again.", zh: "身份验证失败，请重试。")
        } catch {
            return errorMessage(for: error)
        }
    }

    // Cancellation only invalidates the context, which can interrupt a pending evaluation.
    private final class AuthenticationAttempt: @unchecked Sendable {
        let context: LAContext
        init(context: LAContext) { self.context = context }

        func cancel() { context.invalidate() }
    }

    private nonisolated static func errorMessage(for error: Error) -> String {
        switch (error as? LAError)?.code {
        case .userCancel, .appCancel, .systemCancel:
            return EloL10n.t("Authentication cancelled.", zh: "身份验证已取消。")
        case .passcodeNotSet:
            return EloL10n.t("Set a device passcode in Settings.", zh: "请先在系统设置中配置设备密码。")
        case .biometryNotAvailable, .biometryNotEnrolled, .biometryLockout, .notInteractive:
            return EloL10n.t("Device authentication is unavailable.", zh: "当前无法验证设备身份。")
        default:
            return EloL10n.t("Authentication failed. Try again.", zh: "身份验证失败，请重试。")
        }
    }
}

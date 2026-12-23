import LocalAuthentication
import MoshiCore
import Synchronization
import XCTest
@testable import Moshi

@MainActor final class W09BiometricTests: XCTestCase {
    private func makeDefaults() throws -> UserDefaults {
        let suite = "W09Biometrics.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        return defaults
    }

    func testPreferencesAndRelockDeadlineArePersistedAndConsumedOnce() async throws {
        let defaults = try makeDefaults()
        defaults.set(-1, forKey: "moshi.security.relockSeconds")
        let manager = BiometricSecurityManager(defaults: defaults, makeContext: { W09Context() })
        XCTAssertEqual(manager.relockAfterBackgroundSeconds, 30)
        XCTAssertFalse(manager.requiresForegroundApproval)
        let initiallyAllowed = await manager.authenticateForApproval(reason: "")
        XCTAssertTrue(initiallyAllowed)
        let enabled = await manager.setAppLockEnabled(true, reason: "Enable")
        XCTAssertTrue(enabled)
        XCTAssertTrue(manager.requiresForegroundApproval)
        manager.relockAfterBackgroundSeconds = 60
        manager.relockAfterBackgroundSeconds = 10
        let restored = BiometricSecurityManager(defaults: defaults)
        XCTAssertTrue(restored.isLocked)
        XCTAssertEqual(restored.relockAfterBackgroundSeconds, 60)
        let now = ContinuousClock.now
        manager.noteEnteredBackground(at: now)
        XCTAssertFalse(manager.needsForegroundRelock(at: now + .seconds(59)))
        XCTAssertTrue(manager.needsForegroundRelock(at: now + .seconds(60)))
        manager.evaluateForegroundRelock(at: now + .seconds(59))
        XCTAssertFalse(manager.needsForegroundRelock(at: now + .seconds(90)))
        manager.noteEnteredBackground(at: now)
        manager.evaluateForegroundRelock(at: now + .seconds(60))
        XCTAssertTrue(manager.isLocked)
        let lockedApproval = await manager.authenticateForApproval(reason: "Approve")
        let lockedSecret = await manager.authenticateForSecret(reason: "Read")
        let changed = await manager.setApprovalBiometricRequired(true, reason: "Enable")
        XCTAssertFalse(lockedApproval || lockedSecret || changed)
        let unlocked = await manager.unlockApp()
        XCTAssertTrue(unlocked)
        manager.relockAfterBackgroundSeconds = 0
        manager.noteEnteredBackground()
        XCTAssertTrue(manager.isLocked)
        _ = await manager.unlockApp()
        let disabled = await manager.setAppLockEnabled(false, reason: "Disable")
        XCTAssertTrue(disabled && !manager.isLocked && !manager.needsForegroundRelock())
    }

    func testApprovalVerificationUsesDefaultReasonAndCanBeDisabled() async throws {
        let context = W09Context()
        let manager = BiometricSecurityManager(defaults: try makeDefaults(), makeContext: { context })
        let enabled = await manager.setApprovalBiometricRequired(true, reason: "")
        XCTAssertTrue(enabled && manager.requiresForegroundApproval)
        let approved = await manager.authenticateForApproval(reason: " \n")
        XCTAssertTrue(approved)
        XCTAssertEqual(context.reasons.withLock { $0 }, ["验证身份以确认审批"])
        let disabled = await manager.setApprovalBiometricRequired(false, reason: "Disable")
        XCTAssertTrue(disabled)
        XCTAssertFalse(manager.requiresForegroundApproval)
        XCTAssertEqual(context.reasons.withLock { $0.last }, "Disable")
        XCTAssertTrue(context.invalidated.withLock { $0 })
    }

    func testBiometryNamesAndAuthenticationFailures() async throws {
        let defaults = try makeDefaults()
        let passcode = EloL10n.t("Passcode", zh: "设备密码")
        for (type, name) in [(LABiometryType.faceID, "Face ID"), (.touchID, "Touch ID"), (.opticID, "Optic ID"), (.none, passcode)] {
            let manager = BiometricSecurityManager(defaults: defaults, makeContext: { W09Context(type: type) })
            XCTAssertTrue(manager.canUseBiometry)
            XCTAssertEqual(manager.biometryDisplayName, name)
        }
        let unavailable = EloL10n.t("Device authentication is unavailable.", zh: "当前无法验证设备身份。")
        let failed = EloL10n.t("Authentication failed. Try again.", zh: "身份验证失败，请重试。")
        let cases: [(LAError.Code?, String)] = [
            (.userCancel, EloL10n.t("Authentication cancelled.", zh: "身份验证已取消。")),
            (.passcodeNotSet, EloL10n.t("Set a device passcode in Settings.", zh: "请先在系统设置中配置设备密码。")),
            (.biometryNotEnrolled, unavailable), (.authenticationFailed, failed), (nil, failed),
        ]
        for (code, expected) in cases {
            let manager = BiometricSecurityManager(defaults: defaults, makeContext: { W09Context(failure: code, success: false) })
            let verified = await manager.authenticateForSecret(reason: "Verify")
            XCTAssertFalse(verified || manager.isAuthenticating)
            XCTAssertEqual(manager.lastError, expected)
        }
        let missing = BiometricSecurityManager(defaults: defaults, makeContext: { W09Context(available: false) })
        XCTAssertFalse(missing.isDeviceAuthAvailable || missing.canUseBiometry)
        XCTAssertEqual(missing.biometryDisplayName, passcode)
        let verified = await missing.authenticateForSecret(reason: "Check")
        XCTAssertFalse(verified)
        XCTAssertEqual(missing.lastError, unavailable)
    }

    func testOverlappingPromptAndLateUnlockCannotClearNewerLock() async throws {
        let context = W09Context(hold: true)
        let manager = BiometricSecurityManager(defaults: try makeDefaults(), makeContext: { context })
        manager.lockNow()
        let unlock = Task { await manager.unlockApp() }
        await fulfillment(of: [context.started], timeout: 2)
        XCTAssertTrue(manager.isAuthenticating)
        let concurrent = await manager.unlockApp()
        XCTAssertFalse(concurrent)
        manager.lockNow()
        context.complete()
        let unlocked = await unlock.value
        XCTAssertFalse(unlocked)
        XCTAssertTrue(manager.isLocked)
        XCTAssertEqual(context.reasons.withLock { $0.count }, 1)
    }

    func testCancellationInvalidatesPendingPrompt() async throws {
        let context = W09Context(hold: true)
        let manager = BiometricSecurityManager(defaults: try makeDefaults(), makeContext: { context })
        let verification = Task { await manager.authenticateForSecret(reason: "Check") }
        await fulfillment(of: [context.started], timeout: 2)
        verification.cancel()
        let verified = await verification.value
        XCTAssertFalse(verified)
        XCTAssertTrue(context.invalidated.withLock { $0 })
        XCTAssertEqual(manager.lastError, EloL10n.t("Authentication cancelled.", zh: "身份验证已取消。"))
    }
}

private final class W09Context: LAContext, @unchecked Sendable {
    private let type: LABiometryType
    private let available: Bool
    private let failure: LAError.Code?
    private let success: Bool
    private let hold: Bool
    let started = XCTestExpectation(description: "Device authentication requested")
    let reasons = Mutex<[String]>([])
    let invalidated = Mutex(false)
    private let callback = Mutex<(@Sendable (Bool, Error?) -> Void)?>(nil)

    init(type: LABiometryType = .faceID, available: Bool = true, failure: LAError.Code? = nil,
         success: Bool = true, hold: Bool = false) {
        self.type = type
        self.available = available
        self.failure = failure
        self.success = success
        self.hold = hold
        super.init()
    }

    override var biometryType: LABiometryType { type }

    override func canEvaluatePolicy(_ policy: LAPolicy, error: NSErrorPointer) -> Bool {
        if !available { error?.pointee = NSError(domain: LAError.errorDomain, code: LAError.Code.biometryNotAvailable.rawValue) }
        return available
    }

    override func evaluatePolicy(_ policy: LAPolicy, localizedReason: String, reply: @escaping @Sendable (Bool, Error?) -> Void) {
        reasons.withLock { $0.append(localizedReason) }
        if hold {
            callback.withLock { $0 = reply }
            started.fulfill()
        } else {
            reply(success, failure.map { NSError(domain: LAError.errorDomain, code: $0.rawValue) })
        }
    }

    func complete() {
        let reply = callback.withLock { value in
            defer { value = nil }
            return value
        }
        reply?(success, nil)
    }

    override func invalidate() {
        invalidated.withLock { $0 = true }
        complete()
    }
}

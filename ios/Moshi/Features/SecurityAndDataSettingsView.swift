import SwiftUI
import UIKit
import MoshiCore

/// Native iOS settings for #9 Biometric App Lock / Approval Protection
/// and #11 Cellular Data Saver. Strict monochrome OLED palette (zero blue).
struct SecurityAndDataSettingsView: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private var security: BiometricSecurityManager { .shared }
    private var dataSaver: MobileDataSaver { .shared }

    @State private var isVerifyingEnable = false
    @State private var authError: String?

    init() {}

    var body: some View {
        List {
            securitySection
            cellularDataSaverSection
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("Privacy & Data Saver", zh: "隐私锁与省流"))
        .navigationBarTitleDisplayMode(.inline)
    }

    // MARK: - Section 1: Security & Biometrics

    @ViewBuilder
    private var securitySection: some View {
        let biometryName = SecurityLockHelpers.resolvedBiometryName(security.biometryDisplayName, lang: lang)
        let biometryIcon = SecurityLockHelpers.biometrySymbol(for: security.biometryDisplayName)

        Section {
            if let authError, !authError.isEmpty {
                authErrorBanner(authError)
            }

            Toggle(isOn: Binding(
                get: { security.appLockEnabled },
                set: { next in handleAppLockToggle(next) }
            )) {
                rowLabel(
                    symbol: biometryIcon,
                    dimmed: !security.isDeviceAuthAvailable,
                    title: lang.t(
                        "Enable \(biometryName) App Lock",
                        zh: "开启 \(biometryName) 应用锁"
                    ),
                    subtitle: security.isDeviceAuthAvailable
                        ? lang.t(
                            "Require identity check when opening or returning to ELO.",
                            zh: "打开或切回 ELO 时需要验证身份"
                        )
                        : lang.t(
                            "Set up Face ID, Touch ID, or a passcode in iOS Settings first.",
                            zh: "请先在系统设置中开启面容 ID、触控 ID 或锁屏密码"
                        ),
                    busy: isVerifyingEnable
                )
            }
            .tint(palette.switchOn)
            .disabled(isVerifyingEnable)
            .listRowBackground(palette.settingsCard)
            .accessibilityIdentifier("security.appLockEnabled")

            if security.appLockEnabled {
                HStack(spacing: 12) {
                    RowGlyph(symbol: "timer")
                    rowText(title: lang.t("Auto-Lock in Background", zh: "退到后台自动锁定"))
                    Spacer(minLength: 8)
                    relockMenu
                }
                .frame(minHeight: Self.singleLineRowHeight)
                .listRowBackground(palette.settingsCard)

                Button {
                    Haptics.tap()
                    authError = nil
                    security.lockNow()
                } label: {
                    HStack(spacing: 12) {
                        RowGlyph(symbol: "lock")
                        rowText(title: lang.t("Test Lock Now", zh: "立即锁定测试"))
                        Spacer(minLength: 8)
                        Text(lang.t("Lock", zh: "锁定"))
                            .font(EloTypography.settingsBadge)
                            .foregroundStyle(palette.ink2)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(palette.fill, in: Capsule())
                    }
                    .frame(minHeight: Self.singleLineRowHeight)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .listRowBackground(palette.settingsCard)
                .accessibilityIdentifier("security.lockNowTest")
            }

            Toggle(isOn: Binding(
                get: { security.approvalBiometricRequired },
                set: { next in handleApprovalBiometricToggle(next) }
            )) {
                rowLabel(
                    symbol: "checkmark.shield",
                    dimmed: !security.isDeviceAuthAvailable,
                    title: lang.t("Biometric Check for High-Risk Approvals", zh: "高危审批前二次生物识别"),
                    subtitle: lang.t(
                        "Confirm with \(biometryName) before approving sensitive actions.",
                        zh: "执行高危审批前再次验证 \(biometryName)"
                    )
                )
            }
            .tint(palette.switchOn)
            .listRowBackground(palette.settingsCard)
            .disabled(isVerifyingEnable)
            .accessibilityIdentifier("security.approvalBiometricRequired")
        } header: {
            EloSettingsSectionHeader(lang.t("Security & Biometrics", zh: "隐私与生物识别锁"))
        } footer: {
            EloSettingsSectionFooter(lang.t(
                "Approvals for remote terminal commands and connector access require biometric confirmation to prevent accidental taps.",
                zh: "开启高危审批二次生物识别后，批准远端终端命令和连接器访问前需再次验证身份，防止误触授权。"
            ))
        }
    }

    // MARK: - Section 2: Cellular Data Saver

    @ViewBuilder
    private var cellularDataSaverSection: some View {
        let onCellular = dataSaver.isOnCellular
        let summaryLabel = resolvedNetworkSummaryLabel
        let savingActive = dataSaver.shouldSuppressAutoImages || dataSaver.shouldSuppressAutoAiSummary

        Section {
            HStack(spacing: 12) {
                // Same 22 pt column as `RowGlyph`, so this title lines up with the rows below.
                Circle()
                    .fill(onCellular ? palette.dotWait : palette.dotOk)
                    .frame(width: 7.5, height: 7.5)
                    .frame(width: 22)
                    .accessibilityHidden(true)

                rowText(title: summaryLabel, subtitle: networkDetailCaption)

                Spacer(minLength: 8)

                if savingActive {
                    Text(lang.t("Saving", zh: "省流中"))
                        .font(EloTypography.settingsBadge)
                        .foregroundStyle(palette.need)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(palette.needBackground, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.needLine, lineWidth: 0.5))
                        .fixedSize()
                }
            }
            .padding(.vertical, 2)
            .accessibilityElement(children: .combine)
            .listRowBackground(palette.settingsCard)
            .accessibilityIdentifier("dataSaver.networkStatus")

            Toggle(isOn: Binding(
                get: { dataSaver.enabled },
                set: { next in
                    Haptics.select()
                    withAnimation(.easeInOut(duration: 0.2)) {
                        dataSaver.enabled = next
                    }
                }
            )) {
                rowLabel(
                    symbol: "antenna.radiowaves.left.and.right",
                    title: lang.t("Enable Cellular Data Saver", zh: "启用蜂窝省流模式"),
                    subtitle: lang.t(
                        "Reduce background traffic automatically when off Wi-Fi.",
                        zh: "切换到蜂窝移动网络时自动减少非必要流量消耗"
                    )
                )
            }
            .tint(palette.switchOn)
            .listRowBackground(palette.settingsCard)
            .accessibilityIdentifier("dataSaver.enabled")

            if dataSaver.enabled {
                Toggle(isOn: Binding(
                    get: { dataSaver.disableAutoImagesOnCellular },
                    set: { next in
                        Haptics.select()
                        dataSaver.disableAutoImagesOnCellular = next
                    }
                )) {
                    rowLabel(
                        symbol: "photo",
                        dimmed: !dataSaver.disableAutoImagesOnCellular,
                        title: lang.t(
                            "Skip Auto Session Image Thumbnails on Cellular",
                            zh: "蜂窝下不自动加载会话图片缩略图"
                        ),
                        subtitle: lang.t(
                            "Tap any image placeholder to load on demand.",
                            zh: "需要查看时仍可随时点击手动加载"
                        )
                    )
                }
                .tint(palette.switchOn)
                .listRowBackground(palette.settingsCard)
                .accessibilityIdentifier("dataSaver.disableAutoImages")

                Toggle(isOn: Binding(
                    get: { dataSaver.disableAutoAiSummaryOnCellular },
                    set: { next in
                        Haptics.select()
                        dataSaver.disableAutoAiSummaryOnCellular = next
                    }
                )) {
                    rowLabel(
                        symbol: "sparkles",
                        dimmed: !dataSaver.disableAutoAiSummaryOnCellular,
                        title: lang.t(
                            "Skip Auto Inbox AI Summaries on Cellular",
                            zh: "蜂窝下不自动触发收件箱 AI 摘要"
                        ),
                        subtitle: lang.t(
                            "You can still generate summaries manually anytime.",
                            zh: "仍可随时手动点击触发摘要生成"
                        )
                    )
                }
                .tint(palette.switchOn)
                .listRowBackground(palette.settingsCard)
                .accessibilityIdentifier("dataSaver.disableAutoAiSummary")
            }
        } header: {
            EloSettingsSectionHeader(lang.t("Cellular Data Saver", zh: "移动网络省流"))
        } footer: {
            EloSettingsSectionFooter(lang.t(
                "On cellular, tap a thumbnail to load it manually.",
                zh: "使用蜂窝网络时，可点击缩略图手动加载。"
            ))
        }
    }

    // MARK: - Row Building Blocks

    /// One-line rows get the content height of a switch, so they sit level with the toggle rows.
    private static let singleLineRowHeight: CGFloat = 30

    /// The label every row on this page shares: a 22 pt glyph column, then one type ramp.
    private func rowLabel(
        symbol: String,
        dimmed: Bool = false,
        title: String,
        subtitle: String? = nil,
        busy: Bool = false
    ) -> some View {
        HStack(spacing: 12) {
            RowGlyph(symbol: symbol, dimmed: dimmed)
            rowText(title: title, subtitle: subtitle, busy: busy)
        }
        .padding(.vertical, 2)
    }

    private func rowText(title: String, subtitle: String? = nil, busy: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(title)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                if busy {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(palette.secondary)
                }
            }
            if let subtitle {
                Text(subtitle)
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineSpacing(1.5)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func authErrorBanner(_ message: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(palette.bad)
                .frame(width: 22)
            Text(message)
                .font(EloTypography.settingsValue)
                .foregroundStyle(palette.bad)
                .lineSpacing(1.5)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button {
                withAnimation(.easeOut(duration: 0.15)) { self.authError = nil }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
        }
        .padding(.vertical, 2)
        .listRowBackground(palette.badBackground)
    }

    /// The relock delay as a menu with a label drawn here, so its value stays on the
    /// 13 pt settings scale; a menu-style `Picker` picks the size of its value itself.
    private var relockMenu: some View {
        let title = lang.t("Auto-Lock in Background", zh: "退到后台自动锁定")
        let selection = Binding(
            get: { security.relockAfterBackgroundSeconds },
            set: { next in
                Haptics.select()
                security.relockAfterBackgroundSeconds = next
            }
        )
        let current = Self.relockOptions.first { $0.seconds == selection.wrappedValue }?.label(in: lang) ?? ""
        return Menu {
            Picker(title, selection: selection) {
                ForEach(Self.relockOptions, id: \.seconds) { option in
                    Text(option.label(in: lang)).tag(option.seconds)
                }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } label: {
            HStack(spacing: 4) {
                Text(current)
                    .font(EloTypography.settingsValue.monospacedDigit())
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 9.5, weight: .semibold))
            }
            .foregroundStyle(palette.ink2)
            .padding(.leading, 12)
            .frame(minHeight: Self.singleLineRowHeight)
            .contentShape(Rectangle())
        }
        .menuOrder(.fixed)
        .accessibilityLabel(title)
        .accessibilityValue(current)
        .accessibilityIdentifier("security.relockDelay")
    }

    // MARK: - Helpers & Actions

    private var resolvedNetworkSummaryLabel: String {
        dataSaver.isOnCellular
            ? lang.t("Cellular Network", zh: "当前为蜂窝网络")
            : lang.t("Wi-Fi / Wired", zh: "Wi-Fi / 有线")
    }

    private var networkDetailCaption: String {
        if dataSaver.isOnCellular {
            if dataSaver.enabled {
                return lang.t(
                    "Cellular detected · data saver rules are active.",
                    zh: "已识别蜂窝网络 · 省流策略已生效"
                )
            }
            return dataSaver.isExpensive
                ? lang.t("Cellular (metered) · data saver is off.", zh: "蜂窝计费网络 · 当前未开启省流")
                : lang.t("Cellular connected · data saver is off.", zh: "当前使用蜂窝网络 · 未开启省流")
        }
        if dataSaver.isExpensive {
            return lang.t(
                "Personal hotspot or low-data network detected.",
                zh: "当前网络为个人热点或低数据模式"
            )
        }
        return lang.t(
            "Wi-Fi / wired connection · automatic loading runs normally.",
            zh: "Wi-Fi / 有线网络下不限制自动加载"
        )
    }

    private func handleAppLockToggle(_ enabled: Bool) {
        guard !isVerifyingEnable else { return }
        isVerifyingEnable = true
        authError = nil
        let reason = enabled
            ? lang.t("Verify your identity to enable ELO App Lock", zh: "验证身份以开启 ELO 应用锁")
            : lang.t("Verify your identity to disable ELO App Lock", zh: "验证身份以关闭 ELO 应用锁")
        Task {
            defer { isVerifyingEnable = false }
            if await security.setAppLockEnabled(enabled, reason: reason) {
                Haptics.success()
            } else {
                authError = security.lastError
                Haptics.warning()
            }
        }
    }

    private func handleApprovalBiometricToggle(_ enabled: Bool) {
        guard !isVerifyingEnable else { return }
        isVerifyingEnable = true
        authError = nil
        Task {
            defer { isVerifyingEnable = false }
            let reason = lang.t("Verify your identity to disable approval verification", zh: "验证身份以关闭审批二次验证")
            if await security.setApprovalBiometricRequired(enabled, reason: reason) {
                Haptics.select()
            } else {
                authError = security.lastError ?? lang.t(
                    "Configure Face ID, Touch ID, or a device passcode in iOS Settings.",
                    zh: "请先在系统设置中配置生物识别或锁屏密码。"
                )
                Haptics.warning()
            }
        }
    }

    private struct RelockOption {
        let seconds: Int
        let en: String
        let zh: String

        func label(in lang: ResolvedAppLanguage) -> String {
            lang.t(en, zh: zh)
        }
    }

    private static let relockOptions: [RelockOption] = [
        RelockOption(seconds: 0, en: "Immediately", zh: "立即"),
        RelockOption(seconds: 30, en: "30 sec", zh: "30 秒"),
        RelockOption(seconds: 60, en: "1 min", zh: "1 分钟"),
        RelockOption(seconds: 300, en: "5 min", zh: "5 分钟")
    ]

}

// MARK: - Full-Screen OLED Lock Curtain

/// A scene window covers sheets, full-screen presentations, and the voice overlay.
struct AppLockWindow: UIViewRepresentable {
    let locked: Bool
    let phase: ScenePhase
    let palette: Palette
    let language: ResolvedAppLanguage

    func makeUIView(context: Context) -> Anchor { Anchor() }

    func updateUIView(_ view: Anchor, context: Context) {
        view.locked = locked
        view.phase = phase
        view.palette = palette
        view.language = language
        view.updateCurtain()
    }

    final class Anchor: UIView {
        var locked = false
        var phase: ScenePhase = .inactive
        var palette: Palette?
        var language: ResolvedAppLanguage?
        private var curtain: UIWindow?
        private weak var previousKeyWindow: UIWindow?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            updateCurtain()
        }

        func updateCurtain() {
            guard let scene = window?.windowScene, let palette, let language,
                  locked || phase != .active else {
                if curtain?.isKeyWindow == true { previousKeyWindow?.makeKey() }
                curtain?.isHidden = true
                curtain = nil
                return
            }

            let content = AppLockOverlayView(locked: locked, active: phase == .active,
                                             palette: palette, lang: language)
            let overlay: UIWindow
            if let curtain, let host = curtain.rootViewController as? UIHostingController<AppLockOverlayView> {
                overlay = curtain
                host.rootView = content
            } else {
                let host = UIHostingController(rootView: content)
                overlay = UIWindow(windowScene: scene)
                overlay.rootViewController = host
                overlay.windowLevel = .alert + 2
                overlay.accessibilityViewIsModal = true
                curtain = overlay
            }
            overlay.isHidden = false
            if locked && phase == .active && !overlay.isKeyWindow {
                previousKeyWindow = scene.keyWindow ?? window
                overlay.makeKey()
            }
        }
    }
}

private struct AppLockOverlayView: View {
    let locked: Bool
    let active: Bool
    let palette: Palette
    let lang: ResolvedAppLanguage

    private var security: BiometricSecurityManager { .shared }
    @State private var hasAutoPromptedCurrentLock = false

    var body: some View {
        Group {
            if locked {
                lockCurtain
            } else {
                palette.background.ignoresSafeArea()
            }
        }
        .environment(\.moshiPalette, palette)
        .onChange(of: locked) { _, locked in
            if !locked { hasAutoPromptedCurrentLock = false }
        }
        .onChange(of: locked && active, initial: true) { _, shouldPrompt in
            guard shouldPrompt, !hasAutoPromptedCurrentLock, !security.isAuthenticating, security.canUseBiometry else { return }
            hasAutoPromptedCurrentLock = true
            // LocalAuthentication can temporarily make the scene inactive.
            Task { await performUnlock() }
        }
    }

    @ViewBuilder
    private var lockCurtain: some View {
        let biometryName = SecurityLockHelpers.resolvedBiometryName(security.biometryDisplayName, lang: lang)
        let biometryIcon = SecurityLockHelpers.biometrySymbol(for: security.biometryDisplayName)

        ZStack {
            palette.background
                .ignoresSafeArea()

            VStack(spacing: 0) {
                Spacer(minLength: 48)

                VStack(spacing: 20) {
                    eloLockEmblem

                    VStack(spacing: 8) {
                        Text(lang.t("ELO is Locked", zh: "ELO 已锁定"))
                            .font(.title2.weight(.semibold))
                            .foregroundStyle(palette.ink)

                        Text(lang.t(
                            "Verify your identity to view terminals and sessions.",
                            zh: "验证身份以继续查看终端与会话"
                        ))
                        .font(.subheadline)
                        .foregroundStyle(palette.secondary)
                        .multilineTextAlignment(.center)
                    }

                    if let errorText = security.lastError?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !errorText.isEmpty {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.circle")
                                .font(.caption)
                            Text(errorText)
                                .font(.footnote)
                                .multilineTextAlignment(.center)
                        }
                        .foregroundStyle(palette.secondary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(palette.fill, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
                        .padding(.top, 4)
                        .accessibilityIdentifier("appLock.error")
                    }
                }
                .padding(.horizontal, 32)

                Spacer(minLength: 48)

                Button {
                    Haptics.tap()
                    Task { await performUnlock() }
                } label: {
                    HStack(spacing: 8) {
                        if security.isAuthenticating {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.onAccent)
                            Text(lang.t("Authenticating…", zh: "正在验证…"))
                        } else {
                            Image(systemName: biometryIcon)
                                .font(.body.weight(.semibold))
                            Text(lang.t(
                                "Unlock with \(biometryName)",
                                zh: "使用 \(biometryName) 解锁"
                            ))
                        }
                    }
                    .padding(.horizontal, 20)
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(security.isAuthenticating)
                .frame(maxWidth: 320)
                .padding(.horizontal, 28)
                .padding(.bottom, 40)
                .accessibilityIdentifier("appLock.unlockButton")
            }
        }
        .contentShape(Rectangle())
        .privacySensitive()
        .accessibilityAddTraits(.isModal)
        .accessibilityIdentifier("appLock.overlay")
        .zIndex(999)
    }

    private var eloLockEmblem: some View {
        ZStack(alignment: .bottomTrailing) {
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .fill(palette.fill)
                .frame(width: 78, height: 78)
                .overlay(
                    RoundedRectangle(cornerRadius: 22, style: .continuous)
                        .strokeBorder(palette.line, lineWidth: 0.5)
                )
                .overlay {
                    Text("ELO")
                        .font(.system(size: 22, weight: .bold, design: .rounded))
                        .tracking(2)
                        .foregroundStyle(palette.ink)
                }

            ZStack {
                Circle()
                    .fill(palette.background)
                    .frame(width: 30, height: 30)
                Circle()
                    .fill(palette.accent)
                    .frame(width: 24, height: 24)
                Image(systemName: "lock.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.onAccent)
            }
            .offset(x: 6, y: 6)
        }
        .accessibilityHidden(true)
    }

    private func performUnlock() async {
        security.evaluateForegroundRelock()
        guard security.isLocked else { return }
        let unlocked = await security.unlockApp()
        if unlocked {
            Haptics.success()
        } else if security.lastError != nil {
            Haptics.warning()
        }
    }
}

// MARK: - Shared Private Helpers

private enum SecurityLockHelpers {
    static func resolvedBiometryName(_ raw: String, lang: ResolvedAppLanguage) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? lang.t("Biometrics", zh: "生物识别") : trimmed
    }

    static func biometrySymbol(for displayName: String) -> String {
        let lowered = displayName.lowercased()
        if lowered.contains("face") || displayName.contains("面容") {
            return "faceid"
        }
        if lowered.contains("touch") || displayName.contains("触控") || displayName.contains("指纹") {
            return "touchid"
        }
        if lowered.contains("optic") || displayName.contains("视控") {
            return "opticid"
        }
        return "lock.shield"
    }
}

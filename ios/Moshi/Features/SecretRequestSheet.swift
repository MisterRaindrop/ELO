import MoshiCore
import SwiftUI

/// Native modal sheet for fulfilling or declining out-of-band private secret requests
/// from a paired Mac host without ever passing secrets through chat transcripts.
struct SecretRequestSheet: View {
    @ObservedObject var store: SecretRequestStore

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @State private var secretValue = ""
    @State private var isSecretVisible = false
    @State private var saveToKeychain = false
    @State private var submissionTask: Task<Void, Never>?
    @FocusState private var isInputFocused: Bool

    private var activeItem: SecretRequestItem? { store.activeRequest }
    private var totalPending: Int { store.pendingRequests.count }
    private var isBusy: Bool { store.isSubmitting || submissionTask != nil }

    var body: some View {
        NavigationStack {
            Group {
                if let item = activeItem {
                    requestContent(for: item)
                } else {
                    ContentUnavailableView(
                        lang.t("No Pending Secret Requests", zh: "暂无待处理密钥请求"),
                        systemImage: "checkmark.shield",
                        description: Text(lang.t(
                            "All pending requests have been resolved.",
                            zh: "所有密钥请求已处理完成。"
                        ))
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(palette.sheet)
                }
            }
            .navigationTitle(lang.t("Secret Request", zh: "私密密钥请求"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.t("Later", zh: "稍后")) {
                        clearSensitiveState()
                        dismiss()
                    }
                    .disabled(isBusy)
                    .accessibilityIdentifier("secret.later")
                }

                if totalPending > 1 {
                    ToolbarItem(placement: .topBarTrailing) {
                        Text("1 / \(totalPending)")
                            .font(.caption.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(palette.need)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(palette.needBackground, in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.needLine, lineWidth: 0.5))
                            .accessibilityLabel(lang.t(
                                "Request 1 of \(totalPending)",
                                zh: "第 1 个请求，共 \(totalPending) 个"
                            ))
                            .accessibilityIdentifier("secret.queueCount")
                    }
                }
            }
        }
        .interactiveDismissDisabled(store.isSubmitting)
        .onChange(of: activeItem?.id) { _, newID in
            cancelSubmission()
            if newID == nil {
                dismiss()
            }
        }
        .overlay {
            if scenePhase != .active {
                palette.sheet.ignoresSafeArea().accessibilityHidden(true)
            }
        }
        .accessibilityHidden(scenePhase != .active)
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                isSecretVisible = false
                isInputFocused = false
            }
            if phase == .background { cancelSubmission() }
        }
        .onDisappear { cancelSubmission() }
    }

    @ViewBuilder
    private func requestContent(for item: SecretRequestItem) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                securityHeaderBadge
                metadataCard(for: item)

                if let error = store.lastError, !error.isEmpty {
                    errorBanner(error)
                }

                if item.savedKeychainAvailable {
                    savedKeychainCard(for: item)
                    manualEntryDivider
                }

                directInputCard(for: item)
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 24)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(palette.sheet)
        .safeAreaInset(edge: .bottom) {
            bottomActionBar(for: item)
        }
    }

    // MARK: - Sections

    private var securityHeaderBadge: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return HStack(spacing: 12) {
            Image(systemName: "lock.shield.fill")
                .font(.system(size: 20, weight: .semibold))
                .foregroundStyle(palette.ok)
                .frame(width: 36, height: 36)
                .background(palette.ok.opacity(0.14), in: Circle())
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                Text(lang.t(
                    "Private Secret Request — Never enters chat history",
                    zh: "私密密钥请求 · 绝不进入对话记录"
                ))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)

                Text(lang.t(
                    "Delivered directly to your Mac over the encrypted bridge.",
                    zh: "通过加密通道直达你的 Mac，不会写入消息上下文。"
                ))
                .font(.caption)
                .foregroundStyle(palette.secondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(.ultraThinMaterial, in: shape)
        .background(palette.okBackground.opacity(0.55), in: shape)
        .overlay(shape.strokeBorder(palette.ok.opacity(0.32), lineWidth: 0.75))
        .accessibilityElement(children: .combine)
    }

    private func metadataCard(for item: SecretRequestItem) -> some View {
        let displayTitle = item.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? item.name
            : item.label
        let trimmedReason = item.reason?.trimmingCharacters(in: .whitespacesAndNewlines)

        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 8) {
                Label {
                    Text(item.callerLabel)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                } icon: {
                    Image(systemName: "terminal")
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(palette.ink2)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(palette.fill, in: Capsule())

                Spacer(minLength: 8)

                SecretRequestCountdownBadge(
                    expiresAt: item.expiresAt,
                    ttlSeconds: item.ttlSeconds
                )
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(displayTitle)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)

                if !item.name.isEmpty, item.name != displayTitle {
                    Text(item.name)
                        .font(.caption.monospaced())
                        .foregroundStyle(palette.secondary)
                }
            }

            if let reason = trimmedReason, !reason.isEmpty {
                Text(reason)
                    .font(.subheadline)
                    .foregroundStyle(palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            SecretMetadataFlowLayout(spacing: 8) {
                if let envVar = item.envVar?.trimmingCharacters(in: .whitespacesAndNewlines), !envVar.isEmpty {
                    metadataChip(
                        icon: "chevron.left.forwardslash.chevron.right",
                        text: envVar,
                        monospaced: true
                    )
                }

                metadataChip(
                    icon: item.delivery.symbolName,
                    text: item.delivery.localizedLabel(in: lang),
                    monospaced: false
                )

                metadataChip(
                    icon: "clock",
                    text: lang.t(
                        "TTL \(SecretRequestFormatting.formatTTL(item.ttlSeconds, in: lang))",
                        zh: "有效期 \(SecretRequestFormatting.formatTTL(item.ttlSeconds, in: lang))"
                    ),
                    monospaced: false
                )
            }
        }
        .padding(16)
        .glassSurface(radius: 18)
    }

    private func metadataChip(icon: String, text: String, monospaced: Bool) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(palette.secondary)
                .accessibilityHidden(true)
            Text(text)
                .font(monospaced ? .caption.monospaced().weight(.medium) : .caption.weight(.medium))
                .foregroundStyle(palette.ink2)
                .lineLimit(1)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(palette.fill, in: Capsule())
        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
    }

    private func errorBanner(_ message: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.subheadline)
                .foregroundStyle(palette.bad)
                .accessibilityHidden(true)
            Text(message)
                .font(.footnote.weight(.medium))
                .foregroundStyle(palette.bad)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(palette.badBackground, in: shape)
        .overlay(shape.strokeBorder(palette.bad.opacity(0.32), lineWidth: 0.75))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("secret.errorBanner")
    }

    private func savedKeychainCard(for item: SecretRequestItem) -> some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: "lock.laptopcomputer")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .frame(width: 34, height: 34)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.t("Saved Mac Keychain Secret Available", zh: "Mac 钥匙串已有保存的密钥"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    Text(lang.t(
                        "Authorize Mac to read it locally — the secret never crosses your phone.",
                        zh: "授权 Mac 本地读取并交付，密钥不会经过手机。"
                    ))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }

            Button {
                submitSavedKeychain(item)
            } label: {
                HStack(spacing: 8) {
                    if isBusy {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.onAccent)
                    } else {
                        Image(systemName: "key.fill")
                            .font(.subheadline.weight(.semibold))
                    }
                    Text(lang.t("Use Saved Mac Keychain Secret", zh: "使用 Mac 钥匙串已存密钥"))
                }
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(isBusy)
            .accessibilityIdentifier("secret.useSavedKeychain")
        }
        .padding(16)
        .background(.ultraThinMaterial, in: shape)
        .background(palette.card.opacity(0.85), in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.75))
        .shadow(color: palette.shadow, radius: 10, y: 3)
    }

    private var manualEntryDivider: some View {
        HStack(spacing: 10) {
            Rectangle().fill(palette.line).frame(height: 0.5)
            Text(lang.t("Or enter a new value", zh: "或手动输入新密钥"))
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.secondary)
                .fixedSize()
            Rectangle().fill(palette.line).frame(height: 0.5)
        }
        .padding(.vertical, 2)
    }

    private func directInputCard(for item: SecretRequestItem) -> some View {
        let fieldShape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let placeholder = lang.t("Paste or type secret value", zh: "粘贴或输入密钥内容")

        return VStack(alignment: .leading, spacing: 14) {
            Text(lang.t("Secret Value", zh: "密钥内容"))
                .font(.footnote.weight(.semibold))
                .foregroundStyle(palette.secondary)

            HStack(spacing: 8) {
                Group {
                    if isSecretVisible {
                        TextField(placeholder, text: $secretValue)
                    } else {
                        SecureField(placeholder, text: $secretValue)
                    }
                }
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .textContentType(.password)
                .font(.body.monospaced())
                .foregroundStyle(palette.ink)
                .focused($isInputFocused)
                .submitLabel(.done)
                .disabled(isBusy)
                .onSubmit {
                    submitDirect(item)
                }
                .accessibilityIdentifier("secret.valueField")

                Button {
                    isSecretVisible.toggle()
                    Haptics.select()
                } label: {
                    Image(systemName: isSecretVisible ? "eye.slash" : "eye")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 34, height: 34)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isBusy)
                .accessibilityLabel(isSecretVisible
                    ? lang.t("Hide secret", zh: "隐藏密钥")
                    : lang.t("Show secret", zh: "显示密钥"))
                .accessibilityIdentifier("secret.toggleVisibility")
            }
            .padding(.leading, 12)
            .padding(.trailing, 6)
            .frame(minHeight: 46)
            .background(palette.fill, in: fieldShape)
            .overlay(fieldShape.strokeBorder(
                isInputFocused ? palette.ink.opacity(0.45) : palette.line,
                lineWidth: isInputFocused ? 1 : 0.5
            ))
            .privacySensitive()

            Toggle(isOn: $saveToKeychain) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.t("Save to Mac Keychain for reuse", zh: "保存到 Mac 钥匙串以便复用"))
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(palette.ink)
                    Text(lang.t(
                        "Stored encrypted in your Mac Keychain so future requests can reuse it in one tap.",
                        zh: "加密存入 Mac 钥匙串，后续同名请求可一键复用。"
                    ))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                }
            }
            .tint(palette.ok)
            .disabled(isBusy)
            .accessibilityIdentifier("secret.saveToKeychain")
        }
        .padding(16)
        .glassSurface(radius: 18)
    }

    private func bottomActionBar(for item: SecretRequestItem) -> some View {
        VStack(spacing: 10) {
            Button {
                submitDirect(item)
            } label: {
                HStack(spacing: 8) {
                    if isBusy {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.onAccent)
                    } else {
                        Image(systemName: "lock.fill")
                            .font(.subheadline.weight(.semibold))
                    }
                    Text(lang.t("Submit Securely", zh: "安全提交"))
                }
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(isBusy || secretValue.isEmpty)
            .accessibilityIdentifier("secret.submit")

            Button {
                decline(item)
            } label: {
                Text(lang.t("Decline", zh: "拒绝请求"))
            }
            .buttonStyle(SecondaryCapsuleStyle(destructive: true))
            .disabled(isBusy)
            .accessibilityIdentifier("secret.decline")
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 12)
        .background(.ultraThinMaterial)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(palette.line)
                .frame(height: 0.5)
        }
    }

    // MARK: - Actions & Sensitive State Cleanup

    private func clearSensitiveState(resetKeychainToggle: Bool = false) {
        secretValue = ""
        isSecretVisible = false
        isInputFocused = false
        if resetKeychainToggle {
            saveToKeychain = false
        }
    }

    private func cancelSubmission() {
        submissionTask?.cancel()
        clearSensitiveState(resetKeychainToggle: true)
    }

    private func submitDirect(_ item: SecretRequestItem) {
        guard !secretValue.isEmpty else { return }
        authenticateAndSubmit(item, useSavedKeychain: false)
    }

    private func submitSavedKeychain(_ item: SecretRequestItem) {
        guard item.savedKeychainAvailable else { return }
        authenticateAndSubmit(item, useSavedKeychain: true)
    }

    private func authenticateAndSubmit(_ item: SecretRequestItem, useSavedKeychain: Bool) {
        guard !isBusy, scenePhase == .active, store.activeRequest?.id == item.id else { return }
        let reason = useSavedKeychain
            ? lang.t("Authenticate to authorize Mac Keychain secret", zh: "验证身份以授权读取 Mac 钥匙串密钥")
            : lang.t("Authenticate to deliver this private secret to Mac", zh: "验证身份以向 Mac 安全交付密钥")
        isSecretVisible = false
        isInputFocused = false
        Haptics.tap()
        submissionTask = Task {
            defer { submissionTask = nil }
            let verified = await BiometricSecurityManager.shared.authenticateForSecret(reason: reason)
            guard !Task.isCancelled else { return }
            guard verified, UIApplication.shared.applicationState != .background,
                  store.activeRequest?.id == item.id, useSavedKeychain || !secretValue.isEmpty else {
                clearSensitiveState()
                Haptics.warning()
                return
            }
            let value = useSavedKeychain ? nil : secretValue
            let shouldSave = !useSavedKeychain && saveToKeychain
            clearSensitiveState(resetKeychainToggle: true)
            let resolved = await store.submit(
                id: item.id,
                value: value,
                saveToKeychain: shouldSave,
                useSavedKeychain: useSavedKeychain
            )
            guard !Task.isCancelled else { return }
            if resolved { Haptics.success() } else { Haptics.warning() }
        }
    }

    private func decline(_ item: SecretRequestItem) {
        guard !isBusy else { return }
        clearSensitiveState()
        Haptics.warning()
        Task {
            _ = await store.cancel(id: item.id, reason: "Declined on iOS")
        }
    }
}

// MARK: - Root Overlay Host

/// Observes a paired Mac host for pending secret requests, auto-presents `SecretRequestSheet`
/// when a new request arrives, and displays a compact frosted banner if minimized.
struct SecretRequestOverlay: View {
    let workspace: WorkspaceStore

    @StateObject private var secretStore: SecretRequestStore
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.locale) private var locale

    @State private var isSheetPresented = false
    @State private var lastAutoPresentedID: String?

    init(workspace: WorkspaceStore) {
        self.workspace = workspace
        _secretStore = StateObject(wrappedValue: SecretRequestStore(workspace: workspace))
    }

    private struct PollingKey: Equatable {
        let phase: ScenePhase
        let isRemote: Bool
        let hasClient: Bool
        let instance: String?
        let supported: Bool
    }

    private var pollingKey: PollingKey {
        PollingKey(
            phase: scenePhase,
            isRemote: workspace.isRemote,
            hasClient: workspace.macClient != nil,
            instance: workspace.remoteInstanceID,
            supported: SecretRequestClient.isSupported(workspace)
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            if let active = secretStore.activeRequest, !isSheetPresented {
                SecretRequestMinimizedBanner(
                    item: active,
                    totalCount: secretStore.pendingRequests.count
                ) {
                    Haptics.tap()
                    isSheetPresented = true
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)
                .transition(.move(edge: .top).combined(with: .opacity))
            } else {
                Color.clear
                    .frame(height: 0)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .animation(.spring(response: 0.32, dampingFraction: 0.86), value: isSheetPresented)
        .animation(.spring(response: 0.32, dampingFraction: 0.86), value: secretStore.activeRequest?.id)
        .onChange(of: pollingKey, initial: true) { old, next in
            if next.phase == .active, next.isRemote, next.hasClient, next.supported {
                if old.instance != next.instance {
                    secretStore.stopPolling()
                }
                secretStore.startPolling(intervalSeconds: 4.0)
            } else {
                secretStore.stopPolling()
            }
        }
        .onChange(of: secretStore.activeRequest?.id, initial: true) { _, newID in
            if let newID {
                if scenePhase == .active, lastAutoPresentedID != newID {
                    lastAutoPresentedID = newID
                    isSheetPresented = true
                }
            } else {
                lastAutoPresentedID = nil
                isSheetPresented = false
            }
        }
        .onDisappear {
            secretStore.stopPolling()
        }
        .sheet(isPresented: $isSheetPresented) {
            SecretRequestSheet(store: secretStore)
                .environment(\.moshiPalette, palette)
                .environment(\.eloLanguage, lang)
                .environment(\.locale, locale)
                .tint(palette.link)
                .presentationDragIndicator(.visible)
                .presentationBackground(palette.sheet)
        }
    }
}

private struct SecretRequestMinimizedBanner: View {
    let item: SecretRequestItem
    let totalCount: Int
    let onOpen: () -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let title = item.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? item.name
            : item.label

        Button(action: onOpen) {
            HStack(spacing: 10) {
                Image(systemName: "lock.shield.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.need)
                    .frame(width: 30, height: 30)
                    .background(palette.need.opacity(0.14), in: Circle())
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                        if totalCount > 1 {
                            Text("1 / \(totalCount)")
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(palette.need)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(palette.needBackground, in: Capsule())
                        }
                    }

                    Text("\(item.callerLabel) · \(lang.t("Private secret request", zh: "待处理私密密钥请求"))")
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Text(lang.t("Respond", zh: "处理"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.onAccent)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(palette.accent, in: Capsule())
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(.ultraThinMaterial, in: shape)
            .background(palette.needBackground.opacity(0.72), in: shape)
            .overlay(shape.strokeBorder(palette.needLine, lineWidth: 0.75))
            .shadow(color: palette.shadow, radius: 10, y: 4)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("secret.minimizedBanner")
    }
}

// MARK: - Countdown & Formatting Helpers

private struct SecretRequestCountdownBadge: View {
    let expiresAt: String
    let ttlSeconds: Int

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @Environment(\.scenePhase) private var scenePhase
    @State private var seconds: Int?

    var body: some View {
        let remaining = seconds ?? SecretRequestFormatting.remainingSeconds(expiresAt: expiresAt, fallbackTTL: ttlSeconds)
        let isExpired = remaining <= 0
        let isUrgent = remaining <= 30
        let isWarning = remaining <= 90

        let foreground: Color = isUrgent ? palette.bad : (isWarning ? palette.need : palette.secondary)
        let background: Color = isUrgent ? palette.badBackground : (isWarning ? palette.needBackground : palette.fill)

        HStack(spacing: 4) {
            Image(systemName: isExpired ? "clock.badge.exclamationmark" : "timer")
                .font(.caption2.weight(.semibold))
                .accessibilityHidden(true)
            Text(isExpired
                ? lang.t("Expired", zh: "已过期")
                : SecretRequestFormatting.formatCountdown(remaining))
                .font(.caption.weight(.semibold))
                .monospacedDigit()
        }
        .foregroundStyle(foreground)
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(background, in: Capsule())
        .task(id: scenePhase == .active ? expiresAt : nil) {
            guard scenePhase == .active else { return }
            guard let expiry = SecretRequestFormatting.parseISO8601(expiresAt) else {
                seconds = nil
                return
            }
            while !Task.isCancelled {
                let left = max(0, Int(ceil(expiry.timeIntervalSinceNow)))
                seconds = left
                guard left > 0 else { break }
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
            }
        }
    }
}

enum SecretRequestFormatting {
    static func parseISO8601(_ value: String) -> Date? {
        SettingsTimestamp.parse(value)
    }

    static func remainingSeconds(expiresAt: String, fallbackTTL: Int, now: Date = .now) -> Int {
        guard let expiry = parseISO8601(expiresAt) else {
            return max(0, fallbackTTL)
        }
        return max(0, Int(ceil(expiry.timeIntervalSince(now))))
    }

    static func formatCountdown(_ totalSeconds: Int) -> String {
        let clamped = max(0, totalSeconds)
        let hours = clamped / 3600
        let minutes = (clamped % 3600) / 60
        let seconds = clamped % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, seconds)
        }
        return String(format: "%d:%02d", minutes, seconds)
    }

    static func formatTTL(_ seconds: Int, in lang: ResolvedAppLanguage) -> String {
        let clamped = max(0, seconds)
        if clamped >= 3600, clamped % 3600 == 0 {
            let hours = clamped / 3600
            return lang.t("\(hours)h", zh: "\(hours) 小时")
        }
        if clamped >= 60, clamped % 60 == 0 {
            let minutes = clamped / 60
            return lang.t("\(minutes)m", zh: "\(minutes) 分钟")
        }
        return lang.t("\(clamped)s", zh: "\(clamped) 秒")
    }
}

extension SecretRequestDelivery {
    var symbolName: String {
        switch self {
        case .file: "doc.badge.gearshape"
        case .keychain: "key.fill"
        case .handle: "number.square"
        case .unknown: "shield.lefthalf.filled"
        }
    }

    func localizedLabel(in lang: ResolvedAppLanguage) -> String {
        switch self {
        case .file: lang.t("Temp File", zh: "临时文件")
        case .keychain: lang.t("Mac Keychain", zh: "Mac 钥匙串")
        case .handle: lang.t("Secure Handle", zh: "安全句柄")
        case .unknown(let raw): raw.isEmpty ? lang.t("Custom", zh: "自定义") : raw
        }
    }
}

private struct SecretMetadataFlowLayout: Layout {
    var spacing: CGFloat = 8

    func makeCache(subviews: Subviews) -> [CGSize] {
        subviews.map { $0.sizeThatFits(.unspecified) }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout [CGSize]) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var lineHeight: CGFloat = 0
        var maxLineWidth: CGFloat = 0

        for size in cache {
            if currentX > 0, currentX + size.width > maxWidth {
                maxLineWidth = max(maxLineWidth, currentX - spacing)
                currentX = 0
                currentY += lineHeight + spacing
                lineHeight = 0
            }
            currentX += size.width + spacing
            lineHeight = max(lineHeight, size.height)
        }
        maxLineWidth = max(maxLineWidth, max(0, currentX - spacing))
        return CGSize(width: maxLineWidth, height: currentY + lineHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout [CGSize]) {
        var currentX = bounds.minX
        var currentY = bounds.minY
        var lineHeight: CGFloat = 0

        for (subview, size) in zip(subviews, cache) {
            if currentX > bounds.minX, currentX + size.width > bounds.maxX {
                currentX = bounds.minX
                currentY += lineHeight + spacing
                lineHeight = 0
            }
            subview.place(
                at: CGPoint(x: currentX, y: currentY),
                proposal: ProposedViewSize(width: min(size.width, bounds.width), height: size.height)
            )
            currentX += size.width + spacing
            lineHeight = max(lineHeight, size.height)
        }
    }
}

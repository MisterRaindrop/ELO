import SwiftUI
import MoshiCore

struct SettingsAIAgentHubView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        List {
            Section {
                NavigationLink {
                    AgentDefaultsSettingsView()
                } label: {
                    HStack(spacing: 12) {
                        EloSettingsLineIcon(kind: .sliders)
                        AIAgentHubRowLabel(
                            title: lang.t("Default Agent & Launch Preferences", zh: "默认 Agent 与启动偏好"),
                            subtitle: lang.t(
                                "Default engine, reasoning effort, permissions and Worktree mode",
                                zh: "默认引擎、思考强度、权限与 Worktree 模式"
                            )
                        )
                    }
                }
                NavigationLink {
                    AISettingsView()
                } label: {
                    HStack(spacing: 12) {
                        EloSettingsLineIcon(kind: .spark)
                        AIAgentHubRowLabel(
                            title: lang.t("AI Summary & Plugin Models", zh: "AI 摘要与插件模型"),
                            subtitle: lang.t(
                                "Inbox summaries, plugin model status and usage polling",
                                zh: "收件箱摘要、插件模型状态与用量轮询"
                            )
                        )
                    }
                }
            } header: {
                EloSettingsSectionHeader(lang.t("Models & Launch", zh: "模型与启动偏好"))
            }
            .listRowBackground(palette.settingsCard)

            Section {
                if !store.isRemote || (!store.hasCompletedInitialSync && store.capabilities.isEmpty) {
                    statusNotice(lang.t(
                        "Connect to a host to configure agent auto-hibernation.",
                        zh: "连接主机后可配置 Agent 自动休眠策略"
                    ))
                } else if store.capabilities.contains("mobile:runtime-controls-get"),
                          store.capabilities.contains("mobile:hibernation-policy-save") {
                    // Capabilities can arrive after the connection generation changes.
                    HibernationPolicyRows(generation: store.connectionGeneration)
                        .id(store.connectionGeneration)
                } else {
                    statusNotice(lang.t(
                        "Agent auto-hibernation is unavailable on this connection.",
                        zh: "当前连接暂不支持配置 Agent 自动休眠策略"
                    ))
                }
            } header: {
                EloSettingsSectionHeader(lang.t("Agent Auto-Hibernation", zh: "Agent 自动休眠策略"))
            } footer: {
                EloSettingsSectionFooter(lang.t(
                    "These settings sync to the connected host and take effect for new work sessions.",
                    zh: "以上配置同步至已连接的主机，新建工作会话时生效。"
                ))
            }
            .listRowBackground(palette.settingsCard)
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("AI & Agent", zh: "AI 与 Agent"))
        .navigationBarTitleDisplayMode(.inline)
    }

    /// A quiet one-line status inside the card, on the same scale as row descriptions.
    private func statusNotice(_ text: String) -> some View {
        Text(text)
            .font(EloTypography.settingsSubtitle)
            .foregroundStyle(palette.secondary)
            .lineSpacing(1.5)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// Row title paired with its quieter description on the unified Settings scale.
private struct AIAgentHubRowLabel: View {
    let title: String
    var subtitle: String? = nil
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
            if let subtitle {
                Text(subtitle)
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineSpacing(1.5)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 2)
    }
}

private struct HibernationPolicyRows: View {
    let generation: UUID
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var page = SettingsPageState()
    @State private var saved: MobileRuntimeControlsSnapshot?
    @State private var draftHibernationEnabled = false
    @State private var draftHibernationIdleMinutes = 30
    @State private var isSaving = false

    private var hasChanges: Bool {
        guard let saved else { return false }
        return draftHibernationEnabled != saved.hibernationEnabled
            || draftHibernationIdleMinutes != saved.hibernationIdleMinutes
    }

    var body: some View {
        if let saved {
            Toggle(isOn: $draftHibernationEnabled) {
                AIAgentHubRowLabel(
                    title: lang.t("Auto-Hibernate Idle Agents", zh: "闲置自动休眠"),
                    subtitle: lang.t(
                        "Release background resources when a session stays idle",
                        zh: "会话长时间无操作时自动释放后台常驻资源"
                    )
                )
            }
            .tint(palette.switchOn)
            .disabled(isSaving)
            .onChange(of: draftHibernationEnabled) { draftChanged() }

            if draftHibernationEnabled {
                Stepper(value: $draftHibernationIdleMinutes, in: 5...1440, step: 5) {
                    HStack(spacing: 8) {
                        AIAgentHubRowLabel(
                            title: lang.t("Idle Timeout", zh: "闲置休眠时长"),
                            subtitle: lang.t("Hibernate after this much idle time", zh: "超过此时长自动休眠")
                        )
                        Spacer(minLength: 4)
                        // Spoken through `accessibilityValue` below.
                        Text(idleDuration)
                            .font(EloTypography.settingsValue.monospacedDigit())
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .fixedSize()
                            .accessibilityHidden(true)
                    }
                }
                .accessibilityValue(idleDuration)
                .disabled(isSaving)
                .onChange(of: draftHibernationIdleMinutes) { draftChanged() }
            }

            if hasChanges {
                Button {
                    Task { await savePolicy(from: saved) }
                } label: {
                    HStack(spacing: 8) {
                        if isSaving { ProgressView().controlSize(.small).tint(palette.secondary) }
                        Text(isSaving
                             ? lang.t("Saving…", zh: "正在保存…")
                             : lang.t("Save Hibernation Policy", zh: "保存休眠策略"))
                    }
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(isSaving)
            }
            AISettingsFeedback(page: page)
        } else if let error = page.loadError {
            VStack(alignment: .leading, spacing: 6) {
                Text(error)
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.bad)
                    .lineSpacing(1.5)
                    .fixedSize(horizontal: false, vertical: true)
                Button(lang.t("Retry", zh: "重试")) { page.reset() }
                    .font(EloTypography.settingsButton)
            }
            .padding(.vertical, 2)
        } else {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                    .tint(palette.secondary)
                Text(lang.t("Loading hibernation policy…", zh: "正在读取休眠策略…"))
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
            }
            .accessibilityElement(children: .combine)
            .task(id: store.connectionGeneration) {
                guard !Task.isCancelled, generation == store.connectionGeneration else { return }
                page.reset()
                if let snapshot = await page.load(
                    hasSnapshot: false,
                    connection: { SettingsConnection(store, capability: "mobile:runtime-controls-get") },
                    fetch: store.fetchMobileRuntimeControls
                ) {
                    apply(snapshot)
                }
            }
        }
    }

    private var idleDuration: String {
        let hours = draftHibernationIdleMinutes / 60
        let minutes = draftHibernationIdleMinutes % 60
        if hours == 0 { return lang.t("\(minutes) min", zh: "\(minutes) 分钟") }
        if minutes == 0 { return lang.t("\(hours)h", zh: "\(hours) 小时") }
        return lang.t("\(hours)h \(minutes)m", zh: "\(hours) 小时 \(minutes) 分钟")
    }

    private func apply(_ snapshot: MobileRuntimeControlsSnapshot) {
        var policy = snapshot
        policy.hibernationIdleMinutes = min(max(snapshot.hibernationIdleMinutes, 5), 1440)
        saved = policy
        draftHibernationEnabled = policy.hibernationEnabled
        draftHibernationIdleMinutes = policy.hibernationIdleMinutes
    }

    private func draftChanged() {
        page.actionError = nil
        if hasChanges { page.notice = nil }
    }

    private func savePolicy(from saved: MobileRuntimeControlsSnapshot) async {
        guard !isSaving, generation == store.connectionGeneration, store.isRemote,
              store.capabilities.contains("mobile:runtime-controls-get"),
              store.capabilities.contains("mobile:hibernation-policy-save") else { return }
        let enabled = draftHibernationEnabled != saved.hibernationEnabled ? draftHibernationEnabled : nil
        let minutes = draftHibernationIdleMinutes != saved.hibernationIdleMinutes ? draftHibernationIdleMinutes : nil
        guard enabled != nil || minutes != nil else { return }
        isSaving = true
        page.actionError = nil
        page.notice = nil
        defer { isSaving = false }
        do {
            let updated = try await store.saveMobileHibernationPolicy(enabled: enabled, idleMinutes: minutes)
            guard !Task.isCancelled, generation == store.connectionGeneration else { return }
            apply(updated)
            Haptics.success()
            page.showNotice(lang.t("Hibernation policy saved to host", zh: "休眠策略已同步至主机"))
        } catch {
            guard !Task.isCancelled, generation == store.connectionGeneration else { return }
            Haptics.warning()
            page.actionError = error.localizedDescription
        }
    }
}

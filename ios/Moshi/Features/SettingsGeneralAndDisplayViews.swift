import SwiftUI
import MoshiCore

struct GeneralSettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var hapticsEnabled = MoshiHaptics.isEnabled

    var body: some View {
        List {
            Section {
                ForEach(AppLanguage.allCases) { next in
                    choiceRow(next.localizedTitle(in: lang), selected: store.preferences.resolvedAppLanguage == next) {
                        store.preferences.appLanguage = next
                        EloL10n.setOverride(next)
                        BotMonitor.registerCategories()
                    }
                    .accessibilityIdentifier("language.\(next.rawValue)")
                }
            } header: {
                EloSettingsSectionHeader(lang.t("Language", zh: "界面语言"))
            }
            .listRowBackground(palette.settingsCard)

            Section {
                Toggle(isOn: Binding(
                    get: { hapticsEnabled },
                    set: { next in
                        hapticsEnabled = next
                        MoshiHaptics.isEnabled = next
                        if next { MoshiHaptics.play(.selection) }
                    }
                )) {
                    SettingsPreferenceLabel(
                        title: lang.t("Haptics", zh: "触感反馈"),
                        subtitle: lang.t("Feel a light tap when switching tabs, confirming approvals, or completing tasks.",
                                         zh: "切换标签、确认审批或任务完成时轻微震动")
                    )
                }
                .tint(palette.switchOn)
                .accessibilityIdentifier("settings.haptics")
            } header: {
                EloSettingsSectionHeader(lang.t("Feedback", zh: "交互反馈"))
            }
            .listRowBackground(palette.settingsCard)

            Section {
                linkRow(.inApp, title: lang.t("In-App Browser", zh: "应用内浏览器"),
                        subtitle: lang.t("Open public links in a Safari view within ELO.", zh: "在 ELO 内弹出 Safari 视图打开公网链接"))
                linkRow(.external, title: lang.t("External Browser", zh: "外部浏览器"),
                        subtitle: lang.t("Open links directly in your default browser.", zh: "直接跳转系统默认浏览器打开"))
            } header: {
                EloSettingsSectionHeader(lang.t("Link Opening", zh: "链接打开方式"))
            }
            .listRowBackground(palette.settingsCard)
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("General", zh: "通用"))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { hapticsEnabled = MoshiHaptics.isEnabled }
    }

    private func linkRow(_ next: LinkOpenMode, title: String, subtitle: String) -> some View {
        choiceRow(title, subtitle: subtitle, selected: store.preferences.resolvedLinkOpenMode == next) {
            store.preferences.publicLinkOpenMode = next
        }
        .accessibilityIdentifier("settings.linkOpenMode.\(next.rawValue)")
    }

    private func choiceRow(_ title: String, subtitle: String? = nil, selected: Bool, action: @escaping () -> Void) -> some View {
        Button {
            guard !selected else { return }
            action()
            MoshiHaptics.play(.selection)
        } label: {
            HStack(spacing: 12) {
                SettingsPreferenceLabel(title: title, subtitle: subtitle)
                Spacer(minLength: 0)
                // Always laid out, so picking a row never re-wraps its subtitle.
                Image(systemName: "checkmark")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .opacity(selected ? 1 : 0)
                    .accessibilityHidden(true)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }
}

struct MinimalSessionTerminalSettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        List {
            Section {
                DefaultSessionViewPicker()
            } header: {
                EloSettingsSectionHeader(lang.t("Default Session Mode", zh: "默认会话模式"))
            }
            .listRowBackground(palette.settingsCard)

            Section {
                Toggle(isOn: Binding(
                    get: { store.preferences.resolvedTerminalPredictiveEcho },
                    set: { store.preferences.terminalPredictiveEcho = $0 }
                )) {
                    SettingsPreferenceLabel(
                        title: lang.t("Predictive Terminal Echo", zh: "终端本地预测回显"),
                        subtitle: lang.t("On slow connections, show keystrokes immediately and correct them when the host responds.",
                                         zh: "弱网下按键即刻预显，收到主机回显后自动校准")
                    )
                }
                .tint(palette.switchOn)
                .accessibilityIdentifier("terminal.predictiveEcho")

                NavigationLink {
                    TerminalShortcutSettings()
                } label: {
                    HStack(spacing: 12) {
                        RowGlyph(symbol: "keyboard")
                        Text(lang.t("Terminal Key Row", zh: "终端快捷键栏"))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        Text(keyRowSummary)
                            .font(EloTypography.settingsBadge.monospacedDigit())
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                            .fixedSize()
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3.5)
                            .background(palette.fill, in: Capsule())
                    }
                }
                .accessibilityIdentifier("settings.terminalKeyRow")
            } header: {
                EloSettingsSectionHeader(lang.t("Terminal Input", zh: "终端输入体验"))
            }
            .listRowBackground(palette.settingsCard)
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("Sessions & Terminal", zh: "会话与终端"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private var keyRowSummary: String {
        let count = TerminalToolbarItem.row(ids: store.preferences.terminalToolbar, shortcuts: store.preferences.terminalShortcuts).count
        return lang.t(count == 1 ? "Custom · 1 key" : "Custom · \(count) keys", zh: "自定义 · \(count) 键")
    }
}

/// A row's title with an optional line of guidance under it, on the shared Settings scale.
struct SettingsPreferenceLabel: View {
    let title: String
    let subtitle: String?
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
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

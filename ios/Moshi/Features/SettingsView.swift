import SwiftUI
import UIKit
import MoshiCore

/// The full settings sheet, or just the terminal text controls when `general` is false.
struct SettingsView: View {
    var general = true
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss
    @State private var sizeText = "12"
    @State private var sizeError: String?
    @FocusState private var editingSize: Bool

    /// Headers and helper lines sit this far inside a card's edge.
    private static let textInset: CGFloat = 12

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if general, store.isRemote {
                    navigationCard {
                        NavigationLink { CacheRecoveryView() } label: {
                            navigationRow(lang.t("iPhone Storage", zh: "手机存储"), symbol: "internaldrive",
                                          warning: store.persistenceError != nil)
                        }
                        .accessibilityIdentifier("settings.storage")
                    }
                }
                if general { generalGroups }
                fontGroup
                sizeGroup
                previewGroup
                if general { aboutNotes }
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 28)
        }
        .background(palette.bgSoft).foregroundStyle(palette.ink)
        .navigationTitle(general ? lang.t("Settings", zh: "设置") : lang.t("Terminal Font & Size", zh: "终端字体与字号")).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) { Button(lang.t("Done", zh: "完成")) { if commitSize() { dismiss() } }.accessibilityIdentifier("settingsDone") }
            ToolbarItemGroup(placement: .keyboard) { Spacer(); Button(lang.t("Done", zh: "完成输入")) { if commitSize() { editingSize = false } } }
        }
        .onAppear { sizeText = String(store.preferences.terminalSize) }
        .onChange(of: editingSize) { _, focused in
            if focused {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
                    guard editingSize else { return }
                    UIApplication.shared.sendAction(#selector(UIResponder.selectAll(_:)), to: nil, from: nil, for: nil)
                }
            } else { commitSize() }
        }
    }

    // MARK: Groups

    @ViewBuilder private var generalGroups: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(lang.t("Customize how ELO looks and behaves on this iPhone", zh: "调整这台 iPhone 上的显示方式"))
                .font(EloTypography.settingsBody)
                .foregroundStyle(palette.secondary)
                .padding(.horizontal, Self.textInset)
            navigationCard {
                NavigationLink { TerminalShortcutSettings() } label: {
                    navigationRow(lang.t("Terminal Shortcuts", zh: "终端快捷键"), symbol: "keyboard")
                }
                rowDivider
                NavigationLink { SessionNotificationSettings() } label: {
                    navigationRow(lang.t("Lock Screen & Notifications", zh: "锁屏与通知"), symbol: "bell")
                }
            }
        }
        settingGroup(lang.t("Language", zh: "语言")) {
            card {
                VStack(alignment: .leading, spacing: 8) {
                    LanguagePicker { commitSize() }
                    helperText(lang.t("Follows your iPhone language by default, or override for ELO.", zh: "默认跟随 iPhone 系统语言，也可单独指定 ELO 界面语言。"))
                }
            }
        }
        settingGroup(lang.t("Default Session Mode (Chat / Terminal)", zh: "默认会话模式（聊天 / 终端）")) {
            card { DefaultSessionViewPicker() }
        }
        settingGroup(lang.t("Chat & Terminal Style", zh: "聊天和终端风格")) {
            card {
                VStack(alignment: .leading, spacing: 8) {
                    SessionStylePicker()
                    helperText(SessionStylePicker.explanation(in: lang))
                }
            }
        }
        settingGroup(lang.t("Appearance", zh: "外观")) {
            card {
                VStack(alignment: .leading, spacing: 14) {
                    ThemePicker { commitSize() }
                    TerminalDarkToggle()
                }
            }
        }
    }

    private var fontGroup: some View {
        settingGroup(lang.t("Terminal Font", zh: "终端字体")) {
            card {
                HStack(spacing: 4) {
                    ForEach(TerminalFont.allCases) { font in
                        let selected = store.preferences.terminalFont == font
                        Button { commitSize(); store.preferences.terminalFont = font } label: {
                            VStack(spacing: 3) {
                                Text("Ag").font(font.font(size: 20))
                                Text(font.title)
                                    .font(EloTypography.settingsSubtitle)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.85)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                            .foregroundStyle(selected ? palette.accent : palette.secondary)
                            .modifier(SelectedSegmentSurface(selected: selected))
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected ? [.isSelected] : [])
                    }
                }
                .padding(3)
                .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
        }
    }

    private var sizeGroup: some View {
        settingGroup(lang.t("Terminal Font Size", zh: "终端字号")) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    sizeButton("minus", delta: -1)
                    Spacer()
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        TextField(lang.t("Size", zh: "字号"), text: $sizeText)
                            .keyboardType(.numberPad).multilineTextAlignment(.center).font(EloTypography.settingsMetric)
                            .frame(width: 44).focused($editingSize).accessibilityIdentifier("terminalSize")
                        Text("pt").font(EloTypography.settingsSubtitle).foregroundStyle(palette.secondary)
                    }
                    .padding(.horizontal, 16)
                    .frame(height: 44)
                    .background(palette.fill, in: Capsule())
                    Spacer()
                    sizeButton("plus", delta: 1)
                }
                .padding(12)
                .background { cardSurface }
                VStack(alignment: .leading, spacing: 6) {
                    helperText(lang.t("Enter a value between 10 and 24. Only adjusts terminal text.", zh: "可直接输入 10–24，只调整终端文字。"))
                    ErrorText(text: sizeError)
                }
                .padding(.horizontal, Self.textInset)
            }
        }
    }

    /// Always drawn at the size the user picked, so what they see here is what the terminal shows.
    private var previewGroup: some View {
        settingGroup(lang.t("Terminal Preview · \(previewSize) pt", zh: "终端预览 · \(previewSize) pt")) {
            card {
                VStack(alignment: .leading, spacing: 6) {
                    Text("❯ tmux attach -t elo-core").foregroundStyle(palette.accent)
                    Text(lang.t("ELO · Terminal text preview", zh: "ELO · 终端文字预览"))
                }
                .font(store.preferences.terminalFont.font(size: previewSize)).textSelection(.enabled)
            }
        }
    }

    private var aboutNotes: some View {
        VStack(alignment: .leading, spacing: 6) {
            helperText(store.isRemote ? lang.t("Connected to \(store.macName)", zh: "已连接 \(store.macName)") : lang.t("Local Preview · Connect your Mac first", zh: "本地预览 · 请先连接 Mac"))
            helperText(lang.t("Hosts and tasks sync from your Mac; focus, appearance, language, and font size stay on this iPhone.", zh: "主机与任务由 Mac 同步；聚焦、外观、语言和字号仅保存在这台 iPhone。"))
            Text("\(Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "ELO") · \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "") (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "")) · Ghostty")
                .font(EloTypography.settingsMono).foregroundStyle(palette.secondary)
            NavigationLink(lang.t("Open Source Licenses", zh: "开源许可")) { GhosttyLicenseView() }
                .font(EloTypography.settingsSubtitle.weight(.medium))
        }
        .padding(.horizontal, Self.textInset)
    }

    // MARK: Size

    private var previewSize: Int { min(24, max(10, Int(sizeText) ?? store.preferences.terminalSize)) }
    @discardableResult private func commitSize() -> Bool {
        guard store.setTerminalSize(sizeText) else { sizeError = lang.t("Enter an integer between 10 and 24.", zh: "请输入 10–24 的整数。"); return false }
        sizeError = nil
        sizeText = String(store.preferences.terminalSize)
        return true
    }
    private func sizeButton(_ symbol: String, delta: Int) -> some View {
        Button {
            let current = Int(sizeText) ?? store.preferences.terminalSize
            _ = store.setTerminalSize(String(current + delta))
            sizeText = String(store.preferences.terminalSize); sizeError = nil
        } label: {
            Image(systemName: symbol).font(.system(size: 15, weight: .medium))
                .frame(width: 44, height: 44).background(palette.fill, in: Circle())
        }
            .buttonStyle(.plain).foregroundStyle(palette.accent).accessibilityLabel(delta > 0 ? lang.t("Increase font size", zh: "增大字号") : lang.t("Decrease font size", zh: "减小字号"))
    }

    // MARK: Pieces

    private func settingGroup<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            EloSettingsSectionHeader(title).padding(.horizontal, Self.textInset)
            content()
        }
    }

    private func helperText(_ text: String) -> some View {
        Text(text)
            .font(EloTypography.settingsSubtitle)
            .foregroundStyle(palette.secondary)
            .lineSpacing(1.5)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var cardShape: RoundedRectangle { RoundedRectangle(cornerRadius: 16, style: .continuous) }

    /// The Settings hub's card: a crisp surface on the soft backdrop, with a whisper of shadow in light mode.
    private var cardSurface: some View {
        cardShape.fill(palette.settingsCard)
            .shadow(color: Color.black.opacity(palette.dark ? 0 : 0.04), radius: 2, x: 0, y: 0.5)
    }

    private func card<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        content()
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background { cardSurface }
    }

    /// A card of full-width rows that lead somewhere; a pressed row tints to its rounded edge.
    private func navigationCard<Content: View>(@ViewBuilder rows: () -> Content) -> some View {
        VStack(spacing: 0) { rows() }
            .buttonStyle(SettingsSheetRowStyle(highlight: palette.bgSoft))
            .clipShape(cardShape)
            .background { cardSurface }
    }

    private func navigationRow(_ title: String, symbol: String, warning: Bool = false) -> some View {
        HStack(spacing: 12) {
            RowGlyph(symbol: symbol)
            Text(title)
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            Spacer(minLength: 8)
            if warning {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(palette.needDot)
            }
            Image(systemName: "chevron.right")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(palette.muted)
                .accessibilityHidden(true)
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var rowDivider: some View {
        Rectangle().fill(palette.subtleLine).frame(height: 0.5).padding(.leading, 48).padding(.trailing, 14)
    }
}

/// A row in a card of links: it tints while pressed instead of dimming its label.
private struct SettingsSheetRowStyle: ButtonStyle {
    let highlight: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? highlight : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// The raised pill behind the chosen option of a segmented row.
private struct SelectedSegmentSurface: ViewModifier {
    let selected: Bool
    @Environment(\.moshiPalette) private var palette

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)
        content
            .background {
                if selected {
                    shape.fill(palette.settingsCard)
                        .shadow(color: palette.shadow, radius: 2, y: 1)
                        .overlay(shape.strokeBorder(palette.subtleLine, lineWidth: 0.5))
                }
            }
            .contentShape(shape)
    }
}

/// Light · Dark · System, as one segmented row.
struct ThemePicker: View {
    var willChange: () -> Void = {}
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    var body: some View {
        HStack(spacing: 4) {
            ForEach(ColorTheme.allCases) { theme in
                let selected = store.preferences.resolvedTheme == theme
                Button { willChange(); store.preferences.theme = theme } label: {
                    Text(theme.localizedTitle(in: lang))
                        .font(.system(size: 13, weight: selected ? .semibold : .medium))
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                        .frame(maxWidth: .infinity, minHeight: 33)
                        .foregroundStyle(selected ? palette.ink : palette.secondary)
                        .modifier(SelectedSegmentSurface(selected: selected))
                }.buttonStyle(.plain).accessibilityIdentifier("theme.\(theme.rawValue)")
                    .accessibilityAddTraits(selected ? [.isSelected] : [])
            }
        }.padding(3).background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

struct TerminalDarkToggle: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Toggle(isOn: Binding(get: { store.preferences.terminalAlwaysDark == true }, set: { store.preferences.terminalAlwaysDark = $0 })) {
                SettingsPreferenceLabel(
                    title: lang.t("Always Use Dark Terminal", zh: "终端始终用深色"),
                    subtitle: lang.t("Keep the terminal dark in Light Mode, matching desktop.", zh: "浅色模式下终端也保持深底，和电脑上一致")
                )
            }.tint(palette.switchOn).accessibilityIdentifier("theme.terminalAlwaysDark")

            Toggle(isOn: Binding(
                get: { store.preferences.resolvedTerminalPredictiveEcho },
                set: { store.preferences.terminalPredictiveEcho = $0 }
            )) {
                SettingsPreferenceLabel(
                    title: lang.t("Predictive Terminal Echo", zh: "终端本地预测回显"),
                    subtitle: lang.t("Preview keystrokes immediately, then reconcile with the host. Input may briefly appear even when the host disables echo.", zh: "按键即刻预显，收到主机回显后自动校准。主机关闭回显的输入也可能短暂显示。")
                )
            }.tint(palette.switchOn).accessibilityIdentifier("terminal.predictiveEcho")
        }
    }
}

struct DefaultSessionViewPicker: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker(lang.t("Default Session Mode", zh: "默认会话模式"), selection: Binding(
                get: { store.preferences.resolvedDefaultSessionView },
                set: { store.preferences.defaultSessionView = $0 }
            )) {
                ForEach(DefaultSessionView.allCases) { mode in
                    Text(mode.localizedTitle(in: lang)).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("settings.defaultSessionView")

            Text(lang.t("Switch between Chat mode and CLI Terminal mode here. Plain shell sessions always open in Ghostty Terminal.", zh: "在此统一切换聊天模式与 CLI 终端模式；纯 Shell 会话始终在 Ghostty 终端中打开。"))
                .font(EloTypography.settingsSubtitle)
                .foregroundStyle(palette.secondary)
                .lineSpacing(1.5)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct SessionStylePicker: View {
    static var explanation: String { explanation(in: EloL10n.currentLanguage) }
    static func explanation(in lang: ResolvedAppLanguage) -> String {
        lang.t(
            "Native Cards displays messages as cards with floating approval banners. Claude TUI renders Claude Code style messages, prompts, and keycaps.",
            zh: "原生卡片风格以卡片显示消息，审批请求显示在浮动卡片里。Claude TUI 使用 Claude Code 风格的消息、确认框与键帽。"
        )
    }
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.eloLanguage) private var lang
    var body: some View {
        Picker(lang.t("Chat & Terminal Style", zh: "聊天和终端风格"), selection: Binding(get: { store.preferences.resolvedSessionStyle }, set: { store.preferences.sessionStyle = $0 })) {
            ForEach(SessionStyle.allCases) { Text($0.localizedTitle(in: lang)).tag($0) }
        }.pickerStyle(.segmented).accessibilityIdentifier("settings.sessionStyle")
    }
}

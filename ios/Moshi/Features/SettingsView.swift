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

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                if general, store.isRemote {
                    NavigationLink { CacheRecoveryView() } label: {
                        HStack {
                            Label(lang.t("iPhone Storage", zh: "手机存储"), systemImage: "internaldrive")
                            Spacer()
                            if store.persistenceError != nil { Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.orange) }
                            Image(systemName: "chevron.right").font(.caption)
                        }.padding(16).background(palette.card, in: .rect(cornerRadius: 20))
                    }.buttonStyle(.plain).accessibilityIdentifier("settings.storage")
                }
                if general {
                    Text(lang.t("Customize how ELO looks and behaves on this iPhone", zh: "调整这台 iPhone 上的显示方式")).font(.subheadline).foregroundStyle(palette.secondary)
                    NavigationLink { TerminalShortcutSettings() } label: { Label(lang.t("Terminal Shortcuts", zh: "终端快捷键"), systemImage: "keyboard") }
                    NavigationLink { SessionNotificationSettings() } label: { Label(lang.t("Lock Screen & Notifications", zh: "锁屏与通知"), systemImage: "bell") }
                    settingGroup(lang.t("Language", zh: "语言")) {
                        VStack(alignment: .leading, spacing: 8) {
                            LanguagePicker { commitSize() }
                            Text(lang.t("Follows your iPhone language by default, or override for ELO.", zh: "默认跟随 iPhone 系统语言，也可单独指定 ELO 界面语言。"))
                                .font(.caption).foregroundStyle(palette.secondary)
                        }.padding(14).background(palette.card, in: .rect(cornerRadius: 20))
                    }
                    settingGroup(lang.t("Default Session Mode (Chat / Terminal)", zh: "默认会话模式（聊天 / 终端）")) {
                        DefaultSessionViewPicker()
                    }
                    settingGroup(lang.t("Chat & Terminal Style", zh: "聊天和终端风格")) {
                        VStack(alignment: .leading, spacing: 8) {
                            SessionStylePicker()
                            Text(SessionStylePicker.explanation(in: lang)).font(.caption).foregroundStyle(palette.secondary)
                        }
                    }
                    settingGroup(lang.t("Appearance", zh: "外观")) {
                        VStack(spacing: 12) {
                            ThemePicker { commitSize() }
                            TerminalDarkToggle()
                        }.padding(14).background(palette.card, in: .rect(cornerRadius: 20))
                    }
                }
                settingGroup(lang.t("Terminal Font", zh: "终端字体")) {
                    HStack(spacing: 5) {
                        ForEach(TerminalFont.allCases) { font in
                            Button { commitSize(); store.preferences.terminalFont = font } label: {
                                VStack(spacing: 5) { Text("Ag").font(font.font(size: 27)); Text(font.title).font(.caption) }
                                    .frame(maxWidth: .infinity).padding(.vertical, 13)
                                    .background(store.preferences.terminalFont == font ? palette.card : .clear, in: .rect(cornerRadius: 17))
                            }.buttonStyle(.plain).foregroundStyle(store.preferences.terminalFont == font ? palette.accent : palette.secondary)
                        }
                    }.padding(5).background(palette.ink.opacity(0.05), in: .rect(cornerRadius: 22))
                }
                settingGroup(lang.t("Terminal Font Size", zh: "终端字号")) {
                    VStack(alignment: .leading, spacing: 9) {
                        HStack {
                            sizeButton("minus", delta: -1)
                            Spacer()
                            HStack(spacing: 5) {
                                TextField(lang.t("Size", zh: "字号"), text: $sizeText)
                                    .keyboardType(.numberPad).multilineTextAlignment(.center).font(.title3.monospacedDigit())
                                    .frame(width: 44).focused($editingSize).accessibilityIdentifier("terminalSize")
                                Text("pt").font(.caption).foregroundStyle(palette.secondary)
                            }.padding(12).background(palette.ink.opacity(0.05), in: .rect(cornerRadius: 11))
                                .overlay(RoundedRectangle(cornerRadius: 11).stroke(palette.line))
                            Spacer()
                            sizeButton("plus", delta: 1)
                        }.padding(13).background(palette.card, in: .rect(cornerRadius: 22))
                        Text(lang.t("Enter a value between 10 and 24. Only adjusts terminal text.", zh: "可直接输入 10–24，只调整终端文字。")).font(.caption).foregroundStyle(palette.secondary)
                        ErrorText(text: sizeError)
                    }
                }
                VStack(alignment: .leading, spacing: 12) {
                    Label(lang.t("Terminal Preview · \(previewSize) pt", zh: "终端预览 · \(previewSize) pt"), systemImage: "terminal").font(.caption).foregroundStyle(palette.secondary)
                    Divider()
                    VStack(alignment: .leading, spacing: 6) {
                        Text("❯ tmux attach -t elo-core").foregroundStyle(palette.accent)
                        Text(lang.t("ELO · Terminal text preview", zh: "ELO · 终端文字预览"))
                    }.font(store.preferences.terminalFont.font(size: previewSize)).textSelection(.enabled)
                }.padding(16).frame(maxWidth: .infinity, alignment: .leading).background(palette.card, in: .rect(cornerRadius: 22))
                if general { VStack(alignment: .leading, spacing: 8) {
                    Text(store.isRemote ? lang.t("Connected to \(store.macName)", zh: "已连接 \(store.macName)") : lang.t("Local Preview · Connect your Mac first", zh: "本地预览 · 请先连接 Mac")).font(.caption).foregroundStyle(palette.secondary)
                    Text(lang.t("Hosts and tasks sync from your Mac; focus, appearance, language, and font size stay on this iPhone.", zh: "主机与任务由 Mac 同步；聚焦、外观、语言和字号仅保存在这台 iPhone。")).font(.caption).foregroundStyle(palette.secondary)
                    Text("\(Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "ELO") · \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "") (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "")) · Ghostty").font(.caption2).foregroundStyle(palette.secondary)
                    NavigationLink(lang.t("Open Source Licenses", zh: "开源许可")) { GhosttyLicenseView() }.font(.caption)
                }.padding(.horizontal, 4) }
            }.padding(22)
        }
        .background(palette.background).foregroundStyle(palette.ink)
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
        } label: { Image(systemName: symbol).frame(width: 44, height: 44).background(palette.ink.opacity(0.05), in: Circle()) }
            .buttonStyle(.plain).foregroundStyle(palette.accent).accessibilityLabel(delta > 0 ? lang.t("Increase font size", zh: "增大字号") : lang.t("Decrease font size", zh: "减小字号"))
    }
    private func settingGroup<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 11) { Text(title).font(.subheadline.weight(.medium)).foregroundStyle(palette.secondary).padding(.horizontal, 4); content() }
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
                    Text(theme.localizedTitle(in: lang)).font(.subheadline.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 36)
                        .foregroundStyle(selected ? palette.ink : palette.secondary)
                        .background(selected ? palette.card : .clear, in: .rect(cornerRadius: 9))
                        .shadow(color: selected ? palette.shadow : .clear, radius: 2, y: 1)
                }.buttonStyle(.plain).accessibilityIdentifier("theme.\(theme.rawValue)")
                    .accessibilityAddTraits(selected ? [.isSelected] : [])
            }
        }.padding(3).background(palette.fill, in: .rect(cornerRadius: 12))
    }
}

struct TerminalDarkToggle: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Toggle(isOn: Binding(get: { store.preferences.terminalAlwaysDark == true }, set: { store.preferences.terminalAlwaysDark = $0 })) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.t("Always Use Dark Terminal", zh: "终端始终用深色")).font(.subheadline.weight(.semibold))
                    Text(lang.t("Keep the terminal dark in Light Mode, matching desktop.", zh: "浅色模式下终端也保持深底，和电脑上一致")).font(.caption).foregroundStyle(palette.secondary)
                }
            }.tint(.green).accessibilityIdentifier("theme.terminalAlwaysDark")

            Toggle(isOn: Binding(
                get: { store.preferences.resolvedTerminalPredictiveEcho },
                set: { store.preferences.terminalPredictiveEcho = $0 }
            )) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.t("Predictive Terminal Echo", zh: "终端本地预测回显")).font(.subheadline.weight(.semibold))
                    Text(lang.t("Preview keystrokes immediately, then reconcile with the host. Input may briefly appear even when the host disables echo.", zh: "按键即刻预显，收到主机回显后自动校准。主机关闭回显的输入也可能短暂显示。"))
                        .font(.caption).foregroundStyle(palette.secondary)
                }
            }.tint(.green).accessibilityIdentifier("terminal.predictiveEcho")
        }
    }
}

struct DefaultSessionViewPicker: View {
    @Environment(WorkspaceStore.self) private var store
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
                .font(.footnote)
                .foregroundStyle(.secondary)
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

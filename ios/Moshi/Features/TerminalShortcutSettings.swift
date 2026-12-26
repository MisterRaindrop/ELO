import SwiftUI
import MoshiCore
import GhosttyTerminal

extension TerminalKey {
    /// A key by the name used in shortcut sequences ("a", "1", "up", "/", "escape").
    static func named(_ name: String) -> TerminalKey? {
        let aliases = ["up": "arrowUp", "down": "arrowDown", "left": "arrowLeft", "right": "arrowRight",
                       "pageup": "pageUp", "pagedown": "pageDown", "[": "bracketLeft", "]": "bracketRight",
                       "escape": "escape", "/": "slash", "-": "minus", ";": "semicolon", ",": "comma", ".": "period",
                       "`": "backquote", "\\": "backslash", "=": "equal", "'": "quote", " ": "space"]
        let name = aliases[name] ?? (Int(name) != nil ? "digit\(name)" : name)
        return allCases.first { String(describing: $0) == name }
    }
}

extension LiveTerminalModel {
    func perform(_ shortcut: TerminalShortcut) { perform(sequence: shortcut.sequence, title: shortcut.title) }

    /// Sends each chord; a sticky toolbar modifier is added to the first one.
    func perform(sequence: String, title: String) {
        do {
            var extra = consumeModifiers()
            for chord in try TerminalShortcut(title: title, sequence: sequence).chords() {
                guard let key = TerminalKey.named(chord.key) else { continue }
                var modifiers = extra
                for flag in chord.modifiers {
                    switch flag { case "ctrl": modifiers.insert(.ctrl); case "alt": modifiers.insert(.alt)
                    case "shift": modifiers.insert(.shift); case "cmd": modifiers.insert(.super_); default: break }
                }
                extra = []
                sendKey(key, modifiers: modifiers)
            }
        } catch { draftError = error.localizedDescription }
    }
}

/// Edits the terminal key row: presets, order, the key library and the
/// user's own chord shortcuts.
struct TerminalShortcutSettings: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var title = ""
    @State private var sequence = ""
    @State private var error: String?
    private var shortcuts: [TerminalShortcut] { store.preferences.terminalShortcuts ?? TerminalShortcut.defaults }
    private var row: [TerminalToolbarItem] { TerminalToolbarItem.row(ids: store.preferences.terminalToolbar, shortcuts: store.preferences.terminalShortcuts) }
    private func save(_ ids: [String]) { store.preferences.terminalToolbar = ids }

    /// Rows that hold a strip of chips sit a little closer to the card's edge than a line of text.
    private var chipRowInsets: EdgeInsets { EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12) }

    var body: some View {
        List {
            Group {
                previewSection
                presetSection
                addedSection
                librarySections
                customSection
                composerSection
                resetSection
            }
            .listRowBackground(palette.settingsCard)
        }
        .eloSettingsListChrome()
        .environment(\.editMode, .constant(.active))
        .navigationTitle("自定义快捷键")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var previewSection: some View {
        Section {
            TerminalToolbarPreview(items: row).listRowInsets(chipRowInsets)
        } footer: {
            EloSettingsSectionFooter("上面是实时预览。⋯ 和「键盘」固定在最右；放不下时可以横向滑动。")
        }
    }

    private var presetSection: some View {
        Section {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(TerminalToolbarPreset.all) { preset in
                        let selected = row.map(\.id) == preset.keys
                        Button { save(preset.keys) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(preset.title).font(.system(size: 13, weight: .semibold)).tracking(-0.1)
                                Text(preset.subtitle).font(EloTypography.settingsMono)
                                    .foregroundStyle(selected ? palette.invertedFg.opacity(0.68) : palette.secondary)
                            }.padding(.horizontal, 12).padding(.vertical, 8)
                                .foregroundStyle(selected ? palette.invertedFg : palette.ink)
                                .background(selected ? palette.invertedBg : palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }.buttonStyle(.plain).accessibilityIdentifier("toolbar.preset.\(preset.id)")
                            .accessibilityAddTraits(selected ? [.isSelected] : [])
                    }
                }
            }.scrollIndicators(.hidden).listRowInsets(chipRowInsets)
        } header: {
            EloSettingsSectionHeader("预设")
        }
    }

    private var addedSection: some View {
        Section {
            ForEach(row) { item in
                HStack(spacing: 10) {
                    TerminalKeyGlyph(glyph: item.glyph, isDirectionPad: item.isDirectionPad, size: 12, font: TerminalKeyGlyph.settingsLegend)
                        .lineLimit(1).padding(.horizontal, 8).frame(minWidth: 34, minHeight: 28)
                        .foregroundStyle(palette.ink2).background(palette.fill, in: Capsule())
                    VStack(alignment: .leading, spacing: 1) {
                        Text(item.title).font(EloTypography.settingsRow).tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink).lineLimit(1)
                        if !item.detail.isEmpty {
                            Text(item.detail).font(item.detailIsChords ? EloTypography.settingsMono : EloTypography.settingsSubtitle)
                                .foregroundStyle(palette.secondary).lineLimit(1)
                        }
                    }
                }.accessibilityElement(children: .combine)
            }
            .onMove { from, to in var ids = row.map(\.id); ids.move(fromOffsets: from, toOffset: to); save(ids) }
            .onDelete { indexes in var ids = row.map(\.id); ids.remove(atOffsets: indexes); save(ids) }
        } header: {
            EloSettingsSectionHeader("已添加 · \(row.count)")
        }
    }

    private var librarySections: some View {
        ForEach(TerminalToolbarKey.Group.allCases, id: \.self) { group in
            Section {
                FlowRow(spacing: 6) {
                    ForEach(TerminalToolbarKey.library.filter { $0.group == group }) { key in
                        let ids = row.map(\.id)
                        let added = ids.contains(key.id)
                        LibraryKeyChip(key: key, added: added) { save(added ? ids.filter { $0 != key.id } : ids + [key.id]) }
                    }
                }.listRowInsets(chipRowInsets)
            } header: {
                EloSettingsSectionHeader(group.rawValue)
            }
        }
    }

    @ViewBuilder private var customSection: some View {
        let mine = shortcuts.filter { !TerminalShortcut.defaults.map(\.id).contains($0.id) }
        if !mine.isEmpty {
            Section {
                ForEach(mine) { shortcut in
                    let added = row.contains { $0.id == shortcut.id }
                    Button { save(added ? row.map(\.id).filter { $0 != shortcut.id } : row.map(\.id) + [shortcut.id]) } label: {
                        HStack(spacing: 8) {
                            Text(shortcut.title).font(EloTypography.settingsRow).tracking(EloTypography.settingsRowTracking)
                                .foregroundStyle(palette.ink).lineLimit(1)
                            Text(shortcut.sequence).font(EloTypography.settingsMono).foregroundStyle(palette.secondary).lineLimit(1)
                            Spacer(minLength: 8)
                            Text(added ? "在按键行" : "添加").font(EloTypography.settingsBadge)
                                .foregroundStyle(added ? palette.secondary : palette.link).fixedSize()
                                .padding(.horizontal, 8).padding(.vertical, 3.5).background(palette.fill, in: Capsule())
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
                .onDelete { indexes in
                    let gone = Set(indexes.map { mine[$0].id })
                    store.preferences.terminalShortcuts = shortcuts.filter { !gone.contains($0.id) }
                    if store.preferences.terminalToolbar != nil { save(row.map(\.id).filter { !gone.contains($0) }) }
                }
            } header: {
                EloSettingsSectionHeader("我做的")
            }
        }
    }

    private var composerSection: some View {
        Section {
            TextField("按键上显示，例如 tmux 历史", text: $title)
                .font(EloTypography.settingsBody).foregroundStyle(palette.ink)
            TextField("按键，例如 Ctrl+B,[", text: $sequence).textInputAutocapitalization(.never).autocorrectionDisabled()
                .font(EloTypography.settingsBody.monospaced()).foregroundStyle(palette.ink)
            Button {
                do {
                    let item = TerminalShortcut(title: title, sequence: sequence)
                    _ = try item.chords()
                    guard shortcuts.count < 20 else { throw MacError.server("最多保存 20 个快捷键") }
                    store.preferences.terminalShortcuts = shortcuts + [item]
                    save(row.map(\.id) + [item.id]); title = ""; sequence = ""; error = nil
                } catch { self.error = error.localizedDescription }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "plus").font(.system(size: 11.5, weight: .semibold)).accessibilityHidden(true)
                    Text("添加到按键行").font(EloTypography.settingsButton)
                }
            }
            if let error { ErrorText(text: error) }
        } header: {
            EloSettingsSectionHeader("自己做一个")
        } footer: {
            EloSettingsSectionFooter("用逗号分隔连续按键；支持 Ctrl、Alt、Shift、Cmd 组合键。只发送按键，不会自动执行命令。")
        }
    }

    private var resetSection: some View {
        Section {
            Button(role: .destructive) { store.preferences.terminalToolbar = nil } label: {
                Text("恢复默认").font(EloTypography.settingsButton)
            }
        }
    }
}

extension TerminalToolbarItem {
    var glyph: String { switch self { case .builtin(let key): key.glyph; case .custom(let shortcut): shortcut.title } }
    var isDirectionPad: Bool { if case .builtin(let key) = self { key.isDirectionPad } else { false } }
    var title: String { switch self { case .builtin(let key): key.title; case .custom(let shortcut): shortcut.title } }
    var detail: String { switch self { case .builtin(let key): key.detail; case .custom(let shortcut): shortcut.sequence } }
    /// A shortcut the user made is described by its chords, which read best in mono; a library key by a phrase.
    var detailIsChords: Bool { if case .custom = self { true } else { false } }
    /// Older UI tests and VoiceOver users know these three keys by their old names.
    var accessibilityID: String {
        switch self {
        case .builtin(let key): ["esc": "Esc", "tab": "Tab", "cc": "Ctrl-C"][key.id] ?? key.id
        case .custom(let shortcut): shortcut.title
        }
    }
}

private struct LibraryKeyChip: View {
    let key: TerminalToolbarKey
    let added: Bool
    let toggle: () -> Void
    @Environment(\.moshiPalette) private var palette

    /// Most keys are named by their own legend ("Esc", "Ctrl+C"); the name only earns a place when it says more.
    private var caption: String? {
        key.title.filter { !$0.isWhitespace } == key.glyph.filter { !$0.isWhitespace } ? nil : key.title
    }

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 5) {
                TerminalKeyGlyph(glyph: key.glyph, isDirectionPad: key.isDirectionPad, size: 12, font: TerminalKeyGlyph.settingsLegend)
                if let caption { Text(caption).font(EloTypography.settingsBadge).foregroundStyle(palette.secondary) }
                Image(systemName: added ? "checkmark" : "plus").font(.system(size: 9, weight: .bold))
                    .foregroundStyle(added ? palette.ok : palette.link).accessibilityHidden(true)
            }
            .lineLimit(1)
            .padding(.horizontal, 10).frame(height: 30)
            .foregroundStyle(added ? palette.secondary : palette.ink)
            .background(added ? palette.fill : palette.settingsCard, in: Capsule())
            .overlay(Capsule().strokeBorder(added ? Color.clear : palette.line))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel((added ? "移除 " : "添加 ") + key.title)
        .accessibilityIdentifier("toolbar.library.\(key.id)")
    }
}

/// A key's word, or its icon when the key has no single word.
struct TerminalKeyGlyph: View {
    /// A key's legend on a Settings row or chip: the Settings mono, a touch firmer so it reads as a keycap.
    static let settingsLegend = EloTypography.settingsMono.weight(.medium)

    let glyph: String
    let isDirectionPad: Bool
    let size: CGFloat
    /// Replaces the terminal key row's own semibold face; `size` still sizes the direction-pad icon.
    var font: Font? = nil
    var body: some View {
        if isDirectionPad { DirectionPadIcon(size: size) }
        else { Text(glyph).font(font ?? .system(size: size, weight: .semibold, design: .monospaced)) }
    }
}

/// The key row as it looks in the terminal, for the editor.
struct TerminalToolbarPreview: View {
    let items: [TerminalToolbarItem]
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        HStack(spacing: 2) {
            ScrollView(.horizontal) {
                HStack(spacing: 2) {
                    ForEach(items) { item in
                        TerminalKeyGlyph(glyph: item.glyph, isDirectionPad: item.isDirectionPad, size: item.rowGlyphSize)
                            .lineLimit(1).padding(.horizontal, 6).frame(minWidth: 36, minHeight: 32)
                    }
                }
            }.scrollIndicators(.hidden)
            Text("⋯").font(.system(size: 19, weight: .bold)).frame(width: 34).opacity(0.5)
            Text("键盘").font(.system(size: 12, weight: .semibold)).frame(width: 38).opacity(0.5)
        }.padding(.horizontal, 6).frame(height: 44).foregroundStyle(palette.toolbarIcon)
            .background(palette.toolbarBackground, in: Capsule())
            .overlay(Capsule().strokeBorder(palette.subtleLine, lineWidth: 0.5))
            .accessibilityHidden(true)
    }
}

private extension TerminalToolbarItem {
    /// The size the terminal key row draws this key's legend at; these are its faces, not the Settings scale.
    var rowGlyphSize: CGFloat {
        if case .custom = self { return 11 }
        return glyph.count > 2 ? 12 : glyph.count == 2 ? 13 : 16
    }
}

/// Lays children out left to right, wrapping to new lines.
struct FlowRow: Layout {
    var spacing: CGFloat = 6
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > width { y += line + spacing; x = 0; line = 0 }
            x += size.width + spacing; line = max(line, size.height); widest = max(widest, x - spacing)
        }
        return CGSize(width: proposal.width ?? widest, height: y + line)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, line: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX { y += line + spacing; x = bounds.minX; line = 0 }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing; line = max(line, size.height)
        }
    }
}

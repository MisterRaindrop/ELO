import Foundation

/// A key the terminal key row can hold. Every action is a key press or a
/// single printable character; none of them runs a command on its own.
public struct TerminalToolbarKey: Identifiable, Equatable, Sendable {
    public enum Action: Equatable, Sendable {
        /// Sticky: applies to the next key, a second tap locks it.
        case modifier(String)
        /// Comma-separated chords, same format as `TerminalShortcut.sequence`.
        case chords(String)
        /// One printable character typed into the terminal.
        case text(String)
        case directionPad
        case paste
    }
    public enum Group: String, CaseIterable, Sendable {
        case modifiers = "修饰键", common = "常用", direction = "方向", combos = "组合键", symbols = "符号", actions = "动作"
    }
    public let id: String
    /// The key's label, also used for accessibility when the direction pad shows its icon.
    public let glyph: String
    public var symbol: String? { nil }
    public var isDirectionPad: Bool { action == .directionPad }
    /// Shown on the Claude-style key caps.
    public let caption: String
    public let title: String
    public let detail: String
    public let group: Group
    public let action: Action

    public static let library: [TerminalToolbarKey] = [
        .init(id: "ctrl", glyph: "Ctrl", caption: "Ctrl", title: "Ctrl", detail: "作用于下一个键；再点一次锁定", group: .modifiers, action: .modifier("ctrl")),
        .init(id: "alt", glyph: "Alt", caption: "Alt", title: "Alt / Option", detail: "作用于下一个键", group: .modifiers, action: .modifier("alt")),
        .init(id: "shift", glyph: "Shift", caption: "Shift", title: "Shift", detail: "作用于下一个键", group: .modifiers, action: .modifier("shift")),
        .init(id: "esc", glyph: "Esc", caption: "Esc", title: "Esc", detail: "Claude Code 里是中断", group: .common, action: .chords("escape")),
        .init(id: "tab", glyph: "Tab", caption: "Tab", title: "Tab", detail: "补全", group: .common, action: .chords("tab")),
        .init(id: "enter", glyph: "Enter", caption: "Enter", title: "Enter", detail: "回车", group: .common, action: .chords("enter")),
        .init(id: "space", glyph: "Space", caption: "Space", title: "Space", detail: "空格", group: .common, action: .text(" ")),
        .init(id: "bksp", glyph: "Backspace", caption: "Backspace", title: "Backspace", detail: "删除前一个字符", group: .common, action: .chords("backspace")),
        .init(id: "dpad", glyph: "方向", caption: "方向", title: "方向盘", detail: "点开四向键", group: .direction, action: .directionPad),
        .init(id: "up", glyph: "↑", caption: "↑", title: "上", detail: "上一条历史", group: .direction, action: .chords("up")),
        .init(id: "down", glyph: "↓", caption: "↓", title: "下", detail: "下一条历史", group: .direction, action: .chords("down")),
        .init(id: "left", glyph: "←", caption: "←", title: "左", detail: "", group: .direction, action: .chords("left")),
        .init(id: "right", glyph: "→", caption: "→", title: "右", detail: "", group: .direction, action: .chords("right")),
        .init(id: "home", glyph: "Home", caption: "Home", title: "Home", detail: "行首", group: .direction, action: .chords("home")),
        .init(id: "end", glyph: "End", caption: "End", title: "End", detail: "行尾", group: .direction, action: .chords("end")),
        .init(id: "pgup", glyph: "PgUp", caption: "PgUp", title: "Page Up", detail: "向上翻页", group: .direction, action: .chords("pageup")),
        .init(id: "pgdn", glyph: "PgDn", caption: "PgDn", title: "Page Down", detail: "向下翻页", group: .direction, action: .chords("pagedown")),
        .init(id: "cc", glyph: "Ctrl+C", caption: "Ctrl+C", title: "Ctrl + C", detail: "中断当前命令", group: .combos, action: .chords("ctrl+c")),
        .init(id: "cd", glyph: "Ctrl+D", caption: "Ctrl+D", title: "Ctrl + D", detail: "结束输入 / 退出", group: .combos, action: .chords("ctrl+d")),
        .init(id: "cz", glyph: "Ctrl+Z", caption: "Ctrl+Z", title: "Ctrl + Z", detail: "挂起到后台", group: .combos, action: .chords("ctrl+z")),
        .init(id: "cl", glyph: "Ctrl+L", caption: "Ctrl+L", title: "Ctrl + L", detail: "清屏", group: .combos, action: .chords("ctrl+l")),
        .init(id: "cr", glyph: "Ctrl+R", caption: "Ctrl+R", title: "Ctrl + R", detail: "搜索历史命令", group: .combos, action: .chords("ctrl+r")),
        .init(id: "stab", glyph: "Shift+Tab", caption: "Shift+Tab", title: "Shift + Tab", detail: "Claude Code 切换模式", group: .combos, action: .chords("shift+tab")),
        .init(id: "cb", glyph: "Ctrl+B", caption: "Ctrl+B", title: "Ctrl + B", detail: "tmux 前缀", group: .combos, action: .chords("ctrl+b")),
        .init(id: "slash", glyph: "/", caption: "/", title: "/", detail: "斜杠命令 / 搜索", group: .symbols, action: .text("/")),
        .init(id: "pipe", glyph: "|", caption: "|", title: "|", detail: "管道", group: .symbols, action: .text("|")),
        .init(id: "tilde", glyph: "~", caption: "~", title: "~", detail: "主目录", group: .symbols, action: .text("~")),
        .init(id: "dash", glyph: "-", caption: "-", title: "-", detail: "", group: .symbols, action: .text("-")),
        .init(id: "colon", glyph: ":", caption: ":", title: ":", detail: "vim 命令", group: .symbols, action: .text(":")),
        .init(id: "paste", glyph: "粘贴", caption: "粘贴", title: "粘贴", detail: "粘贴剪贴板", group: .actions, action: .paste),
    ]

    private static let byID = Dictionary(uniqueKeysWithValues: library.map { ($0.id, $0) })
    public static func key(_ id: String) -> TerminalToolbarKey? { byID[id] }
}

public struct TerminalToolbarPreset: Identifiable, Sendable {
    public let id: String
    public let title: String
    public let subtitle: String
    public let keys: [String]
    public static let all: [TerminalToolbarPreset] = [
        .init(id: "default", title: "默认", subtitle: "Tab Enter Space Esc Backspace Ctrl+C", keys: ["tab", "enter", "space", "esc", "bksp", "cc", "dpad"]),
        .init(id: "claude", title: "Claude Code", subtitle: "Esc Shift+Tab / Enter", keys: ["esc", "stab", "slash", "enter", "up", "down", "cc", "paste"]),
        .init(id: "vim", title: "Vim", subtitle: "Esc : / 方向", keys: ["esc", "ctrl", "colon", "slash", "dpad", "cr", "enter"]),
        .init(id: "tmux", title: "tmux", subtitle: "Ctrl+B | - 方向", keys: ["cb", "ctrl", "esc", "dpad", "pipe", "dash", "cc", "enter"]),
    ]
    public static var standard: TerminalToolbarPreset { all[0] }
}

/// One slot on the key row: a library key, or a chord shortcut the user made.
public enum TerminalToolbarItem: Identifiable, Equatable, Sendable {
    case builtin(TerminalToolbarKey)
    case custom(TerminalShortcut)
    public var id: String {
        switch self { case .builtin(let key): key.id; case .custom(let shortcut): shortcut.id }
    }

    private static let legacy = Set(TerminalShortcut.defaults.map(\.id))

    /// Resolves the saved row. Before the user edits it, the row is the default
    /// preset followed by shortcuts made in the older settings screen.
    public static func row(ids: [String]?, shortcuts: [TerminalShortcut]?) -> [TerminalToolbarItem] {
        let custom = shortcuts ?? []
        let ids = ids ?? TerminalToolbarPreset.standard.keys + custom.map(\.id).filter { !legacy.contains($0) }
        var seen = Set<String>()
        return ids.compactMap { id in
            guard seen.insert(id).inserted else { return nil }
            if let key = TerminalToolbarKey.key(id) { return .builtin(key) }
            return custom.first { $0.id == id }.map { .custom($0) }
        }
    }
}

import Foundation
import Testing
@testable import MoshiCore

struct TerminalToolbarTests {
    @Test func unsetRowIsTheDefaultPresetPlusOlderCustomShortcuts() {
        let made = TerminalShortcut(id: "mine", title: "tmux 历史", sequence: "ctrl+b,[")
        let row = TerminalToolbarItem.row(ids: nil, shortcuts: TerminalShortcut.defaults + [made])
        #expect(row.map(\.id) == TerminalToolbarPreset.standard.keys + ["mine"])
        #expect(TerminalToolbarItem.row(ids: nil, shortcuts: nil).map(\.id) == ["tab", "enter", "space", "esc", "bksp", "cc", "dpad"])
    }
    @Test func savedRowKeepsOrderAndDropsUnknownOrRepeatedIDs() {
        let made = TerminalShortcut(id: "mine", title: "x", sequence: "ctrl+x")
        let row = TerminalToolbarItem.row(ids: ["mine", "esc", "gone", "esc", "stab"], shortcuts: [made])
        #expect(row.map(\.id) == ["mine", "esc", "stab"])
        #expect(row.first == .custom(made))
    }
    @Test func everyChordKeyParsesAndIDsAreUnique() throws {
        #expect(Set(TerminalToolbarKey.library.map(\.id)).count == TerminalToolbarKey.library.count)
        for key in TerminalToolbarKey.library {
            if case .chords(let sequence) = key.action { _ = try TerminalShortcut(title: key.title, sequence: sequence).chords() }
            if case .text(let text) = key.action { #expect(text.count == 1 && text.unicodeScalars.allSatisfy { $0.value >= 32 && $0.value < 127 }) }
        }
        for preset in TerminalToolbarPreset.all { #expect(preset.keys.allSatisfy { TerminalToolbarKey.key($0) != nil }) }
    }
    @Test(arguments: [
        ("ctrl", "Ctrl", "Ctrl"), ("alt", "Alt", "Alt / Option"), ("shift", "Shift", "Shift"),
        ("esc", "Esc", "Esc"), ("tab", "Tab", "Tab"), ("enter", "Enter", "Enter"), ("space", "Space", "Space"),
        ("bksp", "Backspace", "Backspace"), ("home", "Home", "Home"), ("end", "End", "End"),
        ("pgup", "PgUp", "Page Up"), ("pgdn", "PgDn", "Page Down"),
        ("cc", "Ctrl+C", "Ctrl + C"), ("cd", "Ctrl+D", "Ctrl + D"), ("cz", "Ctrl+Z", "Ctrl + Z"),
        ("cl", "Ctrl+L", "Ctrl + L"), ("cr", "Ctrl+R", "Ctrl + R"), ("stab", "Shift+Tab", "Shift + Tab"),
        ("cb", "Ctrl+B", "Ctrl + B"),
    ])
    func builtinLabelsUseTitleCase(id: String, glyph: String, title: String) throws {
        let key = try #require(TerminalToolbarKey.key(id))
        #expect(key.glyph == glyph)
        #expect(key.caption == glyph)
        #expect(key.title == title)
    }
    @Test func builtinIDsAndDirectionPadActionAreStable() throws {
        #expect(TerminalToolbarKey.library.map(\.id) == [
            "ctrl", "alt", "shift", "esc", "tab", "enter", "space", "bksp", "dpad", "up", "down", "left", "right",
            "home", "end", "pgup", "pgdn", "cc", "cd", "cz", "cl", "cr", "stab", "cb", "slash", "pipe", "tilde", "dash", "colon", "paste",
        ])
        let dpad = try #require(TerminalToolbarKey.key("dpad"))
        #expect(dpad.isDirectionPad)
        #expect(dpad.action == .directionPad)
        #expect(dpad.symbol == nil)
        #expect(TerminalToolbarKey.library.filter(\.isDirectionPad).map(\.id) == ["dpad"])
        #expect(try TerminalShortcut(title: "History", sequence: "Ctrl+B,[").chords()
            == TerminalShortcut(title: "History", sequence: "ctrl+b,[").chords())
    }
    @Test func presetLabelsUseTitleCaseAndKeepTheirIDs() {
        #expect(TerminalToolbarPreset.all.map(\.id) == ["default", "claude", "vim", "tmux"])
        #expect(TerminalToolbarPreset.all.map(\.title) == ["默认", "Claude Code", "Vim", "tmux"])
        #expect(TerminalToolbarPreset.all.map(\.subtitle) == [
            "Tab Enter Space Esc Backspace Ctrl+C", "Esc Shift+Tab / Enter", "Esc : / 方向", "Ctrl+B | - 方向",
        ])
    }
    @Test func themeFallsBackToTheOlderAppearance() {
        var preferences = Preferences()
        #expect(preferences.resolvedTheme == .system)
        preferences.appearance = .black; #expect(preferences.resolvedTheme == .dark)
        preferences.appearance = .beige; #expect(preferences.resolvedTheme == .light)
        preferences.theme = .dark; #expect(preferences.resolvedTheme == .dark)
        #expect(preferences.resolvedSessionStyle == .moshi)
    }
    @Test func olderDocumentsWithoutTheNewFieldsStillDecode() throws {
        let old = try JSONEncoder().encode(Preferences())
        var json = try #require(JSONSerialization.jsonObject(with: old) as? [String: Any])
        for key in ["theme", "terminalAlwaysDark", "sessionStyle", "terminalToolbar"] { json.removeValue(forKey: key) }
        let decoded = try JSONDecoder().decode(Preferences.self, from: JSONSerialization.data(withJSONObject: json))
        #expect(decoded.theme == nil && decoded.terminalToolbar == nil)
    }
}

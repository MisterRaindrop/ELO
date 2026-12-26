import SwiftUI
import UIKit
import MoshiCore

/// Colors: black and white, with color kept for status only. Orange = needs
/// you, green = online or done, red = denied or failed; a running turn is a
/// neutral spinner. Light is pure white, dark is pure black, in every screen.
struct Palette: Sendable, Equatable {
    let dark: Bool
    var terminalDark: Bool
    var increasedContrast = false
    init(dark: Bool, terminalDark: Bool? = nil) { self.dark = dark; self.terminalDark = terminalDark ?? dark }

    private var ui: Colors { dark ? .dark : .light }
    private var terminal: Colors { terminalDark ? .dark : .light }

    var background: Color { ui.background }
    var card: Color { ui.background }
    var sheet: Color { ui.sheet }
    var ink: Color { ui.ink }
    var ink2: Color { ui.ink2 }
    var secondaryText: Color { increasedContrast ? ui.ink2 : ui.secondary }
    var secondary: Color { secondaryText }
    var placeholder: Color { increasedContrast ? ui.ink2 : ui.placeholder }
    var decorative: Color { increasedContrast ? ui.secondary : ui.decorative }
    // Existing views also use faint for captions and status text.
    var faint: Color { placeholder }
    var line: Color { ui.line }
    var line2: Color { ui.line2 }
    var fill: Color { ui.fill }
    var track: Color { ui.track }
    var bubble: Color { ui.fill }
    var codeBackground: Color { ui.fill }
    var accent: Color { ui.ink }
    var onAccent: Color { ui.background }
    var disabled: Color { ui.disabled }
    var link: Color { ui.ink }
    var need: Color { ui.need }
    var needDot: Color { ui.needDot }
    var needBackground: Color { ui.needBackground }
    var needLine: Color { ui.needLine }
    var working: Color { ui.working }
    var run: Color { ui.ink2 }
    var runDot: Color { ui.runDot }
    var runBackground: Color { ui.fill }
    var ok: Color { ui.ok }
    var okDot: Color { ui.okDot }
    var okBackground: Color { ui.okBackground }
    var bad: Color { ui.bad }
    var badBackground: Color { ui.badBackground }

    var terminalBackground: Color { terminal.background }
    var terminalText: Color { terminal.terminalText }
    var terminalSecondary: Color { increasedContrast ? terminal.ink2 : terminal.placeholder }
    var terminalRule: Color { terminal.line }
    var toolbarBackground: Color { terminal.background }
    var toolbarIcon: Color { terminal.ink2 }
    var floatingLine: Color { terminal.floatingLine }
    var floatingText: Color { terminal.ink }
    var floatingSecondary: Color { increasedContrast ? terminal.ink2 : terminal.secondary }
    var floatingButton: Color { terminal.floatingButton }
    var floatingCard: Color { terminal.floatingCard }
    var shadow: Color { ui.shadow }
    var claude: Color { Self.claudeTint }
    var diffBadge: Color { Self.purpleTint }

    private static let claudeTint = Color(hex: 0xd97757)
    private static let purpleTint = Color(hex: 0x8a6cf0)
    static let iconBlue = Color(hex: 0x2563eb)
    static let iconPink = Color(hex: 0xe5305a)

    // Two immutable tables serve both the app and independently themed terminal.
    private final class Colors: Sendable {
        static let light = Colors(dark: false)
        static let dark = Colors(dark: true)

        let background: Color
        let sheet: Color
        let ink: Color
        let ink2: Color
        let secondary: Color
        let placeholder: Color
        let decorative: Color
        let line: Color
        let line2: Color
        let fill: Color
        let track: Color
        let disabled: Color
        let need: Color
        let needDot: Color
        let needBackground: Color
        let needLine: Color
        let working: Color
        let runDot: Color
        let ok: Color
        let okDot: Color
        let okBackground: Color
        let bad: Color
        let badBackground: Color
        let terminalText: Color
        let floatingLine: Color
        let floatingButton: Color
        let floatingCard: Color
        let shadow: Color

        private init(dark: Bool) {
            background = Color(hex: dark ? 0x000000 : 0xffffff)
            sheet = Color(hex: dark ? 0x1c1c1e : 0xffffff)
            ink = Color(hex: dark ? 0xffffff : 0x0b0b0c)
            ink2 = Color(hex: dark ? 0xd1d1d6 : 0x3c3c43)
            secondary = Color(hex: dark ? 0xababb2 : 0x5b5b61)
            placeholder = Color(hex: dark ? 0x98989f : 0x636369)
            decorative = Color(hex: dark ? 0x58585e : 0xa1a1a6)
            line = Color(hex: dark ? 0x2c2c2e : 0xe3e3e6)
            line2 = Color(hex: dark ? 0x1c1c1e : 0xededf0)
            fill = Color(hex: dark ? 0x1c1c1f : 0xf1f1f3)
            track = Color(hex: dark ? 0x2c2c2e : 0xe5e5ea)
            disabled = Color(hex: dark ? 0x3a3a3c : 0xd1d1d6)
            need = Color(hex: dark ? 0xff9f0a : 0xc05a00)
            needDot = Color(hex: dark ? 0xff9f0a : 0xff9500)
            needBackground = Color(hex: dark ? 0x2b1d08 : 0xfff4e5)
            needLine = Color(hex: dark ? 0x5a3a0a : 0xffd9a8)
            working = Color(hex: dark ? 0xff9a3c : 0xd9620b)
            runDot = Color(hex: dark ? 0x98989f : 0x8e8e93)
            ok = Color(hex: dark ? 0x30d158 : 0x248a3d)
            okDot = Color(hex: dark ? 0x30d158 : 0x34c759)
            okBackground = Color(hex: dark ? 0x0f2a17 : 0xeaf7ee)
            bad = Color(hex: dark ? 0xff453a : 0xff3b30)
            badBackground = Color(hex: dark ? 0x2c1210 : 0xfff0ef)
            terminalText = Color(hex: dark ? 0xdcdce0 : 0x1f2328)
            floatingLine = Color(hex: dark ? 0x38383a : 0xe3e3e6)
            floatingButton = Color(hex: dark ? 0x2c2c2e : 0xf1f1f3)
            floatingCard = (dark ? sheet : Color.white).opacity(0.98)
            shadow = dark ? .clear : Color.black.opacity(0.06)
        }
    }
}

private struct PaletteKey: EnvironmentKey {
    static let defaultValue = Palette(dark: false)
}
extension EnvironmentValues {
    var moshiPalette: Palette {
        get {
            var palette = self[PaletteKey.self]
            palette.increasedContrast = colorSchemeContrast == .increased
            return palette
        }
        set { self[PaletteKey.self] = newValue }
    }
}
extension Color {
    init(hex: UInt32) {
        self.init(.sRGB, red: Double((hex >> 16) & 255) / 255, green: Double((hex >> 8) & 255) / 255, blue: Double(hex & 255) / 255, opacity: 1)
    }
}

struct WorkspaceBackground: View {
    @Environment(\.moshiPalette) private var palette
    var body: some View { palette.background.ignoresSafeArea().accessibilityHidden(true) }
}

/// A card: solid surface, hairline border, soft shadow.
private struct GlassSurface: ViewModifier {
    @Environment(\.moshiPalette) private var palette
    var radius: CGFloat
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content.background(palette.card, in: shape)
            .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
            .shadow(color: palette.shadow, radius: 10, y: 3)
    }
}
extension View {
    func glassSurface(radius: CGFloat = 24) -> some View { modifier(GlassSurface(radius: radius)) }

    /// Apply inside the label, after the visual background. The layout reserves
    /// the entire hit area so adjacent controls cannot overlap.
    nonisolated func controlHitTarget() -> some View {
        frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
    }
}

struct PreviewNotice: View {
    var title = "界面预览 · 尚未连接 Mac"
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        Label(title, systemImage: "circle.dotted").font(.caption2).foregroundStyle(palette.secondary)
    }
}

struct ErrorText: View {
    let text: String?
    var body: some View {
        if let text { Text(text).font(.footnote).foregroundStyle(.red).accessibilityLabel("错误：\(text)") }
    }
}

extension TerminalFont {
    func font(size: Int) -> Font {
        switch self {
        case .sfMono: .system(size: CGFloat(size), design: .monospaced)
        case .menlo: .custom("Menlo", size: CGFloat(size))
        case .courier: .custom("Courier", size: CGFloat(size))
        }
    }
}

// MARK: Shared pieces of the black-and-white lists

/// A tap you can feel, for the few moments that deserve one.
/// Routed through `MoshiHaptics` so all call sites respect the user's haptics toggle and reuse generators.
@MainActor enum Haptics {
    static func tap() { MoshiHaptics.play(.tap) }
    static func select() { MoshiHaptics.play(.selection) }
    static func success() { MoshiHaptics.play(.buildSucceeded) }
    static func warning() { MoshiHaptics.play(.warning) }
}

extension SessionBoardColumn {
    /// The one wording for each state, used on every screen.
    var statusLabel: String {
        switch self {
        case .waiting: "待确认"
        case .running: "运行中"
        case .paused: "空闲"
        case .failed: "失败"
        case .done: "已完成"
        case .unavailable: "离线"
        }
    }
}

/// The mark in front of a session: an orange dot when it waits for you, a
/// spinner while it runs, a green dot when done, a quiet ring otherwise.
struct SessionStatusMark: View {
    let column: SessionBoardColumn
    var width: CGFloat = 28
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Group {
            switch column {
            case .waiting: Circle().fill(palette.needDot).frame(width: 9, height: 9)
            case .running: ProgressView().controlSize(.small).tint(palette.secondary)
            case .done: Circle().fill(palette.okDot).frame(width: 9, height: 9)
            case .failed: Circle().fill(palette.bad).frame(width: 9, height: 9)
            case .paused: Circle().fill(palette.okDot.opacity(0.6)).frame(width: 9, height: 9)
            case .unavailable: Circle().fill(palette.faint).frame(width: 9, height: 9)
            }
        }
        .frame(width: width)
        .accessibilityHidden(true)
    }
}

/// A plain line icon in the text color, in a fixed column so titles line up.
struct RowGlyph: View {
    private static let font = Font.system(size: 16.5, weight: .regular)
    let symbol: String
    var dimmed = false
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Image(systemName: symbol)
            .font(Self.font)
            .foregroundStyle(dimmed ? palette.secondary : palette.ink.opacity(0.82))
            .frame(width: 22)
            .accessibilityHidden(true)
    }
}

/// A small gray header above a group of rows.
struct ListHeader: View {
    let title: String
    var detail: String? = nil
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack {
            Text(title)
            Spacer(minLength: 8)
            if let detail { Text(detail).monospacedDigit() }
        }
        .font(EloTypography.settingsSectionHeader)
        .tracking(EloTypography.settingsSectionHeaderTracking)
        .foregroundStyle(palette.secondary)
        .textCase(nil)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// The primary action: a filled capsule in the ink color.
struct PrimaryCapsuleStyle: ButtonStyle {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Font.system(size: 14, weight: .semibold))
            .frame(maxWidth: .infinity, minHeight: 42)
            .foregroundStyle(enabled ? palette.onAccent : palette.secondary)
            .background(enabled ? palette.accent : palette.fill, in: Capsule())
            .opacity(configuration.isPressed ? 0.7 : 1)
            .contentShape(Capsule())
    }
}

/// The quiet action next to it: a gray capsule; `destructive` turns the text red.
struct SecondaryCapsuleStyle: ButtonStyle {
    var destructive = false
    @Environment(\.moshiPalette) private var palette
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 44)
            .foregroundStyle(destructive ? palette.bad : palette.ink)
            .background(palette.fill, in: Capsule())
            .opacity(configuration.isPressed ? 0.7 : 1)
            .contentShape(Capsule())
    }
}

extension Host {
    private static let macPrefixes = ["macbook", "imac", "mac mini", "mac studio", "mac pro"]
    /// Host records carry no platform, so a Mac is recognised by its address or name.
    func isMac(macName: String) -> Bool {
        let lowered = name.lowercased()
        return ["mac", "local", "localhost"].contains(id.lowercased())
            || ["localhost", "127.0.0.1", "::1"].contains(address.lowercased())
            || lowered == macName.lowercased()
            || Self.macPrefixes.contains { lowered.hasPrefix($0) }
    }
    func symbol(macName: String) -> String { isMac(macName: macName) ? "laptopcomputer" : "server.rack" }
}

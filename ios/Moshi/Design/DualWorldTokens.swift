import SwiftUI
import MoshiCore

/// Minimalist Dual-World design tokens matching `docs/ios-ui-redesign/elo-ios-dual-world-minimal.html`
/// and `docs/ios-ui-redesign/HANDOVER-SPEC.md`.
/// Pure black-white-gray surfaces in both light and dark modes; semantic colors reserved strictly
/// for status dots and the Claude brand send button (`#D97757`).
extension Palette {
    var chatCanvas: Color { Color(hex: dark ? 0x08080A : 0xFFFFFF) }
    var chatBubbleFill: Color { Color(hex: dark ? 0x131317 : 0xF4F4F6) }
    var chatBubbleTopHighlight: Color { Color.white.opacity(dark ? 0.06 : 0.4) }
    var chatBubbleRing: Color { dark ? Color.white.opacity(0.075) : Color.black.opacity(0.055) }
    var chatFloatFill: Color { Color(hex: dark ? 0x1D1D21 : 0xFFFFFF) }
    var chatComposerFill: Color { Color(hex: dark ? 0x15151A : 0xFFFFFF) }
    var chatComposerFrame: Color { Color(hex: dark ? 0x0D0D11 : 0xF7F7F9) }
    var chatComposerOuterRing: Color { dark ? Color.white.opacity(0.065) : Color.black.opacity(0.045) }
    var chatAccentBlue: Color { Color(hex: 0x3E63D8) }

    var bgSoft: Color { Color(hex: dark ? 0x131317 : 0xF7F7F8) }
    var drawerBackground: Color { Color(hex: dark ? 0x111114 : 0xFBFBFC) }
    var settingsCard: Color { Color(hex: dark ? 0x16161B : 0xFFFFFF) }
    var fill2: Color { Color(hex: dark ? 0x282830 : 0xE6E6EA) }
    var muted: Color { placeholder }
    var invertedBg: Color { Color(hex: dark ? 0xF4F4F5 : 0x141416) }
    var invertedFg: Color { Color(hex: dark ? 0x0A0A0C : 0xFFFFFF) }
    var subtleLine: Color { dark ? Color.white.opacity(0.095) : Color.black.opacity(0.08) }
    var popoverSurface: Color { dark ? Color(hex: 0x1C1C22).opacity(0.96) : Color.white.opacity(0.96) }

    /// Semantic status dot colors (only place semantic color appears besides Claude send button).
    var dotWait: Color { Color(hex: dark ? 0xF59E0B : 0xD97706) }
    var dotRun: Color { Color(hex: dark ? 0x60A5FA : 0x2563EB) }
    var dotOk: Color { Color(hex: dark ? 0x4ADE80 : 0x16A34A) }
    var dotOff: Color { Color(hex: dark ? 0x4E4E55 : 0xB4B4BA) }
    var switchOn: Color { Color(hex: dark ? 0x22C55E : 0x16A34A) }

    /// Signature warm terracotta for Claude send button & Claude brand emblem.
    var claudeClay: Color { Color(hex: 0xD97757) }
    var claudeSendBackground: Color { Color(hex: increasedContrast ? 0x913D27 : 0xB6583B) }
}

/// 100% unified Work & Chat typography tokens (SF Pro / PingFang SC).
enum EloTypography {
    static let navTitle = Font.system(.headline, weight: .semibold)
    static let navTitleTracking: CGFloat = -0.25
    static let navSubtitle = Font.system(.caption)
    static let navSubtitleMono = Font.system(.caption, design: .monospaced)
    static let greeting = Font.system(.title3, weight: .medium)
    static let greetingTracking: CGFloat = -0.3
    static let sidebarItem = Font.system(.subheadline, weight: .medium)
    static let sidebarItemTracking: CGFloat = -0.2
    static let sidebarSubItem = Font.system(.subheadline, weight: .medium)
    static let sidebarFolder = Font.system(.footnote, weight: .semibold)
    static let bodyInput = Font.system(.callout)
    static let bodyInputTracking: CGFloat = -0.15

    // MARK: - Unified Settings Typography Scale
    // Compact, balanced hierarchy across every Level-1, Level-2, and Level-3 Settings view.
    static let settingsTitle = Font.system(.headline, weight: .semibold)
    static let settingsTitleTracking: CGFloat = -0.2
    static let settingsRow = Font.system(.subheadline, weight: .medium)
    static let settingsRowTracking: CGFloat = -0.15
    static let settingsBody = Font.system(.subheadline)
    static let settingsValue = Font.system(.footnote)
    static let settingsSubtitle = Font.system(.caption)
    static let settingsSectionHeader = Font.system(.caption, weight: .semibold)
    static let settingsSectionHeaderTracking: CGFloat = -0.1
    static let settingsSectionFooter = Font.system(.caption)
    static let settingsBadge = Font.system(.caption2, weight: .medium)
    static let settingsMono = Font.system(.caption, design: .monospaced)
    static let settingsButton = Font.system(.subheadline, weight: .medium)
    static let settingsMetric = Font.system(.title3, weight: .semibold).monospacedDigit()
    static let sectionKicker = Font.system(.caption, weight: .semibold)
    static let compactChip = Font.system(.caption, weight: .medium)
    static let monoMeta = Font.system(.caption, design: .monospaced)
}

/// Shared Settings section header matching ELO's compact monochrome scale.
struct EloSettingsSectionHeader: View {
    let title: String
    var detail: String? = nil
    @Environment(\.moshiPalette) private var palette

    init(_ title: String, detail: String? = nil) {
        self.title = title
        self.detail = detail
    }

    var body: some View {
        HStack {
            Text(title)
            if let detail {
                Spacer(minLength: 8)
                Text(detail).monospacedDigit()
            }
        }
        .font(EloTypography.settingsSectionHeader)
        .tracking(EloTypography.settingsSectionHeaderTracking)
        .foregroundStyle(palette.secondary)
        .textCase(nil)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// Shared Settings section footer: crisp 11.5pt muted guidance, never larger than row subtitles.
struct EloSettingsSectionFooter: View {
    let text: String
    @Environment(\.moshiPalette) private var palette

    init(_ text: String) {
        self.text = text
    }

    var body: some View {
        Text(text)
            .font(EloTypography.settingsSectionFooter)
            .foregroundStyle(palette.secondary)
            .lineSpacing(1.5)
            .textCase(nil)
    }
}

/// Shared inset-grouped list chrome for Settings subpages: soft backdrop, crisp white/dark cards,
/// compact row cadence, and consistent default typography.
struct EloSettingsListChromeModifier: ViewModifier {
    @Environment(\.moshiPalette) private var palette

    func body(content: Content) -> some View {
        content
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(palette.bgSoft)
            .environment(\.defaultMinListRowHeight, 42)
            .font(EloTypography.settingsRow)
            .tint(palette.ink)
    }
}

extension View {
    func eloSettingsListChrome() -> some View {
        modifier(EloSettingsListChromeModifier())
    }
}

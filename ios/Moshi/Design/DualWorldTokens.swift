import SwiftUI
import MoshiCore

/// Minimalist Dual-World design tokens matching `docs/ios-ui-redesign/elo-ios-dual-world-minimal.html`
/// and `docs/ios-ui-redesign/HANDOVER-SPEC.md`.
/// Pure black-white-gray surfaces in both light and dark modes; semantic colors reserved strictly
/// for status dots and the Claude brand send button (`#D97757`).
extension Palette {
    var bgSoft: Color { Color(hex: dark ? 0x131317 : 0xF7F7F8) }
    var drawerBackground: Color { Color(hex: dark ? 0x111114 : 0xFBFBFC) }
    var settingsCard: Color { Color(hex: dark ? 0x16161B : 0xFFFFFF) }
    var fill2: Color { Color(hex: dark ? 0x282830 : 0xE6E6EA) }
    var muted: Color { Color(hex: dark ? 0x58585E : 0xA1A1A6) }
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
}

/// 100% unified Work & Chat typography tokens (SF Pro / PingFang SC).
enum EloTypography {
    /// Unified centered top navigation title: 16pt Semibold, -0.25 tracking.
    static let navTitle = Font.system(size: 16, weight: .semibold)
    static let navTitleTracking: CGFloat = -0.25

    /// Sub-title under centered nav bar (e.g. passive model name in Chat, host/project in Session).
    static let navSubtitle = Font.system(size: 11, weight: .regular)
    static let navSubtitleMono = Font.system(size: 11, weight: .regular, design: .monospaced)

    /// Airy empty-state greeting (`有什么想聊的？` / `准备开始什么任务？`): 20pt Medium.
    static let greeting = Font.system(size: 20, weight: .medium)
    static let greetingTracking: CGFloat = -0.3

    /// Sidebar row label: 14pt Medium, -0.2 tracking.
    static let sidebarItem = Font.system(size: 14, weight: .medium)
    static let sidebarItemTracking: CGFloat = -0.2

    /// Sidebar sub-row (worktree/session): 13.5pt Medium.
    static let sidebarSubItem = Font.system(size: 13.5, weight: .medium)

    /// Sidebar folder title: 13pt Semibold.
    static let sidebarFolder = Font.system(size: 13, weight: .semibold)

    /// Body copy & capsule text input: 14.5pt Regular, -0.15 tracking.
    static let bodyInput = Font.system(size: 14.5, weight: .regular)
    static let bodyInputTracking: CGFloat = -0.15

    // MARK: - Unified Settings Typography Scale
    // Compact, balanced hierarchy across every Level-1, Level-2, and Level-3 Settings view.

    /// Settings card / device hero title: 15.5pt Semibold, -0.2 tracking.
    static let settingsTitle = Font.system(size: 15.5, weight: .semibold)
    static let settingsTitleTracking: CGFloat = -0.2

    /// Settings primary row title (nav rows, toggles, pickers, actions): 14pt Medium, -0.15 tracking.
    static let settingsRow = Font.system(size: 14, weight: .medium)
    static let settingsRowTracking: CGFloat = -0.15

    /// Settings body / form input / picker text: 13.5pt Regular.
    static let settingsBody = Font.system(size: 13.5, weight: .regular)

    /// Settings trailing detail / LabeledContent value / status text: 13pt Regular.
    static let settingsValue = Font.system(size: 13, weight: .regular)

    /// Settings row subtitle / description under a row title: 11.5pt Regular.
    static let settingsSubtitle = Font.system(size: 11.5, weight: .regular)

    /// Settings section header: 11.5pt Semibold, -0.1 tracking (never iOS default ALL-CAPS).
    static let settingsSectionHeader = Font.system(size: 11.5, weight: .semibold)
    static let settingsSectionHeaderTracking: CGFloat = -0.1

    /// Settings section footer: 11.5pt Regular (never larger than row subtitles).
    static let settingsSectionFooter = Font.system(size: 11.5, weight: .regular)

    /// Settings inline badge / pill / status tag: 10.5pt Medium.
    static let settingsBadge = Font.system(size: 10.5, weight: .medium)

    /// Settings monospace metadata (addresses, ports, versions, paths, keys): 11pt Mono.
    static let settingsMono = Font.system(size: 11, weight: .regular, design: .monospaced)

    /// Settings primary / destructive action button text inside cards: 14pt Medium.
    static let settingsButton = Font.system(size: 14, weight: .medium)

    /// Compact KPI figure in Usage / Stats cards: 18pt Semibold MonospacedDigit.
    static let settingsMetric = Font.system(size: 18, weight: .semibold).monospacedDigit()

    /// Section kicker (`进行中 · N`, `快速模板`, `Bot 信息`): 12pt Semibold.
    static let sectionKicker = Font.system(size: 12, weight: .semibold)

    /// Compact context chip text in New Work: 10.5pt Medium.
    static let compactChip = Font.system(size: 10.5, weight: .medium)

    /// Monospace metadata (`project · host`, breadcrumbs, branch pills): 11.5pt Mono.
    static let monoMeta = Font.system(size: 11.5, weight: .regular, design: .monospaced)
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

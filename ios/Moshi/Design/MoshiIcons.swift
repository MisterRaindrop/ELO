import SwiftUI
import MoshiCore

/// Centralized icon lookup for Moshi iOS:
/// - Keeps SF Symbols for 95% of UI chrome.
/// - Supplements with single-color Template SVGs in `Assets.xcassets/Icons`
///   for official Agent marks and developer Git/PR glyphs where SF Symbols fall short.
enum MoshiAgentGlyph: Equatable {
    case asset(String)
    case colorAsset(String, fallbackAsset: String)
    case system(String)
}

enum MoshiGitGlyph: String {
    case fileDiff = "git-file-diff"
    case prOpen = "git-pr-open"
    case prDraft = "git-pr-draft"
    case prMerged = "git-pr-merged"
    case prClosed = "git-pr-closed"
    case commit = "git-commit"
    case issue = "git-issue"
}

struct MoshiAgentBrandIcon: View {
    let agentType: String?
    var size: CGFloat = 15
    @Environment(\.moshiPalette) private var palette

    private static let gemini = Color(hex: 0x3B82F6)
    private static let antigravity = Color(hex: 0x2B7FFF)

    static func spec(for raw: String?, palette: Palette) -> (glyph: MoshiAgentGlyph, color: Color) {
        switch (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "claude", "claude-code", "claudeagent":
            return (.asset("agent-claude"), palette.claude)
        case "codex", "openai":
            return (.asset("agent-codex"), palette.ink)
        case "gemini":
            return (.asset("agent-gemini"), gemini)
        case "opencode":
            return (.asset("agent-opencode"), .teal)
        case "antigravity", "agy":
            return (.colorAsset("agent-antigravity-color", fallbackAsset: "agent-antigravity-outline"), antigravity)
        default:
            return (.system("terminal"), palette.secondary)
        }
    }

    var body: some View {
        let resolved = Self.spec(for: agentType, palette: palette)
        AgentGlyphImage(glyph: resolved.glyph, color: resolved.color, size: size).equatable()
    }
}

struct AgentGlyphImage: View, Equatable {
    let glyph: MoshiAgentGlyph
    let color: Color
    let size: CGFloat

    private static let hasAntigravityAsset = UIImage(named: "agent-antigravity-color") != nil

    var body: some View {
        Group {
            switch glyph {
            case .asset(let name):
                Image(name)
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .frame(width: size, height: size)
                    .foregroundStyle(color)
            case .colorAsset(let name, let fallback):
                if name == "agent-antigravity-color" ? Self.hasAntigravityAsset : UIImage(named: name) != nil {
                    Image(name)
                        .renderingMode(.original)
                        .resizable()
                        .scaledToFit()
                        .frame(width: size, height: size)
                } else {
                    Image(fallback)
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .frame(width: size, height: size)
                        .foregroundStyle(color)
                }
            case .system(let symbol):
                Image(systemName: symbol)
                    .font(.system(size: size, weight: .semibold))
                    .foregroundStyle(color)
            }
        }
        .accessibilityHidden(true)
    }
}

struct MoshiGitIcon: View {
    let kind: MoshiGitGlyph
    var size: CGFloat = 15
    var tint: Color? = nil
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Image(kind.rawValue)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .foregroundStyle(tint ?? palette.ink)
            .accessibilityHidden(true)
    }
}

struct MoshiFileTypeIcon: View {
    let path: String
    var isDirectory: Bool = false
    var size: CGFloat = 24
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        if isDirectory {
            Image(systemName: "folder.fill")
                .font(.system(size: size * 0.62, weight: .medium))
                .foregroundStyle(palette.ink2)
                .frame(width: size, height: size)
                .accessibilityHidden(true)
        } else {
            let kind = FileTypeIconKind(path: path)
            let tint = color(for: kind.tone)
            if let badge = kind.badgeText {
                Text(badge)
                    .font(.system(size: badge.count >= 3 ? size * 0.30 : size * 0.36, weight: .bold, design: .monospaced))
                    .foregroundStyle(tint)
                    .frame(width: size, height: size)
                    .background(tint.opacity(0.12), in: .rect(cornerRadius: max(5, size * 0.24)))
                    .accessibilityHidden(true)
            } else {
                Image(systemName: kind.sfSymbol)
                    .font(.system(size: size * 0.56, weight: .medium))
                    .foregroundStyle(tint)
                    .frame(width: size, height: size)
                    .background(tint.opacity(0.10), in: .rect(cornerRadius: max(5, size * 0.24)))
                    .accessibilityHidden(true)
            }
        }
    }

    private func color(for tone: FileTypeTone) -> Color {
        switch tone {
        case .neutral: palette.secondary
        case .orange: palette.working
        case .blue: Palette.iconBlue
        case .yellow: palette.need
        case .cyan: .teal
        case .green: palette.ok
        case .purple: palette.diffBadge
        case .pink: Palette.iconPink
        case .red: palette.bad
        }
    }
}

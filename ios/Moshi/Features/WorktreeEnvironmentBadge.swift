import MoshiCore
import SwiftUI

// MARK: - Worktree / Host Environment & Hibernation Model

enum WorktreeEnvironmentKind: Equatable, Sendable {
    case cloudVM(provider: String?)
    case devContainer

    var symbolName: String {
        switch self {
        case .cloudVM: "cloud.fill"
        case .devContainer: "shippingbox.fill"
        }
    }

    func localizedLabel(in lang: ResolvedAppLanguage) -> String {
        switch self {
        case .cloudVM(let provider):
            if let provider, !provider.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return "Cloud VM · \(provider)"
            }
            return "Cloud VM"
        case .devContainer:
            return "DevContainer"
        }
    }
}

struct WorktreeEnvironmentState: Equatable, Sendable {
    let environment: WorktreeEnvironmentKind?
    let isHibernated: Bool

    var symbolName: String {
        if isHibernated { return "moon.zzz.fill" }
        return environment?.symbolName ?? "cloud.fill"
    }

    func localizedLabel(in lang: ResolvedAppLanguage) -> String {
        if isHibernated {
            let hibernatedText = lang.t("Hibernated", zh: "已休眠")
            if let environment {
                return "\(environment.localizedLabel(in: lang)) · \(hibernatedText)"
            }
            return hibernatedText
        }
        return environment?.localizedLabel(in: lang) ?? ""
    }

    /// Resolves Cloud VM / DevContainer / Hibernated badge state from host and/or session metadata.
    /// Returns `nil` when no specialized environment or hibernation metadata is present (100% backwards-compatible).
    static func resolve(host: Host?, session: TerminalSession? = nil) -> WorktreeEnvironmentState? {
        let envKind = detectEnvironment(
            sessionKind: session?.environmentKind,
            hostKind: host?.environmentKind,
            hostProvider: host?.provider,
            hostRuntime: host?.runtimeState,
            hostTransport: host?.preferredTransport
        )
        let hibernated = detectHibernated(host: host, session: session)
        guard envKind != nil || hibernated else { return nil }
        return WorktreeEnvironmentState(environment: envKind, isHibernated: hibernated)
    }

    private static let cloudProviders: Set<String> = [
        "fly", "fly.io", "hetzner", "daytona", "e2b", "sprites", "modal", "cloud", "byo", "aws", "gcp", "azure",
    ]

    private static func detectEnvironment(
        sessionKind: String?,
        hostKind: String?,
        hostProvider: String?,
        hostRuntime: String?,
        hostTransport: String?
    ) -> WorktreeEnvironmentKind? {
        let candidates = [sessionKind, hostKind, hostRuntime, hostTransport]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }

        for value in candidates {
            if value == "devcontainer" || value == "dev_container" || value == "dev-container" {
                return .devContainer
            }
            if value == "cloud_vm" || value == "cloudvm" || value == "cloud-vm" || value == "cloud" {
                let provider = normalizedProvider(hostProvider)
                return .cloudVM(provider: provider)
            }
        }

        if let provider = normalizedProvider(hostProvider) {
            let lower = provider.lowercased()
            if lower == "devcontainer" || lower == "dev-container" || lower == "dev_container" {
                return .devContainer
            }
            if cloudProviders.contains(lower) {
                return .cloudVM(provider: provider)
            }
        }

        return nil
    }

    private static func normalizedProvider(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func detectHibernated(host: Host?, session: TerminalSession?) -> Bool {
        if session?.hibernated == true || host?.hibernated == true {
            return true
        }
        let sessionState = session?.state?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if sessionState == "hibernated" || sessionState == "sleeping" {
            return true
        }
        let hostState = host?.runtimeState?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if hostState == "hibernated" || hostState == "sleeping" {
            return true
        }
        return false
    }
}

// MARK: - Compact SwiftUI Pill

/// Compact pill displaying `Cloud VM`, `DevContainer`, or `Hibernated` state
/// with an optional inline **Wake** action button when hibernated.
struct WorktreeEnvironmentBadge: View {
    let state: WorktreeEnvironmentState
    var isWaking: Bool = false
    var onWake: (() -> Void)? = nil

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private var tintColor: Color {
        if state.isHibernated { return palette.need }
        switch state.environment {
        case .cloudVM: return palette.diffBadge
        case .devContainer: return palette.ok
        case nil: return palette.secondary
        }
    }

    private var backgroundColor: Color {
        if state.isHibernated { return palette.needBackground }
        return tintColor.opacity(0.12)
    }

    var body: some View {
        HStack(spacing: 5) {
            HStack(spacing: 4) {
                Image(systemName: state.symbolName)
                    .font(.caption2.weight(.semibold))
                    .accessibilityHidden(true)
                Text(state.localizedLabel(in: lang))
                    .font(.caption2.weight(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(tintColor)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(backgroundColor, in: Capsule())
            .overlay(Capsule().strokeBorder(tintColor.opacity(0.28), lineWidth: 0.5))
            .accessibilityIdentifier("worktreeEnv.pill")

            if state.isHibernated, let onWake {
                Button {
                    Haptics.tap()
                    onWake()
                } label: {
                    HStack(spacing: 3) {
                        if isWaking {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(palette.onAccent)
                        } else {
                            Image(systemName: "bolt.fill")
                                .font(.caption2.weight(.semibold))
                        }
                        Text(lang.t("Wake", zh: "唤醒"))
                            .font(.caption2.weight(.semibold))
                    }
                    .foregroundStyle(palette.onAccent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(palette.accent, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isWaking)
                .accessibilityLabel(lang.t("Wake environment", zh: "唤醒休眠环境"))
                .accessibilityIdentifier("worktreeEnv.wakeButton")
            }
        }
        .fixedSize()
    }
}

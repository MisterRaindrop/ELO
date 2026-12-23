import SwiftUI
import MoshiCore

private struct EloLanguageKey: EnvironmentKey {
    static let defaultValue: ResolvedAppLanguage = EloL10n.currentLanguage
}

extension EnvironmentValues {
    var eloLanguage: ResolvedAppLanguage {
        get { self[EloLanguageKey.self] }
        set { self[EloLanguageKey.self] = newValue }
    }
}

/// System · English · 简体中文 language selector persisted in `WorkspaceStore.preferences`.
struct LanguagePicker: View {
    var willChange: () -> Void = {}
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        let language = store.preferences.resolvedAppLanguage
        HStack(spacing: 4) {
            ForEach(AppLanguage.allCases) { option in
                let selected = language == option
                Button {
                    guard !selected else { return }
                    willChange()
                    store.preferences.appLanguage = option
                    EloL10n.setOverride(option)
                    BotMonitor.registerCategories()
                } label: {
                    Text(option.localizedTitle(in: lang))
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                        .frame(maxWidth: .infinity, minHeight: 36)
                        .foregroundStyle(selected ? palette.ink : palette.secondary)
                        .background(selected ? palette.card : .clear, in: .rect(cornerRadius: 9))
                        .shadow(color: selected ? palette.shadow : .clear, radius: 2, y: 1)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("language.\(option.rawValue)")
                .accessibilityAddTraits(selected ? [.isSelected] : [])
            }
        }
        .padding(3)
        .background(palette.fill, in: .rect(cornerRadius: 12))
    }
}

import Foundation
import os

/// User-facing language preference for the iOS app.
/// `.system` follows `Locale.preferredLanguages` and `Locale.autoupdatingCurrent`.
public enum AppLanguage: String, Codable, CaseIterable, Identifiable, Sendable {
    case system
    case en
    case zhHans = "zh-Hans"

    public var id: String { rawValue }

    public func resolved(preferredLanguages: [String] = Locale.preferredLanguages) -> ResolvedAppLanguage {
        switch self {
        case .en:
            return .en
        case .zhHans:
            return .zhHans
        case .system:
            guard let first = preferredLanguages.first?.lowercased() else { return .en }
            return first.hasPrefix("zh") ? .zhHans : .en
        }
    }

    public var locale: Locale {
        switch self {
        case .system:
            return .autoupdatingCurrent
        case .en:
            return Locale(identifier: "en")
        case .zhHans:
            return Locale(identifier: "zh-Hans")
        }
    }

    public func localizedTitle(in language: ResolvedAppLanguage) -> String {
        switch self {
        case .system:
            return language.t("System", zh: "跟随系统")
        case .en:
            return "English"
        case .zhHans:
            return "简体中文"
        }
    }
}

/// Concrete language selected after resolving `.system` against `Locale.preferredLanguages`.
public enum ResolvedAppLanguage: String, Equatable, Hashable, Sendable {
    case en
    case zhHans = "zh-Hans"

    public var isChinese: Bool { self == .zhHans }

    /// Language tag accepted by ELO Mac desktop commands ("en" | "zh-CN").
    public var desktopCode: String { isChinese ? "zh-CN" : "en" }

    /// Speech recognition / locale identifier when an explicit language is required.
    public var locale: Locale {
        isChinese ? Locale(identifier: "zh-Hans") : Locale(identifier: "en")
    }

    public func t(_ en: String, zh: String) -> String {
        isChinese ? zh : en
    }
}

/// Lightweight localization helper backed by `Locale.preferredLanguages` with an optional in-app override.
public enum EloL10n {
    private static let state = OSAllocatedUnfairLock<AppLanguage>(initialState: .system)

    public static var override: AppLanguage {
        get { state.withLock { $0 } }
        set { state.withLock { $0 = newValue } }
    }

    public static func setOverride(_ language: AppLanguage) {
        override = language
    }

    public static func resolve(
        _ language: AppLanguage? = nil,
        preferredLanguages: [String] = Locale.preferredLanguages
    ) -> ResolvedAppLanguage {
        (language ?? override).resolved(preferredLanguages: preferredLanguages)
    }

    public static var currentLanguage: ResolvedAppLanguage {
        resolve()
    }

    public static var isChinese: Bool {
        currentLanguage.isChinese
    }

    public static var currentLocale: Locale {
        override.locale
    }

    public static func t(_ en: String, zh: String, language: ResolvedAppLanguage? = nil) -> String {
        (language ?? currentLanguage).t(en, zh: zh)
    }

    public static func t(
        _ en: String,
        zh: String,
        appLanguage: AppLanguage,
        preferredLanguages: [String] = Locale.preferredLanguages
    ) -> String {
        appLanguage.resolved(preferredLanguages: preferredLanguages).t(en, zh: zh)
    }
}

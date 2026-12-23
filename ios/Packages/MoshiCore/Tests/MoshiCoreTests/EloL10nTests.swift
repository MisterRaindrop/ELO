import Foundation
import Network
import Testing
@testable import MoshiCore

@Suite("EloL10n")
struct EloL10nTests {
    @Test func resolvesSystemAndOverrideLanguages() {
        #expect(AppLanguage.system.resolved(preferredLanguages: ["en-US"]) == .en)
        #expect(AppLanguage.system.resolved(preferredLanguages: ["ja-JP", "en-US"]) == .en)
        #expect(AppLanguage.system.resolved(preferredLanguages: ["zh-Hans-CN"]) == .zhHans)
        #expect(AppLanguage.system.resolved(preferredLanguages: ["zh-Hant-TW"]) == .zhHans)
        #expect(AppLanguage.en.resolved(preferredLanguages: ["zh-Hans-CN"]) == .en)
        #expect(AppLanguage.zhHans.resolved(preferredLanguages: ["en-US"]) == .zhHans)

        #expect(AppLanguage.system.locale == Locale.autoupdatingCurrent)
        #expect(AppLanguage.en.locale.identifier == "en")
        #expect(AppLanguage.zhHans.locale.identifier == "zh-Hans")
    }

    @Test func translatesForEnglishAndChinese() {
        #expect(EloL10n.t("Settings", zh: "设置", language: .en) == "Settings")
        #expect(EloL10n.t("Settings", zh: "设置", language: .zhHans) == "设置")
        #expect(EloL10n.t("Approve", zh: "批准", appLanguage: .system, preferredLanguages: ["en-GB"]) == "Approve")
        #expect(EloL10n.t("Approve", zh: "批准", appLanguage: .system, preferredLanguages: ["zh-Hans-CN"]) == "批准")
        #expect(ResolvedAppLanguage.en.desktopCode == "en")
        #expect(ResolvedAppLanguage.zhHans.desktopCode == "zh-CN")
    }

    @Test func localizedEnumTitlesMatchBothLanguages() {
        #expect(ColorTheme.system.localizedTitle(in: .en) == "System")
        #expect(ColorTheme.system.localizedTitle(in: .zhHans) == "跟随系统")
        #expect(DefaultSessionView.chat.localizedTitle(in: .en) == "Native Chat")
        #expect(DefaultSessionView.terminal.localizedTitle(in: .en) == "Ghostty Terminal")
        #expect(SessionStyle.moshi.localizedTitle(in: .en) == "Native Cards")
        #expect(SessionStyle.claude.localizedTitle(in: .en) == "Claude TUI")
        #expect(AppLanguage.system.localizedTitle(in: .en) == "System")
        #expect(AppLanguage.system.localizedTitle(in: .zhHans) == "跟随系统")
    }

    @Test func preferencesBackwardsCompatibilityAndPersistence() throws {
        // Older persisted preferences without appLanguage decode cleanly and default to .system.
        let legacyJSON = Data(#"{"appearance":"glass","terminalFont":"sfMono","terminalSize":12,"focusedTaskIDs":[],"selectedStageID":"verify","mode":"Task"}"#.utf8)
        let decodedLegacy = try JSONDecoder().decode(Preferences.self, from: legacyJSON)
        #expect(decodedLegacy.appLanguage == nil)
        #expect(decodedLegacy.resolvedAppLanguage == .system)

        var updated = decodedLegacy
        updated.appLanguage = .en
        let roundTrip = try JSONDecoder().decode(Preferences.self, from: JSONEncoder().encode(updated))
        #expect(roundTrip.appLanguage == .en)
        #expect(roundTrip.resolvedAppLanguage == .en)
    }

    @Test func connectionDiagnosisSupportsEnglishAndChinese() {
        let enTimeout = ConnectionDiagnosis.explain(URLError(.timedOut), language: .en)
        #expect(enTimeout.cause.contains("timed out"))
        #expect(enTimeout.check.contains("ELO"))

        let enRefused = ConnectionDiagnosis.explain(NWError.posix(.ECONNREFUSED), language: .en)
        #expect(enRefused.check.contains("Phone Connection"))

        let zhRefused = ConnectionDiagnosis.explain(NWError.posix(.ECONNREFUSED), language: .zhHans)
        #expect(zhRefused.check.contains("手机连接"))
    }

    @Test @MainActor func workspaceStoreLocalizedConnectionStatusAndDiagnosis() {
        let store = WorkspaceStore(persistence: nil)
        #expect(store.localizedConnectionStatus(in: .en) == "Local Preview")
        #expect(store.localizedConnectionStatus(in: .zhHans) == "本地预览")

        store.connectionRestorationFailed(URLError(.cannotFindHost))
        #expect(store.localizedConnectionStatus(in: .en) == "Could Not Restore Connection")
        #expect(store.localizedConnectionDiagnosis(in: .en)?.cause.contains("Mac pairing") == true)
        #expect(store.localizedConnectionDiagnosis(in: .zhHans)?.cause.contains("配对信息") == true)
    }
}

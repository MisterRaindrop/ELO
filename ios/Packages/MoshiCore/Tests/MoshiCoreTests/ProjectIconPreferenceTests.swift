import Foundation
import Testing
import MoshiCore

struct ProjectIconPreferenceTests {
    @Test func catalogUsesTheMacAndBotAvatarKeys() {
        #expect(ProjectIconResolver.symbolKeys == [
            "terminal", "cpu", "server", "database", "cloud", "globe", "branch", "bug",
            "testtube", "hammer", "wrench", "gear", "shield", "lock", "key", "chart",
            "gauge", "doc", "folder", "book", "checklist", "calendar", "bell", "flag",
            "paperplane", "bolt", "sparkles", "wand", "eye", "cube", "leaf", "heart",
        ])
        #expect(ProjectIconColor.allCases.map(\.rawValue) == [
            "graphite", "orange", "blue", "green", "teal", "purple", "indigo", "red", "amber", "pink",
        ])
    }

    @Test func resolvesLatinInitialsAndFirstCJKCharacter() {
        #expect(ProjectIconResolver.autoMonogram(for: "  Moshi Hub  ") == ("MH", .purple))
        #expect(ProjectIconResolver.autoMonogram(for: "Cascade") == ("C", .blue))
        #expect(ProjectIconResolver.autoMonogram(for: "中文项目") == ("中", .green))
        #expect(ProjectIconResolver.autoMonogram(for: "École André") == ("ÉA", .teal))
        #expect(ProjectIconResolver.autoMonogram(for: "\n ") == ("?", .graphite))
        #expect(ProjectIconResolver.autoMonogram(for: "cascade-cli").text == "CC")
        #expect(ProjectIconResolver.autoMonogram(for: "한글 Workspace").text == "한")
    }

    @Test func hashesBothUTF16UnitsOfSupplementaryCharacters() {
        #expect(ProjectIconResolver.autoMonogram(for: "🚀 Cascade App") == ("CA", .indigo))
    }

    @Test func roundTripsOverridesAndTriagePreferences() throws {
        var preferences = Preferences()
        preferences.projectIcons = ["symbol": .symbol(name: "database", color: .green),
                                    "emoji": .emoji("🧪"), "text": .monogram(text: "MH", color: .amber)]
        preferences.snoozedSessionUntil = ["session": Date(timeIntervalSince1970: 1_800_000_000)]
        preferences.quotaAlertThresholdPercent = 30
        let saved = try JSONEncoder().encode(preferences)
        let restored = try JSONDecoder().decode(Preferences.self, from: saved)
        #expect(restored == preferences)
        #expect(restored.resolvedQuotaAlertThresholdPercent == 30)
    }

    @Test func decodesLegacyPreferencesWithDefaultQuotaThreshold() throws {
        let legacy = Data("""
            {"appearance":"glass","terminalFont":"sfMono","terminalSize":12,
             "focusedTaskIDs":[],"selectedStageID":"verify","mode":"Task"}
            """.utf8)
        let old = try JSONDecoder().decode(Preferences.self, from: legacy)
        #expect(old.projectIcons == nil)
        #expect(old.snoozedSessionUntil == nil)
        #expect(old.quotaAlertThresholdPercent == nil)
        #expect(old.resolvedQuotaAlertThresholdPercent == 15)
    }
}

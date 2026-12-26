import Foundation
import Testing
import MoshiCore

struct PerNodeRoutePreferenceTests {
    private let mac = "mac/abc"
    private let linux = "uplink/space/linux-1"

    @Test func defaultsToAutoWithoutNodeOrGlobalPath() {
        let preferences = Preferences()
        #expect(preferences.resolvedConnectionPath(forNodeID: mac) == "Auto")
        #expect(preferences.resolvedConnectionPath(forNodeID: nil) == "Auto")
    }

    @Test func fallsBackToLegacyGlobalPath() {
        var preferences = Preferences()
        preferences.preferredConnectionPath = "Relay"
        #expect(preferences.resolvedConnectionPath(forNodeID: mac) == "Relay")
        #expect(preferences.resolvedConnectionPath(forNodeID: nil) == "Relay")
    }

    @Test func overrideOnlyAffectsTheSelectedNode() {
        var preferences = Preferences()
        preferences.preferredConnectionPath = "Relay"
        preferences.setConnectionPath("LAN", forNodeID: mac)

        #expect(preferences.resolvedConnectionPath(forNodeID: mac) == "LAN")
        #expect(preferences.resolvedConnectionPath(forNodeID: linux) == "Relay")
        #expect(preferences.preferredConnectionPath == "Relay")
    }

    @Test(arguments: ["Auto", nil] as [String?])
    func resettingOneNodePreservesOtherOverridesUntilTheLastIsRemoved(_ reset: String?) {
        var preferences = Preferences()
        preferences.preferredConnectionPath = "Relay"
        preferences.setConnectionPath("LAN", forNodeID: mac)
        preferences.setConnectionPath("Tailscale", forNodeID: linux)

        preferences.setConnectionPath(reset, forNodeID: mac)
        #expect(preferences.preferredConnectionPathsByNodeID == [linux: "Tailscale"])
        #expect(preferences.resolvedConnectionPath(forNodeID: mac) == "Relay")

        preferences.setConnectionPath(reset, forNodeID: linux)
        #expect(preferences.preferredConnectionPathsByNodeID == nil)
        #expect(preferences.resolvedConnectionPath(forNodeID: linux) == "Relay")
    }

    @Test func roundTripsPerNodePaths() throws {
        var preferences = Preferences()
        preferences.setConnectionPath("LAN", forNodeID: mac)
        preferences.setConnectionPath("Relay", forNodeID: linux)

        let saved = try JSONEncoder().encode(preferences)
        let restored = try JSONDecoder().decode(Preferences.self, from: saved)
        #expect(restored.preferredConnectionPathsByNodeID == [mac: "LAN", linux: "Relay"])
    }

    @Test func decodesLegacyPreferencesWithoutPerNodePaths() throws {
        let legacy = Data("""
            {"appearance":"glass","terminalFont":"sfMono","terminalSize":12,
             "focusedTaskIDs":[],"selectedStageID":"verify","mode":"Task",
             "preferredConnectionPath":"Tailscale"}
            """.utf8)
        let restored = try JSONDecoder().decode(Preferences.self, from: legacy)
        #expect(restored.preferredConnectionPathsByNodeID == nil)
        #expect(restored.resolvedConnectionPath(forNodeID: mac) == "Tailscale")
    }
}

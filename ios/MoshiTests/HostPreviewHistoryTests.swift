import Foundation
import XCTest
@testable import Moshi

@MainActor final class HostPreviewHistoryTests: XCTestCase {
    func testHistoryPersistsAcrossInstances() throws {
        try withIsolatedDefaults { defaults in
            let store = HostPreviewHistoryStore(defaults: defaults)
            XCTAssertTrue(store.entries.isEmpty)

            store.record("http://localhost:3000")
            store.record("https://example.com/docs")

            let expected = ["https://example.com/docs", "http://localhost:3000"]
            XCTAssertEqual(defaults.stringArray(forKey: "moshi.hostPreview.recentURLs.v1"), expected)
            XCTAssertEqual(HostPreviewHistoryStore(defaults: defaults).entries, expected)
        }
    }

    func testRecordingAnExistingAddressMovesItToTheFront() throws {
        try withIsolatedDefaults { defaults in
            let store = HostPreviewHistoryStore(defaults: defaults)
            store.record("https://example.com/Docs")
            store.record("https://example.com/docs")
            store.record("http://localhost:3000")
            store.record("  https://example.com/Docs\n")

            let expected = ["https://example.com/Docs", "http://localhost:3000", "https://example.com/docs"]
            XCTAssertEqual(store.entries, expected)
            XCTAssertEqual(HostPreviewHistoryStore(defaults: defaults).entries, expected)
        }
    }

    func testRecordingKeepsTheFiveMostRecentAddresses() throws {
        try withIsolatedDefaults { defaults in
            let store = HostPreviewHistoryStore(defaults: defaults)
            let addresses = (3000...3005).map { "http://localhost:\($0)" }
            for address in addresses {
                store.record(address)
            }

            let expected = Array(addresses.suffix(5).reversed())
            XCTAssertEqual(store.entries, expected)
            XCTAssertEqual(HostPreviewHistoryStore(defaults: defaults).entries, expected)
        }
    }

    func testLoadingTrimsAddressesAndCapsHistoryAfterFilteringBlanks() throws {
        try withIsolatedDefaults { defaults in
            let key = "testPreviewHistory"
            let addresses = (3000...3005).map { "http://localhost:\($0)" }
            defaults.set(["", " \n\t", " \(addresses[0]) "] + Array(addresses.dropFirst()), forKey: key)

            let store = HostPreviewHistoryStore(defaults: defaults, key: key)
            XCTAssertEqual(store.entries, Array(addresses.prefix(5)))
        }
    }

    func testRecordingBlankAddressesLeavesHistoryUntouched() throws {
        try withIsolatedDefaults { defaults in
            let store = HostPreviewHistoryStore(defaults: defaults)
            store.record("http://localhost:3000")
            store.record("")
            store.record(" \t\n")

            XCTAssertEqual(store.entries, ["http://localhost:3000"])
            XCTAssertEqual(HostPreviewHistoryStore(defaults: defaults).entries, store.entries)
        }
    }

    func testRemovingAnAddressPersistsTheRemainingOrder() throws {
        try withIsolatedDefaults { defaults in
            let store = HostPreviewHistoryStore(defaults: defaults)
            store.record("http://localhost:3000")
            store.record("http://localhost:3001")
            store.record("http://localhost:3002")
            store.remove(" http://localhost:3001 ")

            let expected = ["http://localhost:3002", "http://localhost:3000"]
            XCTAssertEqual(store.entries, expected)
            XCTAssertEqual(HostPreviewHistoryStore(defaults: defaults).entries, expected)
        }
    }

    func testClearingHistoryRemovesThePersistedEntries() throws {
        try withIsolatedDefaults { defaults in
            let key = "testPreviewHistory"
            let store = HostPreviewHistoryStore(defaults: defaults, key: key)
            store.record("http://localhost:3000")
            store.clear()

            XCTAssertTrue(store.entries.isEmpty)
            XCTAssertNil(defaults.object(forKey: key))
            XCTAssertTrue(HostPreviewHistoryStore(defaults: defaults, key: key).entries.isEmpty)
        }
    }

    private func withIsolatedDefaults(_ test: (UserDefaults) -> Void) throws {
        let suiteName = "HostPreviewHistoryTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        test(defaults)
    }
}

import XCTest
@testable import Moshi
import MoshiCore

@MainActor final class SessionInstantCacheTests: XCTestCase {
    func testRelaunchReadsBothPreviewsAndSeparatesPairingsOnTheSameMac() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory)
        let baseURL = try XCTUnwrap(URL(string: "https://mac.example"))
        let full = PairedMac(baseURL: baseURL, fingerprint: "same-mac", token: "one", name: "Mac", deviceID: "full")
        let restricted = PairedMac(baseURL: baseURL, fingerprint: "same-mac", token: "two", name: "Mac", deviceID: "restricted")
        let first = SessionInstantCache.Key(pairingKey: full.pairingCacheKey, sessionID: "shared")
        let other = SessionInstantCache.Key(pairingKey: restricted.pairingCacheKey, sessionID: "shared")
        var transcript = AgentTranscript()
        try transcript.apply([
            "available": .bool(true), "identity": .string("live-log"), "cursor": .string("cursor"),
            "events": .array((0..<50).map { index in
                ["id": .string("\(index)"), "kind": .string("assistant"), "text": .string("message \(index)")]
            }),
        ])
        cache.storeChat(transcript, for: first)
        cache.storeTerminal("first terminal", for: first)
        XCTAssertNil(cache.peekMemory(other)?.terminalText)
        cache.storeTerminal("other terminal", for: other)
        await cache.waitForWrites()

        let relaunched = SessionInstantCache(directory: directory)
        let start = ContinuousClock.now
        let result = await relaunched.loadAsync(first)
        print("Issue 28 cold cache disk + decode: \(start.duration(to: .now))")
        XCTAssertEqual(result.chat?.identity, "live-log")
        XCTAssertEqual(result.chat?.entries.map(\.id), (10..<50).map(String.init))
        XCTAssertEqual(result.terminalText, "first terminal")
        let otherValue = await relaunched.loadAsync(other)
        XCTAssertEqual(otherValue.terminalText, "other terminal")
        XCTAssertNil(otherValue.chat)
    }

    func testDiskCapacityAndCorruptRecordRecovery() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = SessionInstantCache(directory: directory, capacity: 2)
        let keys = (1...3).map { SessionInstantCache.Key(pairingKey: "pairing", sessionID: "\($0)") }
        for key in keys {
            cache.storeTerminal(String(repeating: "界", count: 9_000) + "末尾", for: key)
            await cache.waitForWrites()
        }
        let relaunched = SessionInstantCache(directory: directory, capacity: 2)
        let evicted = await relaunched.loadAsync(keys[0])
        XCTAssertNil(evicted.terminalText)
        let value = await relaunched.loadAsync(keys[2])
        let latest = try XCTUnwrap(value.terminalText)
        XCTAssertLessThanOrEqual(latest.utf8.count, 24 * 1024)
        XCTAssertTrue(latest.hasSuffix("末尾"))
        XCTAssertFalse(latest.contains("�"))

        try Data("truncated".utf8).write(to: directory.appending(path: keys[1].fileName))
        let recovered = SessionInstantCache(directory: directory)
        let corrupt = await recovered.loadAsync(keys[1])
        XCTAssertNil(corrupt.terminalText)
        recovered.storeTerminal("regenerated", for: keys[1])
        await recovered.waitForWrites()
        let regenerated = await SessionInstantCache(directory: directory).loadAsync(keys[1])
        XCTAssertEqual(regenerated.terminalText, "regenerated")
    }
}

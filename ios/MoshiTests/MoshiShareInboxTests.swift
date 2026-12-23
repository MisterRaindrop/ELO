import Dispatch
import Foundation
import XCTest
@testable import Moshi

final class MoshiShareInboxTests: XCTestCase {
    func testAppAndExtensionResolveToTheSameBuildSpecificGroup() {
        let app = "com.misterraindrop.moshi.ios"
        let group = "group.com.misterraindrop.moshi"
        for channel in ["", ".dev", ".dev2", ".dev3"] {
            let expected = group + channel + ".shared"
            XCTAssertEqual(MoshiShareInboxStore.appGroupIdentifier(for: app + channel), expected)
            XCTAssertEqual(MoshiShareInboxStore.appGroupIdentifier(for: app + channel + ".share"), expected)
        }
    }

    func testPayloadCodableRoundTrip() throws {
        let payload = MoshiSharedPayload(
            id: "share-1", createdAt: Date(timeIntervalSince1970: 1_700_000_000.25), text: "分享内容\n🚀",
            url: URL(string: "https://example.com/?q=moshi"), filePaths: ["/App Group/附件.txt"], sourceApp: "com.example.app"
        )
        XCTAssertEqual(try JSONDecoder().decode(MoshiSharedPayload.self, from: JSONEncoder().encode(payload)), payload)
    }

    func testContainerPersistsAcrossInstancesAndConsumesByID() throws {
        let root = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let writer = MoshiShareInboxStore(containerURL: root)
        let reader = MoshiShareInboxStore(containerURL: root)
        let older = MoshiSharedPayload(id: "older", createdAt: Date(timeIntervalSince1970: 10), text: "first")
        let newer = MoshiSharedPayload(id: "newer", createdAt: Date(timeIntervalSince1970: 20), text: "second")

        XCTAssertTrue(reader.pending().isEmpty)
        try reader.clearAll()
        try writer.enqueue(newer)
        try writer.enqueue(older)
        XCTAssertEqual(reader.pending(), [older, newer])
        try reader.consume(id: older.id)
        try reader.consume(id: older.id)
        XCTAssertEqual(writer.pending(), [newer])
        try reader.clearAll()
        XCTAssertTrue(writer.pending().isEmpty)
    }

    func testSameIDReplacesRecordAndFilenameEscapesID() throws {
        let root = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let store = MoshiShareInboxStore(containerURL: root)
        let date = Date(timeIntervalSince1970: 10)
        let old = MoshiSharedPayload(id: "../目录/share%", createdAt: date, text: "old")
        let replacement = MoshiSharedPayload(id: old.id, createdAt: date, text: "new")
        let distinct = MoshiSharedPayload(id: "../目录/Share%", createdAt: date.addingTimeInterval(1), text: "another share")

        try store.enqueue(old)
        try store.enqueue(replacement)
        try store.enqueue(distinct)
        XCTAssertEqual(store.pending().map(\.text), [replacement.text, distinct.text])
        try store.consume(id: distinct.id)
        XCTAssertEqual(store.pending(), [replacement])
    }

    func testIndependentInstancesPreserveConcurrentShares() {
        let root = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let date = Date(timeIntervalSince1970: 10)
        let payloads = (0..<32).map { MoshiSharedPayload(id: "share-\($0)", createdAt: date) }
        DispatchQueue.concurrentPerform(iterations: payloads.count) { index in
            try? MoshiShareInboxStore(containerURL: root).enqueue(payloads[index])
        }
        let inbox = MoshiShareInboxStore(containerURL: root)
        XCTAssertEqual(inbox.pending(), payloads.sorted { $0.id < $1.id })
    }

    func testAttachmentDirectoryIsSharedAcrossInstancesAndSurvivesConsumption() throws {
        let root = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let writer = MoshiShareInboxStore(containerURL: root)
        let reader = MoshiShareInboxStore(containerURL: root)
        let directory = writer.sharedAttachmentsDirectory()
        XCTAssertEqual(directory, reader.sharedAttachmentsDirectory())
        let file = directory.appending(path: "attachment.txt")
        try Data("attachment".utf8).write(to: file)
        let payload = MoshiSharedPayload(filePaths: [file.path])
        try writer.enqueue(payload)
        XCTAssertEqual(reader.pending(), [payload])
        try reader.consume(id: payload.id)
        XCTAssertEqual(try Data(contentsOf: file), Data("attachment".utf8))
    }

    func testUnreadableRecordDoesNotHideOtherShares() throws {
        let root = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let store = MoshiShareInboxStore(containerURL: root)
        let payload = MoshiSharedPayload(text: "still available")
        try store.enqueue(payload)
        let broken = root.appending(path: "MoshiShareInbox/Pending/id-broken.json")
        try Data("broken".utf8).write(to: broken)

        XCTAssertEqual(store.pending(), [payload])
        XCTAssertTrue(FileManager.default.fileExists(atPath: broken.path))
    }

    func testUserDefaultsFallbackPersistsAndClearsOnlyInboxEntries() throws {
        let root = temporaryDirectory()
        let suite = "MoshiShareInboxTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer {
            defaults.removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: root)
        }
        let writer = MoshiShareInboxStore(containerURL: nil, fallbackDirectory: root, fallbackSuiteName: suite)
        let reader = MoshiShareInboxStore(containerURL: nil, fallbackDirectory: root, fallbackSuiteName: suite)
        let first = MoshiSharedPayload(id: "a", text: "one")
        let second = MoshiSharedPayload(id: "b", text: "two")

        defaults.set("keep", forKey: "unrelated")
        try writer.enqueue(first)
        try writer.enqueue(second)
        try reader.consume(id: first.id)
        XCTAssertEqual(reader.pending(), [second])
        XCTAssertTrue(reader.sharedAttachmentsDirectory().path.hasPrefix(root.path + "/"))
        try reader.clearAll()
        XCTAssertTrue(writer.pending().isEmpty)
        XCTAssertEqual(defaults.string(forKey: "unrelated"), "keep")
    }

    private func temporaryDirectory() -> URL {
        FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    }
}

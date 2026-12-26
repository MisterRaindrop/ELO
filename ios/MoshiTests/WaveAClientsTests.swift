import Synchronization
import UIKit
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class WaveAClientsTests: XCTestCase {
    private let thumbnailCommand = "mobile:session-image-thumb"

    func testThumbnailHitsMemoryAndDiskAndClearRemovesBoth() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let jpeg = try thumbnailJPEG()
        let fixture = try await WaveACommandFixture.connect(
            capabilities: [thumbnailCommand], results: [thumbnailCommand: [thumbnailResult(jpeg.base64EncodedString())]],
            directory: directory
        )
        let disk = directory.appending(path: "thumbs")
        let cache = SessionImageThumbCache(directory: disk)
        let path = "/repo/截图.jpg"
        let emptyVersion = cache.version
        XCTAssertNil(cache.cachedImage(hostID: "host", path: path, store: fixture.store, maxSize: 320))

        let loaded = await cache.loadThumbnail(hostID: "host", path: path, store: fixture.store, maxSize: 320)
        let image = try XCTUnwrap(loaded)
        XCTAssertEqual(image.size, CGSize(width: 12, height: 8))
        XCTAssertGreaterThan(cache.version, emptyVersion)
        XCTAssertTrue(cache.cachedImage(hostID: "host", path: path, store: fixture.store, maxSize: 320) === image)

        let offlineStore = try await WaveACommandFixture.connect(capabilities: [], directory: directory).store
        let memoryHit = await cache.loadThumbnail(hostID: "host", path: path, store: offlineStore, maxSize: 320)
        XCTAssertTrue(memoryHit === image)
        let files = try FileManager.default.contentsOfDirectory(at: disk, includingPropertiesForKeys: nil)
        XCTAssertEqual(files.count, 1)
        XCTAssertEqual(try Data(contentsOf: XCTUnwrap(files.first)), jpeg)

        let restarted = SessionImageThumbCache(directory: disk)
        XCTAssertNil(restarted.cachedImage(hostID: "host", path: path, store: offlineStore, maxSize: 320))
        let diskHit = await restarted.loadThumbnail(hostID: "host", path: path, store: offlineStore, maxSize: 320)
        XCTAssertEqual(diskHit?.size, image.size)
        XCTAssertTrue(restarted.cachedImage(hostID: "host", path: path, store: offlineStore, maxSize: 320) === diskHit)
        let differentPairing = try await WaveACommandFixture.connect(
            capabilities: [], directory: directory, deviceID: "another-pairing"
        ).store
        let crossPairingHit = await restarted.loadThumbnail(hostID: "host", path: path, store: differentPairing, maxSize: 320)
        XCTAssertNil(crossPairingHit)

        let loadedVersion = restarted.version
        restarted.clear()
        XCTAssertGreaterThan(restarted.version, loadedVersion)
        XCTAssertNil(restarted.cachedImage(hostID: "host", path: path, store: offlineStore, maxSize: 320))
        XCTAssertFalse(FileManager.default.fileExists(atPath: disk.path))
        let afterClear = await restarted.loadThumbnail(hostID: "host", path: path, store: offlineStore, maxSize: 320)
        XCTAssertNil(afterClear)
        XCTAssertEqual(fixture.server.commands, [
            .init(name: thumbnailCommand, input: ["hostId": "host", "path": .string(path), "maxSize": 320]),
        ])
    }

    func testInvalidThumbnailDataStaysUncachedAndCanBeRetried() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let png = try XCTUnwrap(thumbnailImage().pngData())
        let fixture = try await WaveACommandFixture.connect(
            capabilities: [thumbnailCommand],
            results: [thumbnailCommand: [
                thumbnailResult("invalid base64!"),
                thumbnailResult(Data("invalid JPEG".utf8).base64EncodedString()),
                thumbnailResult(png.base64EncodedString(), mimeType: "image/png"),
            ]], directory: directory
        )
        let disk = directory.appending(path: "thumbs")
        let cache = SessionImageThumbCache(directory: disk)

        for _ in 0..<2 {
            let invalid = await cache.loadThumbnail(hostID: "h", path: "/image.jpg", store: fixture.store)
            XCTAssertNil(invalid)
            XCTAssertNil(cache.cachedImage(hostID: "h", path: "/image.jpg", store: fixture.store))
            XCTAssertEqual(cache.version, 0)
            XCTAssertFalse(FileManager.default.fileExists(atPath: disk.path))
        }

        let recovered = await cache.loadThumbnail(hostID: "h", path: "/image.jpg", store: fixture.store)
        XCTAssertNotNil(recovered)
        let cachedFile = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: disk, includingPropertiesForKeys: nil).first)
        XCTAssertTrue(try Data(contentsOf: cachedFile).starts(with: [0xFF, 0xD8]))
        XCTAssertEqual(fixture.server.commands, Array(repeating: .init(
            name: thumbnailCommand, input: ["hostId": "h", "path": "/image.jpg", "maxSize": 640]
        ), count: 3))
    }

    func testConcurrentLoadsShareTheSameThumbnailRequest() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let response = thumbnailResult(try thumbnailJPEG().base64EncodedString())
        let fixture = try await WaveACommandFixture.connect(
            capabilities: [thumbnailCommand], results: [thumbnailCommand: [response]], directory: directory
        )
        let cache = SessionImageThumbCache(directory: directory.appending(path: "thumbs"))
        let store = fixture.store

        async let first = cache.loadThumbnail(hostID: "host", path: "/image.jpg", store: store)
        async let second = cache.loadThumbnail(hostID: "host", path: "/image.jpg", store: store)
        let (left, right) = await (first, second)
        XCTAssertNotNil(left)
        XCTAssertTrue(left === right)
        XCTAssertEqual(fixture.server.commands.count, 1)
    }

    func testMemoryAndDiskEvictLeastRecentlyUsedEntries() async throws {
        let directory = temporaryDirectory()
        let files = FileManager.default
        defer { try? files.removeItem(at: directory) }
        let jpeg = try thumbnailJPEG()
        let response = thumbnailResult(jpeg.base64EncodedString())
        let fixture = try await WaveACommandFixture.connect(
            capabilities: [thumbnailCommand], results: [thumbnailCommand: [response, response, response]], directory: directory
        )
        let disk = directory.appending(path: "thumbs")
        let cache = SessionImageThumbCache(directory: disk, memoryCapacity: 2, diskByteLimit: jpeg.count * 2)
        let path = "/same.jpg"

        _ = await cache.loadThumbnail(hostID: "first", path: path, store: fixture.store)
        let firstFile = try XCTUnwrap(files.contentsOfDirectory(atPath: disk.path).first)
        _ = await cache.loadThumbnail(hostID: "second", path: path, store: fixture.store)
        let secondFile = try XCTUnwrap(files.contentsOfDirectory(atPath: disk.path).first { $0 != firstFile })
        XCTAssertNotNil(cache.cachedImage(hostID: "first", path: path, store: fixture.store))

        // Put the first entry behind the second on disk, then promote it with a disk hit.
        let firstURL = disk.appending(path: firstFile)
        let secondURL = disk.appending(path: secondFile)
        try files.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1)], ofItemAtPath: firstURL.path)
        try files.setAttributes([.modificationDate: Date(timeIntervalSince1970: 2)], ofItemAtPath: secondURL.path)
        let restarted = SessionImageThumbCache(directory: disk)
        let offline = try await WaveACommandFixture.connect(capabilities: [], directory: directory).store
        let diskHit = await restarted.loadThumbnail(hostID: "first", path: path, store: offline)
        XCTAssertNotNil(diskHit)

        _ = await cache.loadThumbnail(hostID: "third", path: path, store: fixture.store)
        XCTAssertNotNil(cache.cachedImage(hostID: "first", path: path, store: fixture.store))
        XCTAssertNotNil(cache.cachedImage(hostID: "third", path: path, store: fixture.store))
        XCTAssertNil(cache.cachedImage(hostID: "second", path: path, store: fixture.store))
        XCTAssertTrue(files.fileExists(atPath: firstURL.path))
        XCTAssertFalse(files.fileExists(atPath: secondURL.path))
        XCTAssertEqual(try files.contentsOfDirectory(atPath: disk.path).count, 2)
        XCTAssertEqual(fixture.server.commands.count, 3)
    }

    func testCapabilitiesRequireTheExactCommandsAndSkipUnsupportedThumbnailRequests() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let fixture = try await WaveACommandFixture.connect(
            capabilities: ["mobile:checkpoint-create", "remote-file:read", "mobile:session-image"], directory: directory
        )
        let cache = SessionImageThumbCache(directory: directory.appending(path: "thumbs"))
        XCTAssertFalse(SessionCheckpointClient.isSupported(fixture.store))
        XCTAssertFalse(RemoteFileEditorClient.canEdit(fixture.store))
        let result = await cache.loadThumbnail(hostID: "h", path: "/image.jpg", store: fixture.store)
        XCTAssertNil(result)
        XCTAssertTrue(fixture.server.commands.isEmpty)

        await fixture.store.refreshRemote(using: {
            MacSnapshotResponse(workspace: fixture.store.snapshot, name: "Fixture", version: "test", protocol: 1,
                                capabilities: ["mobile:checkpoint-list", "remote-file:write"])
        })
        XCTAssertTrue(SessionCheckpointClient.isSupported(fixture.store))
        XCTAssertTrue(RemoteFileEditorClient.canEdit(fixture.store))
    }

    func testCheckpointCommandsSendExactInputsAndDecodeResults() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let checkpoint: JSONValue = [
            "id": "cp-1", "sessionId": "session", "hostId": "host", "directory": "/repo 路径", "treeHash": "tree",
            "branch": "main", "label": "保存进度", "createdAt": 42, "summary": "Changed one file",
        ]
        let fixture = try await WaveACommandFixture.connect(
            capabilities: ["mobile:checkpoint-list"], results: [
                "mobile:checkpoint-list": [["checkpoints": [checkpoint]]],
                "mobile:checkpoint-create": [["checkpoint": checkpoint]],
                "mobile:checkpoint-diff": [["checkpoint": checkpoint, "filesChanged": 1, "insertions": 2,
                                           "deletions": 0, "diff": "+line", "truncated": false]],
                "mobile:checkpoint-restore": [["restored": checkpoint, "safetyBackup": nil]],
            ], directory: directory
        )
        let store = fixture.store
        let listed = try await SessionCheckpointClient.list(
            store: store, sessionID: "session", hostID: "host", directory: "/repo 路径"
        )
        let created = try await SessionCheckpointClient.create(
            store: store, sessionID: "session", hostID: "host", directory: "/repo 路径", label: "保存进度"
        )
        let diff = try await SessionCheckpointClient.diff(store: store, checkpointID: "cp-1")
        let restored = try await SessionCheckpointClient.restore(store: store, checkpointID: "cp-1")

        XCTAssertEqual(created.id, "cp-1")
        XCTAssertEqual(created.label, "保存进度")
        XCTAssertEqual(listed, [created])
        XCTAssertEqual(diff.checkpoint, created)
        XCTAssertEqual(diff.diff, "+line")
        XCTAssertEqual(diff.insertions, 2)
        XCTAssertEqual(restored.restored, created)
        XCTAssertNil(restored.safetyBackup)
        XCTAssertEqual(fixture.server.commands, [
            .init(name: "mobile:checkpoint-list", input: ["sessionId": "session", "hostId": "host", "directory": "/repo 路径"]),
            .init(name: "mobile:checkpoint-create", input: ["sessionId": "session", "hostId": "host", "directory": "/repo 路径",
                                                            "label": "保存进度"]),
            .init(name: "mobile:checkpoint-diff", input: ["checkpointId": "cp-1"]),
            .init(name: "mobile:checkpoint-restore", input: ["checkpointId": "cp-1"]),
        ])
    }

    func testRemoteFileSaveOmitsNilAndEmptyDigestsAndPreservesContent() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = "/repo/说明.md"
        let content = "第一行\nsecond line\n"
        let command = "remote-file:write"
        let response: JSONValue = ["ok": true, "path": .string(path), "sha256": "updated", "bytes": .number(Double(content.utf8.count))]
        let fixture = try await WaveACommandFixture.connect(
            capabilities: [command], results: [command: Array(repeating: response, count: 3)], directory: directory
        )

        for digest in ["original", "", nil] {
            let saved = try await RemoteFileEditorClient.save(
                store: fixture.store, hostID: "host", path: path, content: content, expectedSha256: digest
            )
            XCTAssertTrue(saved.ok)
            XCTAssertEqual(saved.path, path)
            XCTAssertEqual(saved.sha256, "updated")
            XCTAssertEqual(saved.bytes, content.utf8.count)
        }
        let unguarded: JSONValue = ["hostId": "host", "path": .string(path), "content": .string(content)]
        XCTAssertEqual(fixture.server.commands, [
            .init(name: command, input: ["hostId": "host", "path": .string(path), "content": .string(content),
                                        "expectedSha256": "original"]),
            .init(name: command, input: unguarded),
            .init(name: command, input: unguarded),
        ])
    }

    func testRemoteFileSaveDetectsHTTPConflictWithoutAnErrorCodeOrKnownMessage() async throws {
        let directory = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let command = "remote-file:write"
        let fixture = try await WaveACommandFixture.connect(
            capabilities: [command], results: [command: [["error": "Version mismatch"]]],
            directory: directory, statusCodes: [command: 409]
        )
        do {
            _ = try await RemoteFileEditorClient.save(
                store: fixture.store, hostID: "host", path: "/file.txt", content: "draft", expectedSha256: "original"
            )
            XCTFail("A stale write must report a conflict")
        } catch {
            XCTAssertEqual((error as? MacError)?.statusCode, 409)
            XCTAssertTrue(RemoteFileEditorClient.isConflict(error))
        }
    }

    private func temporaryDirectory() -> URL {
        FileManager.default.temporaryDirectory.appending(path: "WaveAClientsTests-\(UUID().uuidString)")
    }

    private func thumbnailJPEG() throws -> Data {
        try XCTUnwrap(thumbnailImage().jpegData(compressionQuality: 0.9))
    }

    private func thumbnailImage() -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let bounds = CGRect(x: 0, y: 0, width: 12, height: 8)
        return UIGraphicsImageRenderer(bounds: bounds, format: format).image { context in
            UIColor.red.setFill()
            context.fill(bounds)
        }
    }

    private func thumbnailResult(_ base64: String, mimeType: String = "image/jpeg") -> JSONValue {
        ["mimeType": .string(mimeType), "width": 12, "height": 8, "data": .string(base64), "sha256": "thumbnail"]
    }
}

private final class WaveACommandFixture: Sendable {
    struct Command: Equatable, Sendable {
        let name: String
        let input: JSONValue
    }

    private let requests = Mutex<[Command]>([])
    private let replies: [String: [Data]]

    var commands: [Command] { requests.withLock { $0 } }

    private init(results: [String: [JSONValue]], workspace: WorkspaceSnapshot, statusCodes: [String: Int]) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let workspaceJSON = String(decoding: try encoder.encode(workspace), as: UTF8.self)
        replies = try Dictionary(uniqueKeysWithValues: results.map { name, values in
            let status = statusCodes[name] ?? 200
            return (name, try values.map { result in
                let resultJSON = String(decoding: try encoder.encode(result), as: UTF8.self)
                let body = Data((status == 200 ? #"{"result":\#(resultJSON),"workspace":\#(workspaceJSON)}"# : resultJSON).utf8)
                return Data("HTTP/1.1 \(status) Response\r\nContent-Length: \(body.count)\r\n\r\n".utf8) + body
            })
        })
    }

    @MainActor static func connect(capabilities: [String], results: [String: [JSONValue]] = [:], directory: URL,
                                   statusCodes: [String: Int] = [:], deviceID: String = "phone") async throws
        -> (store: WorkspaceStore, server: WaveACommandFixture) {
        let store = WorkspaceStore()
        let workspace = WorkspaceSnapshot(hosts: [], stages: [], tasks: [], sessions: [], bots: [], messages: [])
        let fixture = try WaveACommandFixture(results: results, workspace: workspace, statusCodes: statusCodes)
        let url = try XCTUnwrap(URL(string: "https://127.0.0.1:1"))
        let pin = String(repeating: "a", count: 64)
        let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "fixture", name: "Fixture", deviceID: deviceID)
        let transport = PinnedHTTPTransport(origin: url, fingerprint: pin, pool: PinnedConnectionPool()) { _, _, _ in
            FixtureConnection(reply: fixture.reply)
        }
        let persistence = FileWorkspacePersistence(url: directory.appending(path: "workspace.json"))
        try await store.connect(to: MacClient(credentials: credentials, requestTimeout: 1, transport: transport), persistence: persistence)
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: workspace, name: "Fixture", version: "test", protocol: 1, capabilities: capabilities)
        })
        return (store, fixture)
    }

    private func reply(_ request: Data) -> Data {
        let unexpected = Data("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n".utf8)
        guard request.starts(with: "POST /v1/command ".utf8),
              let headerEnd = request.range(of: Data("\r\n\r\n".utf8)),
              let body = try? JSONDecoder().decode(JSONValue.self, from: request[headerEnd.upperBound...]),
              let name = body["command"].string else { return unexpected }
        return requests.withLock { requests in
            let index = requests.filter { $0.name == name }.count
            requests.append(Command(name: name, input: body["input"]))
            guard let responses = replies[name], responses.indices.contains(index) else { return unexpected }
            return responses[index]
        }
    }
}

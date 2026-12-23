import Foundation
import Testing
@testable import MoshiCore

struct FolderTransferTests {
    private func temporary() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appending(path: "Moshi-folders-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true); return url
    }
    private func seed(_ root: URL) throws {
        try FileManager.default.createDirectory(at: root.appending(path: "中文/empty"), withIntermediateDirectories: true)
        try Data((0..<4096).map { UInt8($0 % 256) }).write(to: root.appending(path: "中文/binary.bin"))
        try Data("hidden".utf8).write(to: root.appending(path: ".hidden"))
    }
    private func verify(_ root: URL) throws {
        #expect(try Data(contentsOf: root.appending(path: "中文/binary.bin")) == Data((0..<4096).map { UInt8($0 % 256) }))
        #expect(try String(contentsOf: root.appending(path: ".hidden"), encoding: .utf8) == "hidden")
        #expect(try root.appending(path: "中文/empty").resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true)
    }
    @Test func roundTripPreservesTreeAndRefusesExistingDestination() throws {
        let root = try temporary(); defer { try? FileManager.default.removeItem(at: root) }
        let source = root.appending(path: "source"); try seed(source)
        let archive = root.appending(path: "bundle"); try FolderBundle.pack(source, to: archive)
        let target = root.appending(path: "target"); try FolderBundle.unpack(archive, to: target); try verify(target)
        #expect(throws: (any Error).self) { try FolderBundle.unpack(archive, to: target) }
        let empty = root.appending(path: "empty"); try FileManager.default.createDirectory(at: empty, withIntermediateDirectories: false)
        let emptyBundle = root.appending(path: "empty.bundle"); try FolderBundle.pack(empty, to: emptyBundle)
        try FolderBundle.unpack(emptyBundle, to: root.appending(path: "emptyCopy"))
        #expect(try FileManager.default.contentsOfDirectory(atPath: root.appending(path: "emptyCopy").path).isEmpty)
    }
    @Test func maliciousAndTruncatedBundlesAndLocalLinksAreRejected() throws {
        let root = try temporary(); defer { try? FileManager.default.removeItem(at: root) }
        typealias E = FolderBundle.Entry
        func file(_ path: String, size: Int = 0) -> E { E(path: path, kind: "file", size: size) }
        let bad: [[E]] = [
            [file("../outside")], [file("/absolute")], [file("a\\b")], [file("a//b")], [file("a\0b")],
            [file("same"), file("SAME")], [file("é"), file("e\u{301}")], [file("missing/child")],
            [E(path: "link", kind: "link", size: 0)], [file("a", size: -1)],
            [file("a", size: FolderBundle.maximumBytes), file("b", size: 1)],
            (0...1000).map { file("file-\($0)") }, [file(String(repeating: "x/", count: 32) + "deep")],
        ]
        for entries in bad { #expect(throws: (any Error).self) { try FolderBundle.validate(.init(version: 1, entries: entries)) } }
        let source = root.appending(path: "source"); try seed(source)
        let archive = root.appending(path: "bundle"); try FolderBundle.pack(source, to: archive)
        let bytes = try Data(contentsOf: archive)
        for changed in [Data(bytes.prefix(5)), Data(bytes.dropLast()), bytes + Data([1])] {
            let broken = root.appending(path: "broken"); try changed.write(to: broken)
            #expect(throws: (any Error).self) { try FolderBundle.unpack(broken, to: root.appending(path: "target")) }
            #expect(!FileManager.default.fileExists(atPath: root.appending(path: "target").path))
        }
        try FileManager.default.createSymbolicLink(at: source.appending(path: "link"), withDestinationURL: root)
        #expect(throws: (any Error).self) { try FolderBundle.pack(source, to: root.appending(path: "bad.bundle")) }
    }
    @Test(.enabled(if: ProcessInfo.processInfo.environment["MOSHI_FOLDER_TEST_INVITATION"] != nil))
    func liveFolderTLSRoundTrip() async throws {
        let env = ProcessInfo.processInfo.environment
        let client = try await MacClient.pair(PairingInvitation(try #require(env["MOSHI_FOLDER_TEST_INVITATION"])), deviceName: "Folder Swift test")
        let host = try #require(env["MOSHI_FOLDER_HOST"]); let remote = try #require(env["MOSHI_FOLDER_REMOTE"])
        #expect(try await client.snapshot().capabilities.contains("mobile:folder-transfer"))
        let root = try temporary(); defer { try? FileManager.default.removeItem(at: root) }
        let source = root.appending(path: "swift-folder"); try seed(source)
        try await client.uploadFolder(source, hostID: host, destination: remote)
        await #expect(throws: (any Error).self) { try await client.uploadFolder(source, hostID: host, destination: remote) }
        let downloaded = try await client.downloadFolder(hostID: host, path: remote + "/swift-folder")
        defer { try? FileManager.default.removeItem(at: downloaded.deletingLastPathComponent()) }
        try verify(downloaded)
        #expect(downloaded.lastPathComponent == "swift-folder")
        await #expect(throws: (any Error).self) { try await client.downloadFile(hostID: host, path: remote + "/swift-folder") }
    }
}

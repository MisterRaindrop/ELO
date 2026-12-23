import XCTest
import MoshiCore

@MainActor final class DownloadRecoveryTests: XCTestCase {
    private func client() async throws -> MacClient {
        guard let fixture = Bundle(for: Self.self).url(forResource: "DownloadFixture", withExtension: "json") else {
            throw XCTSkip("Requires isolated HTTPS download fixture")
        }
        let value = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: String])
        return try await MacClient.pair(PairingInvitation(try XCTUnwrap(value["invitation"])), deviceName: "Isolated download test")
    }
    private func outputs() throws -> Set<URL> {
        Set(try FileManager.default.contentsOfDirectory(at: FileManager.default.temporaryDirectory, includingPropertiesForKeys: nil).filter { $0.lastPathComponent.hasPrefix("Moshi-") })
    }
    private func remove(_ file: URL) { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    private func rejected(_ operation: () async throws -> URL, file: StaticString = #filePath, line: UInt = #line) async throws {
        let before = try outputs()
        defer { for extra in (try? outputs().subtracting(before)) ?? [] { try? FileManager.default.removeItem(at: extra) } }
        do {
            _ = try await operation()
            XCTFail("An incomplete or invalid download was returned as successful", file: file, line: line)
        } catch { XCTAssertFalse(error is CancellationError, file: file, line: line) }
        XCTAssertEqual(try outputs(), before, "Failed downloads must not leave output directories", file: file, line: line)
    }
    func testSuccessfulFilesAndFolders() async throws {
        let client = try await client()
        let file = try await client.downloadFile(hostID: "temporary", path: "/ok.bin"); defer { remove(file) }
        XCTAssertEqual(try Data(contentsOf: file), Data([0, 1, 2, 255]))
        let empty = try await client.downloadFile(hostID: "temporary", path: "/empty.bin"); defer { remove(empty) }
        XCTAssertEqual(try Data(contentsOf: empty).count, 0)
        let folder = try await client.downloadFolder(hostID: "temporary", path: "/ok-folder"); defer { remove(folder) }
        XCTAssertEqual(try Data(contentsOf: folder.appending(path: "payload.bin")), Data([0, 1, 2, 255]))
    }
    func testTruncatedTransfersPreservePreviousDownload() async throws {
        let client = try await client()
        let previous = try await client.downloadFile(hostID: "temporary", path: "/ok.bin"); defer { remove(previous) }
        try await rejected { try await client.downloadFile(hostID: "temporary", path: "/broken.bin") }
        try await rejected { try await client.downloadFolder(hostID: "temporary", path: "/broken-folder") }
        try await rejected { try await client.downloadFolder(hostID: "temporary", path: "/invalid-folder") }
        try await rejected { try await client.downloadFile(hostID: "temporary", path: "/error.bin") }
        XCTAssertEqual(try Data(contentsOf: previous), Data([0, 1, 2, 255]))
    }
    func testRejectsPartialAndEmptyHTTPStatuses() async throws {
        let client = try await client()
        try await rejected { try await client.downloadFile(hostID: "temporary", path: "/partial.bin") }
        try await rejected { try await client.downloadFolder(hostID: "temporary", path: "/partial-folder") }
        try await rejected { try await client.downloadFile(hostID: "temporary", path: "/empty-response.bin") }
    }
    func testInvalidNamesDoNotLeakOutputDirectories() async throws {
        let client = try await client()
        try await rejected { try await client.downloadFile(hostID: "temporary", path: "/") }
        try await rejected { try await client.downloadFolder(hostID: "temporary", path: "/") }
    }
    func testCancellationLeavesPreviousDownloadUsable() async throws {
        let client = try await client()
        let previous = try await client.downloadFile(hostID: "temporary", path: "/ok.bin"); defer { remove(previous) }
        let before = try outputs()
        let download = Task { try await client.downloadFile(hostID: "temporary", path: "/slow.bin") }
        try await Task.sleep(for: .milliseconds(500)); download.cancel()
        do { let unexpected = try await download.value; remove(unexpected); XCTFail("Cancelled download succeeded") }
        catch { XCTAssertTrue(error is CancellationError || (error as? URLError)?.code == .cancelled) }
        XCTAssertEqual(try outputs(), before)
        XCTAssertEqual(try Data(contentsOf: previous), Data([0, 1, 2, 255]))
    }
}

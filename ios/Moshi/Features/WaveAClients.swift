import CryptoKit
import Foundation
import MoshiCore
import Observation
import Synchronization
import UIKit

@Observable @MainActor final class SessionImageThumbCache {
    static let shared = SessionImageThumbCache()

    private(set) var version: UInt64 = 0
    @ObservationIgnored private var memory: [String: UIImage] = [:]
    @ObservationIgnored private var recency: [String] = []
    private struct InFlight {
        let task: Task<UIImage?, Never>
        var manuallyRequested: Bool
    }

    @ObservationIgnored private var inFlight: [String: InFlight] = [:]
    @ObservationIgnored private var generation: UInt64 = 0
    private let memoryCapacity: Int
    private let disk: SessionImageThumbDiskCache

    init(
        directory: URL = URL.cachesDirectory.appending(path: "MoshiImageThumbs", directoryHint: .isDirectory),
        memoryCapacity: Int = 128,
        diskByteLimit: Int = 40 * 1024 * 1024
    ) {
        precondition(memoryCapacity > 0 && diskByteLimit > 0)
        self.memoryCapacity = memoryCapacity
        self.disk = SessionImageThumbDiskCache(directory: directory, byteLimit: diskByteLimit)
    }

    func cachedImage(hostID: String, path: String, store: WorkspaceStore, maxSize: Int = 640) -> UIImage? {
        // Reading through this accessor lets views observe cache fills and evictions.
        _ = version
        guard let key = Self.key(hostID: hostID, path: path, store: store, maxSize: maxSize) else { return nil }
        return memoryImage(for: key)
    }

    func loadThumbnail(hostID: String, path: String, store: WorkspaceStore, maxSize: Int = 640, manuallyRequested: Bool = false) async -> UIImage? {
        guard let key = Self.key(hostID: hostID, path: path, store: store, maxSize: maxSize) else { return nil }
        if let image = memoryImage(for: key) { return image }
        if let flight = inFlight[key] {
            if manuallyRequested { inFlight[key]?.manuallyRequested = true }
            return await flight.task.value
        }

        let generation = self.generation
        let connectionGeneration = store.connectionGeneration
        let disk = self.disk
        let task = Task<UIImage?, Never> {
            defer {
                if self.generation == generation { inFlight[key] = nil }
            }

            let diskImage = await Task.detached(priority: .userInitiated) {
                disk.read(key, generation: generation)
            }.value
            guard self.generation == generation, store.connectionGeneration == connectionGeneration else { return nil }
            if let diskImage {
                remember(diskImage, for: key)
                return diskImage
            }

            let allowed = inFlight[key]?.manuallyRequested == true || !MobileDataSaver.shared.shouldSuppressAutoImages
            guard allowed, !Task.isCancelled, store.capabilities.contains("mobile:session-image-thumb"),
                  let response = try? await store.command(
                    "mobile:session-image-thumb",
                    input: ["hostId": .string(hostID), "path": .string(path), "maxSize": .number(Double(maxSize))],
                    as: SessionImageThumbnailResponse.self
                  ), self.generation == generation else { return nil }

            let downloaded = await Task.detached(priority: .userInitiated) { () -> UIImage? in
                guard let data = Data(base64Encoded: response.data),
                      let image = UIImage(data: data)?.preparingForDisplay() else { return nil }
                let jpeg = response.mimeType == "image/jpeg" ? data : image.jpegData(compressionQuality: 0.9)
                if let jpeg { disk.write(jpeg, for: key, generation: generation) }
                return image
            }.value
            guard self.generation == generation, store.connectionGeneration == connectionGeneration, let downloaded else { return nil }
            remember(downloaded, for: key)
            return downloaded
        }
        inFlight[key] = InFlight(task: task, manuallyRequested: manuallyRequested)
        return await task.value
    }

    func clear() {
        generation &+= 1
        for flight in inFlight.values { flight.task.cancel() }
        inFlight.removeAll()
        memory.removeAll()
        recency.removeAll()
        disk.clear(generation: generation)
        version &+= 1
    }

    private static func key(hostID: String, path: String, store: WorkspaceStore, maxSize: Int) -> String? {
        guard let credentials = store.macClient?.credentials else { return nil }
        let fields = [credentials.fingerprint, credentials.deviceID, hostID, path, String(maxSize)]
        return fields.map { "\($0.utf8.count):\($0)" }.joined()
    }

    private func memoryImage(for key: String) -> UIImage? {
        guard let image = memory[key] else { return nil }
        markRecentlyUsed(key)
        return image
    }

    private func remember(_ image: UIImage, for key: String) {
        memory[key] = image
        markRecentlyUsed(key)
        if recency.count > memoryCapacity { memory.removeValue(forKey: recency.removeFirst()) }
        version &+= 1
    }

    private func markRecentlyUsed(_ key: String) {
        if let index = recency.firstIndex(of: key) { recency.remove(at: index) }
        recency.append(key)
    }
}

private final class SessionImageThumbDiskCache: Sendable {
    private let directory: URL
    private let byteLimit: Int
    // Serialize disk access and reject writes from requests that predate a clear.
    private let generation = Mutex<UInt64>(0)

    init(directory: URL, byteLimit: Int) {
        self.directory = directory
        self.byteLimit = byteLimit
    }

    func read(_ key: String, generation expected: UInt64) -> UIImage? {
        let url = fileURL(for: key)
        let data = generation.withLock { current -> Data? in
            guard current == expected,
                  let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  size <= byteLimit,
                  let data = try? Data(contentsOf: url) else { return nil }
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
            return data
        }
        guard let data else { return nil }
        return UIImage(data: data)?.preparingForDisplay()
    }

    func write(_ data: Data, for key: String, generation expected: UInt64) {
        guard data.count <= byteLimit else { return }
        let url = fileURL(for: key)
        generation.withLock { current in
            guard current == expected else { return }
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                        attributes: [.posixPermissions: 0o700])
                try data.write(to: url, options: [.atomic, .completeFileProtection])
                try trim()
            } catch {
                // The decoded thumbnail is still usable when disk storage is unavailable.
            }
        }
    }

    func clear(generation next: UInt64) {
        generation.withLock { current in
            current = next
            try? FileManager.default.removeItem(at: directory)
        }
    }

    private func fileURL(for key: String) -> URL {
        let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appending(path: "\(digest).jpg")
    }

    private func trim() throws {
        let files = FileManager.default
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
        let cached = try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys))
            .compactMap { url -> (url: URL, size: Int, accessedAt: Date)? in
                guard url.pathExtension == "jpg", let values = try? url.resourceValues(forKeys: keys),
                      values.isRegularFile == true, let size = values.fileSize else { return nil }
                return (url, size, values.contentModificationDate ?? .distantPast)
            }
        var total = cached.reduce(0) { $0 + $1.size }
        guard total > byteLimit else { return }
        for entry in cached.sorted(by: { $0.accessedAt < $1.accessedAt }) {
            if (try? files.removeItem(at: entry.url)) != nil { total -= entry.size }
            if total <= byteLimit { break }
        }
    }
}

@MainActor enum SessionCheckpointClient {
    static func isSupported(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:checkpoint-list")
    }

    static func list(store: WorkspaceStore, sessionID: String, hostID: String, directory: String) async throws
        -> [WaveAModels.SessionCheckpoint] {
        let response = try await store.command(
            "mobile:checkpoint-list",
            input: ["sessionId": .string(sessionID), "hostId": .string(hostID), "directory": .string(directory)],
            as: SessionCheckpointListResponse.self
        )
        return response.checkpoints
    }

    static func create(store: WorkspaceStore, sessionID: String, hostID: String, directory: String, label: String) async throws
        -> WaveAModels.SessionCheckpoint {
        let response = try await store.command(
            "mobile:checkpoint-create",
            input: ["sessionId": .string(sessionID), "hostId": .string(hostID), "directory": .string(directory), "label": .string(label)],
            as: SessionCheckpointCreateResponse.self
        )
        return response.checkpoint
    }

    static func diff(store: WorkspaceStore, checkpointID: String) async throws -> SessionCheckpointDiffResponse {
        try await store.command(
            "mobile:checkpoint-diff", input: ["checkpointId": .string(checkpointID)], as: SessionCheckpointDiffResponse.self
        )
    }

    static func restore(store: WorkspaceStore, checkpointID: String) async throws -> SessionCheckpointRestoreResponse {
        try await store.command(
            "mobile:checkpoint-restore", input: ["checkpointId": .string(checkpointID)], as: SessionCheckpointRestoreResponse.self
        )
    }
}

@MainActor enum RemoteFileEditorClient {
    static func canEdit(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("remote-file:write")
    }

    static func isConflict(_ error: Error) -> Bool {
        guard let error = error as? MacError else { return false }
        if error.statusCode == 409 || error.code == "file_conflict" { return true }
        if case .server(let message) = error {
            return message.contains("外部修改") || message.contains("file_conflict")
        }
        return false
    }

    static func save(store: WorkspaceStore, hostID: String, path: String, content: String, expectedSha256: String?) async throws
        -> RemoteFileWriteResponse {
        var input: [String: JSONValue] = ["hostId": .string(hostID), "path": .string(path), "content": .string(content)]
        if let expectedSha256, !expectedSha256.isEmpty { input["expectedSha256"] = .string(expectedSha256) }
        return try await store.command("remote-file:write", input: .object(input), as: RemoteFileWriteResponse.self)
    }
}

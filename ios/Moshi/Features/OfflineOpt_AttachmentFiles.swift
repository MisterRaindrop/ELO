import Foundation
import ImageIO
import OSLog
import UniformTypeIdentifiers

/// Called only on the queue's serial disk worker. Never trust a persisted
/// container path, even when recovering from a previous installation.
struct AttachmentFiles: Sendable {
    static let fileLimit = 64 * 1024 * 1024 // Same as uploadToSessionHost.
    private static let log = Logger(subsystem: "com.misterraindrop.moshi", category: "AttachmentFiles")
    let directory: URL
    let legacy: URL?
    private var manifest: URL { directory.appending(path: "queue.json") }
    private var backup: URL { directory.appending(path: "queue.backup") }

    func url(_ id: UUID) -> URL { directory.appending(path: id.uuidString) }

    private static func cleanName(_ raw: String) -> String {
        let name = raw.replacingOccurrences(of: "\\", with: "/").split(separator: "/").last.map(String.init)
        guard let name, name != ".", name != "..", !name.contains("\0"), name.utf8.count <= 200 else { return "image" }
        return name
    }

    private static func mimeType(for data: Data, fileName: String) -> String {
        if let source = CGImageSourceCreateWithData(data as CFData, nil),
           let identifier = CGImageSourceGetType(source) as String?,
           let mimeType = UTType(identifier)?.preferredMIMEType {
            return mimeType
        }
        let ext = (fileName as NSString).pathExtension
        if let type = UTType(filenameExtension: ext), type.conforms(to: .image), let mimeType = type.preferredMIMEType {
            return mimeType
        }
        return "application/octet-stream"
    }

    func restore() throws -> [QueuedAttachmentItem] {
        let files = FileManager.default
        let destinationExisted = files.fileExists(atPath: directory.path)
        if !destinationExisted {
            try files.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        let destination = try loadManifests(in: directory, keepCorruptCopy: true)
        let old = try legacy.map { try loadManifests(in: $0, keepCorruptCopy: false) }
        let legacyPresent = legacy.map { files.fileExists(atPath: $0.path) } ?? false
        var saved = destination.items
        var savedIDs = Set(saved.map(\.id))
        var migrated = false
        if let legacy, let old, files.fileExists(atPath: legacy.path) {
            // The Application Support copy wins for a duplicate id. Move every
            // other attachment into it without replacing a file already there.
            for item in old.items where savedIDs.insert(item.id).inserted {
                saved.append(item)
            }
            let names = (try? files.contentsOfDirectory(atPath: legacy.path)) ?? []
            for name in names where UUID(uuidString: name) != nil {
                let source = legacy.appending(path: name), target = directory.appending(path: name)
                if !files.fileExists(atPath: target.path) {
                    try files.moveItem(at: source, to: target)
                    migrated = true
                }
            }
        }
        let recovered = destination.recovered || (old?.recovered ?? false)

        var seen = Set<UUID>()
        let items = saved.compactMap { item -> QueuedAttachmentItem? in
            guard seen.insert(item.id).inserted else { return nil }
            var restored = item
            restored.fileName = Self.cleanName(item.fileName)
            restored.localFilePath = url(item.id).path
            restored.attemptCount = max(0, min(item.attemptCount, Int.max - 1))
            if item.status == .uploading || (recovered && item.status != .uploaded) {
                restored.status = .failed
                restored.lastError = "上传结果未确认，请先核对再重试。"
                restored.retryAfter = nil
            }
            return restored
        }
        if recovered || migrated || items != saved || !destination.exists && !items.isEmpty { try persist(items) }
        if legacyPresent, let legacy { try? files.removeItem(at: legacy) }
        return items
    }

    private func loadManifests(in root: URL, keepCorruptCopy: Bool) throws -> (items: [QueuedAttachmentItem], recovered: Bool, exists: Bool) {
        let primary = root.appending(path: "queue.json"), copy = root.appending(path: "queue.backup")
        let files = FileManager.default
        guard files.fileExists(atPath: primary.path) || files.fileExists(atPath: copy.path) else {
            return ([], false, false)
        }
        do { return (try readManifest(primary), false, true) }
        catch CocoaError.fileReadNoSuchFile {
            return (try readManifest(copy), true, true)
        } catch is DecodingError {
            if keepCorruptCopy, let data = try? Data(contentsOf: primary) {
                try? data.write(to: primary.appendingPathExtension("corrupt"), options: .atomic)
            }
            do { return (try readManifest(copy), true, true) }
            catch CocoaError.fileReadNoSuchFile { return ([], true, true) }
            catch is DecodingError { return ([], true, true) }
        }
    }

    private func readManifest(_ file: URL) throws -> [QueuedAttachmentItem] {
        let data = try Data(contentsOf: file, options: .mappedIfSafe)
        return try JSONDecoder().decode([QueuedAttachmentItem].self, from: data)
    }

    func persist(_ items: [QueuedAttachmentItem]) throws {
        let data = try JSONEncoder().encode(items)
        try data.write(to: manifest, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        // Failure of the redundant copy cannot roll back a committed primary.
        do { try data.write(to: backup, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) }
        catch { Self.log.error("Could not refresh the attachment recovery copy.") }
    }

    func append(_ data: Data, fileName: String, sessionID: String,
                keeping items: [QueuedAttachmentItem], evicting: [UUID]) throws -> QueuedAttachmentItem {
        let id = UUID(), file = url(id), name = Self.cleanName(fileName)
        let item = QueuedAttachmentItem(
            id: id, sessionID: sessionID, fileName: name, mimeType: Self.mimeType(for: data, fileName: name),
            localFilePath: file.path, byteCount: data.count, status: .queued, attemptCount: 0,
            lastError: nil, createdAt: Date()
        )
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        do { try persist(items + [item]) }
        catch {
            try? FileManager.default.removeItem(at: file)
            throw error
        }
        removeBytes(evicting)
        return item
    }

    func removeBytes(_ ids: [UUID]) {
        for id in ids { try? FileManager.default.removeItem(at: url(id)) }
    }

    func payload(_ item: QueuedAttachmentItem) throws -> Data {
        let file = url(item.id)
        let info = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
        guard (1...Self.fileLimit).contains(item.byteCount), info.isRegularFile == true,
              info.isSymbolicLink != true, info.fileSize == item.byteCount else { throw CocoaError(.fileReadCorruptFile) }
        let data = try Data(contentsOf: file, options: .mappedIfSafe)
        guard data.count == item.byteCount else { throw CocoaError(.fileReadCorruptFile) }
        return data
    }
}

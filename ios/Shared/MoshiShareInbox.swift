import Foundation

public struct MoshiSharedPayload: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let createdAt: Date
    public let text: String?
    public let url: URL?
    public let filePaths: [String]
    public let sourceApp: String?

    public init(
        id: String = UUID().uuidString,
        createdAt: Date = .now,
        text: String? = nil,
        url: URL? = nil,
        filePaths: [String] = [],
        sourceApp: String? = nil
    ) {
        self.id = id
        self.createdAt = createdAt
        self.text = text
        self.url = url
        self.filePaths = filePaths
        self.sourceApp = sourceApp
    }
}

public struct MoshiShareInboxStore: Sendable {
    public static let defaultAppGroupIdentifier = appGroupIdentifier(for: Bundle.main.bundleIdentifier)

    private static let defaultsPrefix = "MoshiShareInbox.payload."
    private let root: URL
    private let usesGroupContainer: Bool
    private let fallbackSuiteName: String?

    public init(appGroupIdentifier: String = MoshiShareInboxStore.defaultAppGroupIdentifier) {
        self.init(containerURL: FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier))
    }

    // Each app build and its extensions use the corresponding Moshi shared group.
    static func appGroupIdentifier(for bundleIdentifier: String?) -> String {
        guard let bundleIdentifier,
              let marker = bundleIdentifier.range(of: ".moshi.ios", options: .backwards),
              marker.lowerBound > bundleIdentifier.startIndex else {
            return "group.com.misterraindrop.moshi.shared"
        }
        let groupPrefix = "group.\(bundleIdentifier[..<marker.lowerBound]).moshi"
        let channel = bundleIdentifier[marker.upperBound...].split(separator: ".").first
        if let channel, ["dev", "dev2", "dev3"].contains(channel) {
            return "\(groupPrefix).\(channel).shared"
        }
        return groupPrefix + ".shared"
    }

    init(containerURL: URL?, fallbackDirectory: URL = .applicationSupportDirectory, fallbackSuiteName: String? = nil) {
        root = (containerURL ?? fallbackDirectory).appending(path: "MoshiShareInbox", directoryHint: .isDirectory)
        usesGroupContainer = containerURL != nil
        self.fallbackSuiteName = fallbackSuiteName
    }

    /// Re-enqueueing the same ID replaces its pending payload. Each payload has its
    /// own atomic file so simultaneous shares from separate processes can coexist.
    public func enqueue(_ payload: MoshiSharedPayload) throws {
        let data = try JSONEncoder().encode(payload)
        if usesGroupContainer {
            try FileManager.default.createDirectory(at: recordsDirectory, withIntermediateDirectories: true)
            try data.write(to: recordURL(id: payload.id), options: .atomic)
        } else {
            defaults.set(data, forKey: Self.defaultsPrefix + storageName(for: payload.id))
        }
    }

    /// Returns pending shares oldest first. Unreadable records are left in place.
    public func pending() -> [MoshiSharedPayload] {
        let decoder = JSONDecoder()
        var result: [MoshiSharedPayload] = []
        if usesGroupContainer {
            // Decode one atomic record at a time. A damaged file must never
            // cause the reader to acknowledge a different pending share.
            for file in (try? recordURLs()) ?? [] {
                guard let data = try? Data(contentsOf: file),
                      let payload = try? decoder.decode(MoshiSharedPayload.self, from: data),
                      file.lastPathComponent == storageName(for: payload.id) + ".json" else { continue }
                result.append(payload)
            }
        } else {
            for (key, value) in defaults.dictionaryRepresentation() where key.hasPrefix(Self.defaultsPrefix) {
                guard let data = value as? Data,
                      let payload = try? decoder.decode(MoshiSharedPayload.self, from: data),
                      key == Self.defaultsPrefix + storageName(for: payload.id) else { continue }
                result.append(payload)
            }
        }
        result.sort { lhs, rhs in
            lhs.createdAt == rhs.createdAt ? lhs.id < rhs.id : lhs.createdAt < rhs.createdAt
        }
        return result
    }

    public static let attachmentBudget = 64 * 1024 * 1024

    /// A record is not authority to read or unlink arbitrary sandbox paths.
    /// The extension creates a UUID directory per share, older builds used flat files.
    public func validatedFiles(for item: MoshiSharedPayload) throws -> [URL] {
        guard item.filePaths.count <= 10 else { throw CocoaError(.fileReadTooLarge) }
        var remaining = Self.attachmentBudget
        return try item.filePaths.map { path in
            let file = try safeAttachment(path, ownerID: item.id)
            guard let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  (0...remaining).contains(size) else { throw CocoaError(.fileReadCorruptFile) }
            remaining -= size
            return file
        }
    }

    private func safeAttachment(_ path: String, ownerID: String) throws -> URL {
        let base = attachmentsURL.standardizedFileURL
        let file = URL(fileURLWithPath: path).standardizedFileURL
        let parent = file.deletingLastPathComponent()
        let flat = parent.path == base.path
        guard flat || (UUID(uuidString: ownerID) != nil && parent.lastPathComponent == ownerID &&
                       parent.deletingLastPathComponent().path == base.path),
              try base.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == false,
              try parent.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == false
        else { throw CocoaError(.fileReadNoPermission) }
        let info = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard info.isSymbolicLink == false, info.isRegularFile == true else { throw CocoaError(.fileReadCorruptFile) }
        return file
    }

    /// Only acknowledge a completed import when all attachments are still valid.
    public func finishImport(_ item: MoshiSharedPayload) throws {
        try removeMatchingRecord(item, files: validatedFiles(for: item))
    }

    /// Explicit discard does not need to read the contents or fit the import
    /// budget. A missing or unsafe attachment cannot block other records.
    /// Return the number of records which changed or could not be removed.
    public func discard(_ items: [MoshiSharedPayload]) -> Int {
        var failures = 0
        for item in items {
            let files = item.filePaths.compactMap { try? safeAttachment($0, ownerID: item.id) }
            do { try removeMatchingRecord(item, files: files) }
            catch { failures += 1 }
        }
        return failures
    }

    private func removeMatchingRecord(_ item: MoshiSharedPayload, files: [URL]) throws {
        guard pending().contains(item) else { throw CocoaError(.fileReadNoSuchFile) }
        try consume(id: item.id)
        guard !files.isEmpty else { return }
        let others = pending()
        if usesGroupContainer {
            guard (try? recordURLs().count) == others.count else { return }
        } else {
            guard defaults.dictionaryRepresentation().keys.filter({ $0.hasPrefix(Self.defaultsPrefix) }).count == others.count else { return }
        }
        let referenced = Set(others.flatMap(\.filePaths).map { URL(fileURLWithPath: $0).standardizedFileURL.path })
        for file in files where !referenced.contains(file.path) {
            try? FileManager.default.removeItem(at: file)
        }
        if let parent = files.first?.deletingLastPathComponent(),
           parent.lastPathComponent == item.id, UUID(uuidString: item.id) != nil,
           (try? FileManager.default.contentsOfDirectory(atPath: parent.path))?.isEmpty == true {
            try? FileManager.default.removeItem(at: parent)
        }
    }

    /// Only collect abandoned extension-owned directories. Leave fresh staging,
    /// unfamiliar layouts and any unreadable inbox alone.
    public func collectOrphans(now: Date = .now) throws {
        let manager = FileManager.default
        guard usesGroupContainer, manager.fileExists(atPath: attachmentsURL.path),
              try attachmentsURL.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == false else { return }
        let items = pending()
        guard try recordURLs().count == items.count else { return }
        let active = Set(items.map(\.id) + items.flatMap(\.filePaths).map {
            URL(fileURLWithPath: $0).standardizedFileURL.deletingLastPathComponent().lastPathComponent
        })
        let keys: Set<URLResourceKey> = [.isDirectoryKey, .isSymbolicLinkKey, .contentModificationDateKey]
        for directory in try manager.contentsOfDirectory(at: attachmentsURL, includingPropertiesForKeys: Array(keys)) {
            let id = directory.lastPathComponent
            guard UUID(uuidString: id) != nil, !active.contains(id),
                  let info = try? directory.resourceValues(forKeys: keys),
                  info.isDirectory == true, info.isSymbolicLink == false,
                  let modified = info.contentModificationDate, now.timeIntervalSince(modified) >= 86_400,
                  !manager.fileExists(atPath: recordURL(id: id).path) else { continue }
            try manager.removeItem(at: directory)
        }
    }

    /// Acknowledge a payload after importing it. Staged attachments are still
    /// available to the caller after the inbox record has been removed.
    public func consume(id: String) throws {
        if usesGroupContainer {
            try removeRecord(at: recordURL(id: id))
        } else {
            defaults.removeObject(forKey: Self.defaultsPrefix + storageName(for: id))
        }
    }

    public func clearAll() throws {
        if usesGroupContainer {
            for url in try recordURLs() { try removeRecord(at: url) }
        } else {
            let defaults = defaults
            for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(Self.defaultsPrefix) {
                defaults.removeObject(forKey: key)
            }
        }
    }

    /// Creates the directory if possible. A caller copying attachments should
    /// handle any error from the copy before enqueueing the payload.
    public func sharedAttachmentsDirectory() -> URL {
        try? FileManager.default.createDirectory(at: attachmentsURL, withIntermediateDirectories: true)
        return attachmentsURL
    }

    var attachmentsURL: URL {
        root.appending(path: "Attachments", directoryHint: .isDirectory)
    }

    private var defaults: UserDefaults {
        fallbackSuiteName.flatMap { UserDefaults(suiteName: $0) } ?? .standard
    }

    private var recordsDirectory: URL {
        root.appending(path: "Pending", directoryHint: .isDirectory)
    }

    private static let hex = Array("0123456789abcdef".utf8)

    private func storageName(for id: String) -> String {
        // Lowercase hex keeps caller-provided IDs within one filename, including
        // on case-insensitive volumes. Swift equality uses canonical Unicode.
        let bytes = id.precomposedStringWithCanonicalMapping.utf8
        var name = Array("id-".utf8)
        name.reserveCapacity(3 + bytes.count * 2)
        for byte in bytes {
            name.append(Self.hex[Int(byte >> 4)])
            name.append(Self.hex[Int(byte & 15)])
        }
        return String(decoding: name, as: UTF8.self)
    }

    private func recordURL(id: String) -> URL {
        recordsDirectory.appending(path: storageName(for: id) + ".json")
    }

    private func recordURLs() throws -> [URL] {
        do {
            let keys: Set<URLResourceKey> = [.isRegularFileKey, .isSymbolicLinkKey]
            return try FileManager.default.contentsOfDirectory(at: recordsDirectory, includingPropertiesForKeys: Array(keys))
                .filter { url in
                    guard url.lastPathComponent.hasPrefix("id-"), url.pathExtension == "json",
                          let values = try? url.resourceValues(forKeys: keys) else { return false }
                    return values.isRegularFile == true && values.isSymbolicLink == false
                }
        } catch CocoaError.fileReadNoSuchFile {
            return []
        }
    }

    private func removeRecord(at url: URL) throws {
        do {
            try FileManager.default.removeItem(at: url)
        } catch CocoaError.fileNoSuchFile {
            // The same delivery can be acknowledged twice.
        }
    }
}

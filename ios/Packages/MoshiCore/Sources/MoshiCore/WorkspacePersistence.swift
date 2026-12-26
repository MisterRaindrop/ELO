import Foundation

public struct WorkspaceChanges: OptionSet, Sendable {
    public let rawValue: UInt8
    public init(rawValue: UInt8) { self.rawValue = rawValue }
    public static let snapshot = Self(rawValue: 1)
    public static let preferences = Self(rawValue: 2)
    public static let journal = Self(rawValue: 4)
    public static let all: Self = [.snapshot, .preferences, .journal]
}

public protocol WorkspacePersistence: Sendable {
    func load(defaultSnapshot: WorkspaceSnapshot) async throws -> WorkspaceDocument?
    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) async throws
}

extension WorkspacePersistence {
    public func load() async throws -> WorkspaceDocument? {
        try await load(defaultSnapshot: .empty)
    }
    public func save(_ document: WorkspaceDocument) async throws {
        try await save(document, changes: .all)
    }
}

public protocol RecoverableWorkspacePersistence: WorkspacePersistence {
    func rebuild(_ document: WorkspaceDocument) async throws
    func recoveryBackups() async throws -> [URL]
    func recoverablePreferences() async -> Preferences?
}

extension RecoverableWorkspacePersistence {
    public func recoverablePreferences() async -> Preferences? { nil }
}

extension WorkspaceSnapshot {
    public static let empty = WorkspaceSnapshot(hosts: [], stages: [], tasks: [], sessions: [], bots: [], messages: [])
}

/// One executor owns all three files. No suspension points between decoding,
/// migration and replacement, or between creating backups and rebuilding.
public actor FileWorkspacePersistence: RecoverableWorkspacePersistence {
    public nonisolated let url: URL
    /// Let WorkspaceStore coalesce routine snapshots before submitting them.
    /// A save on the actor itself always completes the requested writes.
    public nonisolated let asyncWrites: Bool
    public init(url: URL, asyncWrites: Bool = false) {
        self.url = url
        self.asyncWrites = asyncWrites
    }
    nonisolated var preferencesURL: URL { url.appendingPathExtension("preferences.json") }
    nonisolated var journalURL: URL { url.appendingPathExtension("operations.json") }

    private struct SnapshotFile: Codable {
        var version = 2
        let snapshot: WorkspaceSnapshot
        var preferences: Preferences? // Only version 1 contained inline preferences.
    }
    private struct Journal: Codable {
        var version = 1
        let pending: TaskCreationDraft?
    }

    private var savedPreferences: Preferences?
    private var savedJournal: Journal?
    private var legacyPreferences: Preferences?
    private var readFailed = false

    private func read<T: Decodable>(_ type: T.Type, from path: URL) throws -> T? {
        do { return try JSONDecoder().decode(type, from: Data(contentsOf: path)) }
        catch CocoaError.fileReadNoSuchFile { return nil }
    }

    public func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? {
        // Read the independent parts even if one is damaged. A valid operation
        // ID must survive repair of a corrupt snapshot or preference file.
        readFailed = true
        savedJournal = nil
        savedPreferences = nil
        legacyPreferences = nil
        var failure: Error?
        do {
            if let record = try read(Journal.self, from: journalURL) {
                guard record.version == 1 else { throw WorkspaceError.incompatibleDocument }
                savedJournal = record
            }
        } catch { failure = error }
        do { savedPreferences = try read(Preferences.self, from: preferencesURL) }
        catch { failure = error }
        let file = try read(SnapshotFile.self, from: url)
        if let file {
            switch file.version {
            case 1:
                guard let inline = file.preferences else { throw WorkspaceError.incompatibleDocument }
                legacyPreferences = inline
            case 2: break
            default: throw WorkspaceError.incompatibleDocument
            }
        }
        if let failure { throw failure }
        readFailed = false
        let preferences = recoverablePreferences()
        guard file != nil || preferences != nil else { return nil }
        return WorkspaceDocument(snapshot: file?.snapshot ?? defaultSnapshot, preferences: preferences ?? Preferences())
    }

    public func recoverablePreferences() -> Preferences? {
        guard savedPreferences != nil || savedJournal != nil || legacyPreferences != nil else { return nil }
        var value = savedPreferences ?? legacyPreferences ?? Preferences()
        // An explicit empty journal clears a legacy pending operation.
        if let savedJournal { value.pendingTaskCreation = savedJournal.pending }
        else { value.pendingTaskCreation = legacyPreferences?.pendingTaskCreation }
        return value
    }

    public func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {
        guard !readFailed else { throw WorkspaceError.incompatibleDocument }
        var parts = changes
        // Before replacing the only old-format snapshot, move its remaining
        // inline state to the sidecars. A crash at any stage is readable as v1.
        if changes.contains(.snapshot) {
            if savedPreferences == nil { parts.insert(.preferences) }
            if savedJournal == nil, legacyPreferences?.pendingTaskCreation != nil { parts.insert(.journal) }
        }
        try write(document, changes: parts, backingUp: false)
    }

    private func write(_ document: WorkspaceDocument, changes: WorkspaceChanges, backingUp: Bool) throws {
        var preferences = document.preferences
        let journal = Journal(pending: preferences.pendingTaskCreation)
        preferences.pendingTaskCreation = nil
        let encoder = JSONEncoder()
        let preferenceBytes = changes.contains(.preferences) ? try encoder.encode(preferences) : nil
        let journalBytes = changes.contains(.journal) ? try encoder.encode(journal) : nil
        let snapshotBytes = changes.contains(.snapshot) ? try encoder.encode(SnapshotFile(snapshot: document.snapshot)) : nil

        let manager = FileManager.default
        try manager.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if backingUp {
            // Finish every backup before replacing any of the original files.
            try Task.checkCancellation()
            for source in [url, preferencesURL, journalURL] { try backUp(source) }
            try Task.checkCancellation()
        }
        if let preferenceBytes {
            try preferenceBytes.write(to: preferencesURL, options: .atomic)
            savedPreferences = preferences
        }
        if let journalBytes {
            try journalBytes.write(to: journalURL, options: .atomic)
            savedJournal = journal
        }
        if let snapshotBytes {
            try snapshotBytes.write(to: url, options: .atomic)
            legacyPreferences = nil
        }
    }

    private var backupDirectory: URL {
        url.deletingLastPathComponent().appending(path: "CacheBackups/\(url.lastPathComponent)", directoryHint: .isDirectory)
    }

    private func backUp(_ source: URL) throws {
        let manager = FileManager.default
        let info: [FileAttributeKey: Any]
        do { info = try manager.attributesOfItem(atPath: source.path) }
        catch CocoaError.fileReadNoSuchFile { return }
        guard info[.type] as? FileAttributeType == .typeRegular else { throw CocoaError(.fileReadUnsupportedScheme) }
        try manager.createDirectory(at: backupDirectory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let part = source == url ? "snapshot" : source == preferencesURL ? "preferences" : "operations"
        let name = "\(Int(Date.now.timeIntervalSince1970 * 1000))-\(UUID().uuidString)-\(part).json"
        let backup = backupDirectory.appending(path: name)
        try manager.copyItem(at: source, to: backup)
        try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: backup.path)
    }
    public func recoveryBackups() throws -> [URL] {
        guard FileManager.default.fileExists(atPath: backupDirectory.path) else { return [] }
        return try FileManager.default.contentsOfDirectory(at: backupDirectory, includingPropertiesForKeys: [.creationDateKey, .isRegularFileKey, .isSymbolicLinkKey])
            .filter { url in
                let info = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                return url.pathExtension == "json" && info.isRegularFile == true && info.isSymbolicLink != true
            }
            .sorted { $0.lastPathComponent > $1.lastPathComponent }
    }

    public func rebuild(_ document: WorkspaceDocument) throws {
        try write(document, changes: .all, backingUp: true)
        readFailed = false
    }
}

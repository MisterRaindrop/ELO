import Foundation

public enum DraftKey: Codable, Hashable, Sendable {
    case sessionTerminal(sessionID: String)
    case sessionChat(sessionID: String)
    case dailyChat(chatID: String)
    case botConversation(conversationID: String)
}

public struct DraftRecord: Codable, Equatable, Sendable {
    public let text: String
    public let updatedAt: Date

    public init(text: String, updatedAt: Date = .now) {
        self.text = text
        self.updatedAt = updatedAt
    }
}

/// Share one store per file across composers and flush it when the app backgrounds.
public actor DraftStore {
    private let fileURL: URL
    private let debounceInterval: Duration
    private let maxAge: TimeInterval
    private var records: [DraftKey: DraftRecord]
    private var needsSave = false
    private var scheduledSave: Task<Void, Never>?
    private var saveDeadline = ContinuousClock.now

    public static let defaultFileURL = URL.applicationSupportDirectory.appending(path: "Moshi/drafts.json")

    public init(
        fileURL: URL = DraftStore.defaultFileURL,
        debounceInterval: Duration = .milliseconds(300),
        maxAge: TimeInterval = 30 * 24 * 60 * 60
    ) throws {
        try self.init(fileURL: fileURL, debounceInterval: debounceInterval, maxAge: maxAge, recover: false)
    }

    /// Strict init is useful for inspection. The composer opens asynchronously,
    /// preserving the original bytes before accepting new input over a broken file.
    public static func openRecovering(fileURL: URL = defaultFileURL) async throws -> DraftStore {
        let records = try await Task.detached(priority: .utility) {
            let bytes: Data
            do { bytes = try Data(contentsOf: fileURL, options: .mappedIfSafe) }
            catch CocoaError.fileReadNoSuchFile { return [DraftKey: DraftRecord]() }
            do {
                return try JSONDecoder().decode([DraftKey: DraftRecord].self, from: bytes)
            } catch is DecodingError {
                try bytes.write(to: fileURL.appendingPathExtension("corrupt"), options: .atomic)
                let recovered = (try? JSONDecoder().decode(RecoveredDrafts.self, from: bytes))?.records ?? [:]
                try write(recovered, to: fileURL)
                return recovered
            }
        }.value
        return DraftStore(fileURL: fileURL, debounceInterval: .milliseconds(300),
                          maxAge: 30 * 24 * 60 * 60, records: records)
    }

    private init(fileURL: URL, debounceInterval: Duration, maxAge: TimeInterval,
                 records: [DraftKey: DraftRecord]) {
        self.fileURL = fileURL
        self.debounceInterval = debounceInterval
        self.maxAge = maxAge
        self.records = Self.activeRecords(records, cutoff: Date.now.addingTimeInterval(-maxAge))
    }

    private init(fileURL: URL, debounceInterval: Duration, maxAge: TimeInterval, recover: Bool) throws {
        self.fileURL = fileURL
        self.debounceInterval = debounceInterval
        self.maxAge = maxAge

        let bytes: Data
        do { bytes = try Data(contentsOf: fileURL, options: .mappedIfSafe) }
        catch CocoaError.fileReadNoSuchFile {
            records = [:]
            return
        }
        let stored: [DraftKey: DraftRecord]
        var repaired = false
        do {
            stored = try JSONDecoder().decode([DraftKey: DraftRecord].self, from: bytes)
        } catch is DecodingError where recover {
            try bytes.write(to: fileURL.appendingPathExtension("corrupt"), options: .atomic)
            let recovered = try? JSONDecoder().decode(RecoveredDrafts.self, from: bytes)
            stored = recovered?.records ?? [:]
            repaired = true
        }
        let active = Self.activeRecords(stored, cutoff: Date.now.addingTimeInterval(-maxAge))
        records = active
        if repaired || active.count != stored.count { try Self.write(active, to: fileURL) }
    }

    // A Codable dictionary with enum keys is an alternating key/value array.
    // Consume both slots even when one fails so a bad pair cannot shift its neighbours.
    private struct RecoveredDrafts: Decodable {
        var records: [DraftKey: DraftRecord] = [:]

        init(from decoder: any Decoder) throws {
            var pairs = try decoder.unkeyedContainer()
            while !pairs.isAtEnd {
                let key = try pairs.superDecoder()
                guard !pairs.isAtEnd else { break }
                let value = try pairs.superDecoder()
                if let key = try? DraftKey(from: key), let record = try? DraftRecord(from: value) {
                    records[key] = record
                }
            }
        }
    }

    public func record(for key: DraftKey) -> DraftRecord? {
        guard let record = records[key] else { return nil }
        guard record.updatedAt > Date.now.addingTimeInterval(-maxAge) else {
            remove(key)
            return nil
        }
        return record
    }

    /// Whitespace-only text clears the draft. Other text is saved as entered.
    public func setText(_ text: String, for key: DraftKey) {
        guard !Self.isBlank(text) else {
            remove(key)
            return
        }
        guard record(for: key)?.text != text else { return }
        records[key] = DraftRecord(text: text)
        scheduleSave()
    }

    public func remove(_ key: DraftKey) {
        guard records.removeValue(forKey: key) != nil else { return }
        scheduleSave()
    }

    public func removeAll() {
        guard !records.isEmpty else { return }
        records.removeAll()
        scheduleSave()
    }

    /// Writes pending changes immediately and reports write errors. Failed writes remain pending for retry.
    public func flush() throws {
        scheduledSave?.cancel()
        scheduledSave = nil
        try persist()
    }

    private func scheduleSave() {
        needsSave = true
        saveDeadline = .now + debounceInterval
        guard scheduledSave == nil else { return }
        // One sleeper for an entire burst. Checkpoint continuous typing too.
        let checkpoint = ContinuousClock.now + max(.seconds(2), debounceInterval)
        scheduledSave = Task {
            var deadline = min(saveDeadline, checkpoint)
            while !Task.isCancelled {
                do { try await Task.sleep(until: deadline, clock: .continuous) }
                catch { return }
                guard !Task.isCancelled else { return }
                deadline = min(saveDeadline, checkpoint)
                if deadline <= .now {
                    scheduledSave = nil
                    try? persist()
                    return
                }
            }
        }
    }

    private func persist() throws {
        let cutoff = Date.now.addingTimeInterval(-maxAge)
        // Only setText and the validated initial load can insert a record.
        if records.values.contains(where: { $0.updatedAt <= cutoff }) {
            records = records.filter { $0.value.updatedAt > cutoff }
            needsSave = true
        }
        guard needsSave else { return }
        try Self.write(records, to: fileURL)
        needsSave = false
    }

    private static func activeRecords(_ records: [DraftKey: DraftRecord], cutoff: Date) -> [DraftKey: DraftRecord] {
        records.filter { $0.value.updatedAt > cutoff && !isBlank($0.value.text) }
    }

    private static func isBlank(_ text: String) -> Bool {
        !text.unicodeScalars.contains { !CharacterSet.whitespacesAndNewlines.contains($0) }
    }

    private static func write(_ records: [DraftKey: DraftRecord], to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(records).write(to: url, options: .atomic)
    }
}

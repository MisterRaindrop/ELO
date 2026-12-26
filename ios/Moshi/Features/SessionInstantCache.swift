import CryptoKit
import Foundation
import MoshiCore

/// A disposable presentation cache. The bridge remains the source of truth.
@MainActor final class SessionInstantCache {
    struct Key: Hashable, Sendable {
        let pairingKey: String
        let sessionID: String
        let hostID: String?
        let fileName: String

        init(pairingKey: String, sessionID: String, hostID: String? = nil) {
            self.pairingKey = pairingKey
            self.sessionID = sessionID
            self.hostID = hostID
            // Never hydrate a new target from an old unscoped terminal or transcript.
            let prefix = hostID.map { "host:\($0.utf8.count):\($0)" } ?? ""
            let input = "\(prefix)\(pairingKey.utf8.count):\(pairingKey)\(sessionID)"
            fileName = SHA256.hash(data: Data(input.utf8)).map { String(format: "%02x", $0) }.joined() + ".json"
        }
    }

    struct Chat: Codable, Equatable, Sendable {
        let identity: String
        let entries: [AgentTranscriptEntry]
        var agentSessionID: String? = nil
    }

    struct TerminalResumeState: Codable, Equatable, Sendable {
        var attachmentId: String
        var generation: String?
        var lastCursor: Int
        var savedAt: Date
    }

    struct Snapshot: Codable, Equatable, Sendable {
        var chat: Chat?
        var terminalText: String?
        var terminalResume: TerminalResumeState? = nil
    }

    private nonisolated static let maxFileBytes = 384 * 1024
    private nonisolated static let maxTextBytes = 2 * 1024
    private nonisolated static let maxViewportBytes = 24 * 1024
    static let shared: SessionInstantCache = {
        let cache = SessionInstantCache()
        Task { await cache.preheat() }
        return cache
    }()

    private let directory: URL
    private let capacity: Int
    private let diskByteLimit: Int
    private let io = OfflineIO("session-instant-cache")
    private var memory: [String: Snapshot] = [:]
    private var recency: [String] = []
    private var pending: [String: Snapshot] = [:]
    private var touched = Set<String>()
    private var fullyLoaded = false
    // An edit may win the race with the first disk read. Until hydration,
    // merge it over older, independent fields on both read and flush.
    private var partial = Set<String>()
    private var clearedResume = Set<String>()
    private var flushTask: Task<Void, Never>?

    init(directory: URL = URL.cachesDirectory.appending(path: "SessionInstantCache-v1", directoryHint: .isDirectory),
         capacity: Int = 20, diskByteLimit: Int = 4 * 1024 * 1024) {
        precondition(capacity > 0 && diskByteLimit > 0)
        self.directory = directory
        self.capacity = capacity
        self.diskByteLimit = diskByteLimit
    }

    /// Start at app launch. Submit one read at a time so a foreground request
    /// never has to queue behind an entire directory of transcript decodes.
    func preheat() async {
        let files = await io.perform { [directory, capacity, diskByteLimit] in
            Self.trim(directory, capacity: capacity, byteLimit: diskByteLimit)
        }
        guard let files else { return }
        var complete = true
        for url in files {
            let name = url.lastPathComponent
            guard memory.count < capacity else { return }
            guard memory[name] == nil, pending[name] == nil else { continue }
            guard let snapshot = await io.perform({ Self.readFile(at: url) }) else {
                complete = false
                continue
            }
            guard memory.count < capacity else { return }
            guard memory[name] == nil, pending[name] == nil else { continue }
            memory[name] = snapshot
            recency.insert(name, at: 0)
        }
        // The disk and memory count limits match. Once loaded, new sessions
        // can skip even a file-existence check until the first live eviction.
        fullyLoaded = complete && partial.isEmpty
    }

    func peekMemory(_ key: Key) -> Snapshot? {
        let name = key.fileName
        guard let value = memory[name] ?? pending[name] else { return nil }
        if recency.last != name { remember(value, name: name) }
        return value
    }

    func loadAsync(_ key: Key) async -> Snapshot {
        let name = key.fileName
        if let value = peekMemory(key), !partial.contains(name) { return value }
        let url = directory.appending(path: name)
        let disk = fullyLoaded ? nil : await io.perform { Self.readFile(at: url) }
        if let value = memory[name], !partial.contains(name) { return value }
        let value = Self.merge(memory[name] ?? Snapshot(), over: disk, clearResume: clearedResume.contains(name))
        partial.remove(name)
        clearedResume.remove(name)
        remember(value, name: name)
        if pending[name] != nil { pending[name] = value }
        return value
    }

    // A cold open needs only the attachment identity. The larger transcript
    // can still be decoding when the remote open starts.
    func loadResume(_ key: Key) async -> TerminalResumeState? {
        if let value = peekMemory(key), value.terminalResume != nil || !partial.contains(key.fileName) {
            return value.terminalResume
        }
        guard !fullyLoaded, !clearedResume.contains(key.fileName) else { return nil }
        let url = directory.appending(path: key.fileName)
        let state = await io.perform { Self.readResume(for: url) }
        if clearedResume.contains(key.fileName) { return nil }
        return memory[key.fileName]?.terminalResume ?? state
    }

    private nonisolated static func merge(_ edits: Snapshot, over disk: Snapshot?, clearResume: Bool) -> Snapshot {
        Snapshot(chat: edits.chat ?? disk?.chat, terminalText: edits.terminalText ?? disk?.terminalText,
                 terminalResume: clearResume ? nil : (edits.terminalResume ?? disk?.terminalResume))
    }

    func storeChat(_ transcript: AgentTranscript, for key: Key) {
        guard !transcript.identity.isEmpty, transcript.identity.utf8.count <= 4096 else { return }
        var value = peekMemory(key) ?? Snapshot()
        let entries = transcript.entries.suffix(40).compactMap { original -> AgentTranscriptEntry? in
            guard Self.validEntry(original) else { return nil }
            var entry = original
            // Assigning text runs AgentTranscriptEntry's path detector again.
            if entry.text.utf8.count > Self.maxTextBytes {
                entry.text = Self.bounded(entry.text, bytes: Self.maxTextBytes)
            }
            entry.result = entry.result.map { Self.bounded($0, bytes: Self.maxTextBytes) }
            return entry
        }
        value.chat = Chat(identity: transcript.identity, entries: entries, agentSessionID: transcript.agentSessionID)
        save(value, for: key)
    }

    func storeTerminal(_ text: String, for key: Key) {
        guard text.contains(where: { !$0.isWhitespace }) else { return }
        var value = peekMemory(key) ?? Snapshot()
        value.terminalText = Self.bounded(text, bytes: Self.maxViewportBytes, keepingTail: true)
        save(value, for: key)
    }

    func storeTerminalResume(_ state: TerminalResumeState, for key: Key) {
        guard Self.validResume(state) else { return }
        var value = peekMemory(key) ?? Snapshot()
        clearedResume.remove(key.fileName)
        value.terminalResume = state
        save(value, for: key)
    }

    func clearTerminalResume(for key: Key) {
        var value = peekMemory(key) ?? Snapshot()
        if !fullyLoaded { clearedResume.insert(key.fileName) }
        value.terminalResume = nil
        save(value, for: key)
    }

    private func save(_ value: Snapshot, for key: Key) {
        let name = key.fileName
        guard memory[name] != value || (partial.contains(name) && clearedResume.contains(name)) else { return }
        if memory[name] == nil {
            if !fullyLoaded { partial.insert(name) }
            remember(value, name: name)
        }
        else { memory[name] = value }
        pending[name] = value
        touched.insert(name)
        if pending.count >= capacity {
            flush()
        } else if flushTask == nil {
            flushTask = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
                self?.flush()
            }
        }
    }

    private func remember(_ value: Snapshot, name: String) {
        memory[name] = value
        if value != Snapshot() { touched.insert(name) }
        recency.removeAll { $0 == name }
        recency.append(name)
        if recency.count > capacity {
            let evicted = recency.removeFirst()
            if memory[evicted] != Snapshot() { fullyLoaded = false }
            memory[evicted] = nil
            partial.remove(evicted)
            clearedResume.remove(evicted)
            // A delayed flush must not resurrect a snapshot that just fell out
            // of the in-memory LRU window.
            pending[evicted] = nil
            touched.remove(evicted)
        }
    }

    func flush() {
        flushTask?.cancel()
        flushTask = nil
        guard !pending.isEmpty || !touched.isEmpty else { return }
        let writes = pending
        let accesses = recency.filter(touched.contains)
        pending.removeAll()
        touched.removeAll()
        io.queue.async { [directory, capacity, diskByteLimit, partial, clearedResume] in
            let files = FileManager.default
            if !writes.isEmpty {
                try? files.createDirectory(at: directory, withIntermediateDirectories: true,
                                           attributes: [.posixPermissions: 0o700])
            }
            // Interleave touches and writes in LRU order. Writing already updates
            // the modification time, so each file is touched at most once.
            let encoder = JSONEncoder()
            let touched = Set(accesses)
            let evicted = writes.keys.filter { !touched.contains($0) }
            for name in evicted + accesses {
                let url = directory.appending(path: name)
                if var value = writes[name] {
                    if partial.contains(name) {
                        value = Self.merge(value, over: Self.readFile(at: url), clearResume: clearedResume.contains(name))
                    }
                    guard var data = try? encoder.encode(value) else { continue }
                    // Escaped control characters can inflate JSON far beyond the
                    // UTF-8 budget. Preserve the newest turns and resume cursor.
                    while data.count > Self.maxFileBytes, let chat = value.chat {
                        let tail = chat.entries.suffix(chat.entries.count / 2)
                        value.chat = tail.isEmpty ? nil : Chat(identity: chat.identity, entries: Array(tail), agentSessionID: chat.agentSessionID)
                        guard let smaller = try? encoder.encode(value) else { break }
                        data = smaller
                    }
                    guard data.count <= Self.maxFileBytes else { continue }
                    let sidecar = url.appendingPathExtension("resume")
                    do {
                        try data.write(to: url, options: [.atomic, .completeFileProtection])
                        if let resume = value.terminalResume {
                            try encoder.encode(resume).write(to: sidecar, options: [.atomic, .completeFileProtection])
                        } else {
                            try? files.removeItem(at: sidecar)
                        }
                    } catch { try? files.removeItem(at: sidecar) }
                } else {
                    let date = Date()
                    try? files.setAttributes([.modificationDate: date], ofItemAtPath: url.path)
                    try? files.setAttributes([.modificationDate: date], ofItemAtPath: url.appendingPathExtension("resume").path)
                }
            }
            if !writes.isEmpty { _ = Self.trim(directory, capacity: capacity, byteLimit: diskByteLimit) }
        }
    }

    func waitForWrites() async {
        flush()
        await io.perform {}
    }

    private nonisolated static func validEntry(_ entry: AgentTranscriptEntry) -> Bool {
        !entry.id.isEmpty && entry.id.utf8.count + entry.kind.utf8.count + entry.name.utf8.count
            + entry.callID.utf8.count + entry.model.utf8.count <= 4096
    }

    private nonisolated static func validResume(_ state: TerminalResumeState) -> Bool {
        !state.attachmentId.isEmpty && state.attachmentId.utf8.count <= 4096 &&
            (state.generation?.utf8.count ?? 0) <= 4096 && state.lastCursor >= 0
    }

    private nonisolated static func readResume(for url: URL) -> TerminalResumeState? {
        let sidecar = url.appendingPathExtension("resume")
        // Older snapshots have no sidecar. A crash between the two atomic
        // writes must not resurrect an older attachment or a cleared cursor.
        if let snapshotDate = try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
           let date = try? sidecar.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
           date >= snapshotDate, let file = try? FileHandle(forReadingFrom: sidecar) {
            defer { try? file.close() }
            if let data = try? file.read(upToCount: 64 * 1024),
               let state = try? JSONDecoder().decode(TerminalResumeState.self, from: data), validResume(state) {
                return state
            }
        }
        return readFile(at: url)?.terminalResume
    }

    private nonisolated static func readFile(at url: URL) -> Snapshot? {
        guard let file = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? file.close() }
        guard let data = try? file.read(upToCount: maxFileBytes + 1) else { return nil }
        guard data.count <= maxFileBytes, var snapshot = try? JSONDecoder().decode(Snapshot.self, from: data) else {
            try? FileManager.default.removeItem(at: url)
            try? FileManager.default.removeItem(at: url.appendingPathExtension("resume"))
            return nil
        }
        // Downstream presentation indexes require unique IDs. Keep independent
        // terminal data usable if a syntactically valid chat is damaged.
        if let chat = snapshot.chat {
            var ids = Set<String>()
            if chat.identity.isEmpty || chat.entries.count > 40 || !chat.entries.allSatisfy({
                validEntry($0) && ids.insert($0.id).inserted
            }) { snapshot.chat = nil }
        }
        if let state = snapshot.terminalResume, !validResume(state) { snapshot.terminalResume = nil }
        return snapshot
    }

    private nonisolated static func trim(_ directory: URL, capacity: Int, byteLimit: Int) -> [URL]? {
        let files = FileManager.default
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .fileSizeKey, .isRegularFileKey]
        let urls: [URL]
        do { urls = try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: Array(keys)) }
        catch CocoaError.fileReadNoSuchFile { return [] }
        catch { return nil }
        let names = Set(urls.map(\.lastPathComponent))
        for file in urls where file.pathExtension == "resume" && !names.contains(file.deletingPathExtension().lastPathComponent) {
            try? files.removeItem(at: file)
        }
        let sorted = urls.compactMap { url -> (URL, Date, Int)? in
            guard url.pathExtension == "json", let info = try? url.resourceValues(forKeys: keys),
                  info.isRegularFile == true, let size = info.fileSize else { return nil }
            return (url, info.contentModificationDate ?? .distantPast, size)
        }.sorted { $0.1 > $1.1 }
        var remaining = byteLimit
        var retained: [URL] = []
        for (url, _, size) in sorted {
            let sidecar = url.appendingPathExtension("resume")
            let extra = (try? sidecar.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            guard retained.count < capacity, size <= maxFileBytes, extra <= remaining, size <= remaining - extra else {
                try? files.removeItem(at: url)
                try? files.removeItem(at: sidecar)
                continue
            }
            remaining -= size + extra
            retained.append(url)
        }
        return retained
    }

    private static func bounded(_ text: String, bytes: Int, keepingTail: Bool = false) -> String {
        guard text.utf8.count > bytes else { return text }
        if keepingTail { return String(decoding: text.utf8.suffix(bytes).drop(while: { $0 & 0xc0 == 0x80 }), as: UTF8.self) }
        var end = text.utf8.index(text.utf8.startIndex, offsetBy: bytes)
        while text.utf8[end] & 0xc0 == 0x80 { end = text.utf8.index(before: end) }
        return String(decoding: text.utf8[..<end], as: UTF8.self)
    }
}

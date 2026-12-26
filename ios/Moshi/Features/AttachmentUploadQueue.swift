import MoshiCore
import Foundation
import Observation
import OSLog

struct QueuedAttachmentItem: Identifiable, Codable, Equatable, Sendable {
    enum Status: String, Codable, Equatable, Sendable {
        case queued, uploading, uploaded, failed
    }

    let id: UUID
    let sessionID: String
    var scope: ConversationScope?
    var fileName: String
    let mimeType: String
    var localFilePath: String
    let byteCount: Int
    var status: Status
    var attemptCount: Int
    var lastError: String?
    let createdAt: Date
    var retryAfter: Date?
    // Old manifests wrote to id-fileName. A manual retry may follow a lost
    // acknowledgement, so give that attempt a fresh destination on the Mac.
    var remoteID: UUID?
    var remoteFileName: String { "\(remoteID ?? id)-\(fileName)" }

    func canAdopt(into destination: ConversationScope) -> Bool {
        destination.isAgent && sessionID == destination.sessionID &&
            (scope == nil || scope?.session == destination.session) && scope != destination &&
            (status == .queued || status == .failed)
    }
}

@MainActor @Observable
final class AttachmentUploadQueue {
    typealias Uploader = @MainActor @Sendable (QueuedAttachmentItem, URL) async throws -> Void
    static let shared = AttachmentUploadQueue()
    private static let log = Logger(subsystem: "com.misterraindrop.moshi", category: "AttachmentUploadQueue")
    private static let defaultDirectory = URL.applicationSupportDirectory.appending(path: "MoshiAttachmentQueue", directoryHint: .isDirectory)

    private(set) var items: [QueuedAttachmentItem] = []
    private(set) var storageError: String?
    private let io = OfflineIO("attachment-queue")
    private let files: AttachmentFiles
    private let byteLimit: Int
    private let saver: MobileDataSaver
    @ObservationIgnored private var restored = false
    @ObservationIgnored private var opening: Task<Void, Never>?
    @ObservationIgnored private var modifying = false
    @ObservationIgnored private var waiters: [CheckedContinuation<Void, Never>] = []

    init(directory: URL = defaultDirectory, byteLimit: Int = 256 * 1024 * 1024,
         saver: MobileDataSaver = .shared) {
        let legacy = directory == Self.defaultDirectory
            ? URL.cachesDirectory.appending(path: "MoshiAttachmentQueue", directoryHint: .isDirectory) : nil
        files = AttachmentFiles(directory: directory, legacy: legacy)
        self.byteLimit = byteLimit
        self.saver = saver
        opening = Task { [files] in
            install(await io.perform { Result { try files.restore() } })
            opening = nil
        }
    }

    func waitForRestore() async { await opening?.value }

    // The disk queue serializes I/O. Serialize the entire read-modify-commit
    // transaction as well, so a suspended append cannot replace a newer edit.
    // Release before any network wait so a user can still remove an upload.
    private func beginEdit() async {
        await waitForRestore()
        if modifying {
            await withCheckedContinuation { waiters.append($0) }
        } else {
            modifying = true
        }
    }

    private func endEdit() {
        if waiters.isEmpty { modifying = false }
        else { waiters.removeFirst().resume() }
    }

    private func install(_ result: Result<[QueuedAttachmentItem], Error>) {
        do {
            items = try result.get()
            restored = true
            storageError = nil
        } catch { recordStorageFailure(error) }
    }

    func enqueueImageData(_ data: Data, fileName: String, scope: ConversationScope) async -> QueuedAttachmentItem? {
        guard (1...AttachmentFiles.fileLimit).contains(data.count), data.count <= byteLimit else { return nil }
        await beginEdit()
        defer { endEdit() }
        guard restored, !Task.isCancelled else { return nil }

        // Reclaim completed uploads first. Never evict a user's unsent bytes.
        var remaining = byteLimit - data.count
        var slots = 511
        for item in items where item.status != .uploaded {
            guard slots > 0, (0...remaining).contains(item.byteCount) else { return nil }
            remaining -= item.byteCount
            slots -= 1
        }
        var evicted = Set<UUID>()
        for item in items.reversed() where item.status == .uploaded {
            guard slots > 0, (0...remaining).contains(item.byteCount) else { evicted.insert(item.id); continue }
            remaining -= item.byteCount
            slots -= 1
        }
        let kept = items.filter { !evicted.contains($0.id) }
        let lease = OfflineWriteLease("Moshi attachment files")
        defer { lease.finish() }
        let result = await io.perform { [files, evicted] in
            Result { try files.append(data, fileName: fileName, scope: scope,
                                      keeping: kept, evicting: Array(evicted)) }
        }
        do {
            let item = try result.get()
            items = kept + [item]
            storageError = nil
            return item
        } catch {
            recordStorageFailure(error)
            return nil
        }
    }

    func items(for scope: ConversationScope) -> [QueuedAttachmentItem] {
        items.filter { $0.scope == scope && $0.sessionID == scope.sessionID }
    }

    /// Explicit recovery only. Never infer the pairing of a legacy file on reconnect.
    func adoptLegacy(id: UUID, into scope: ConversationScope) async {
        await waitForRestore()
        guard let item = items.first(where: { $0.id == id && $0.scope == nil }) else { return }
        await adopt(item, into: scope, isCurrent: { true })
    }

    @discardableResult
    func adopt(_ original: QueuedAttachmentItem, into scope: ConversationScope,
               isCurrent: @MainActor () -> Bool) async -> Bool {
        await beginEdit()
        defer { endEdit() }
        guard !Task.isCancelled, isCurrent(), original.canAdopt(into: scope),
              let index = items.firstIndex(of: original) else { return false }
        var updated = items
        updated[index].scope = scope
        updated[index].status = .failed
        updated[index].lastError = "已认领，等待手动上传。"
        updated[index].retryAfter = nil
        let lease = OfflineWriteLease("Moshi attachment adoption")
        defer { lease.finish() }
        let result = await io.perform { [files, updated] in Result { try files.persist(updated) } }
        do {
            try result.get()
            items = updated
            storageError = nil
            return true
        } catch {
            recordStorageFailure(error)
            return false
        }
    }

    func retry(id: UUID, in scope: ConversationScope, isCurrent: @MainActor () -> Bool,
               uploader: @escaping Uploader) async {
        // Keep the uploader scoped to the original task. Do not retain a view
        // or an old Mac connection indefinitely for later replay.
        for attempt in 0..<3 {
            guard let retry = await attemptUpload(id: id, scope: scope, manual: attempt == 0,
                                                 isCurrent: isCurrent, uploader: uploader), attempt < 2 else { return }
            do { try await Task.sleep(for: .seconds(max(0, retry.timeIntervalSinceNow))) }
            catch { return }
            guard !saver.shouldSuppressAutoImages,
                  items.contains(where: { $0.id == id && $0.retryAfter == retry }) else { return }
        }
    }

    private func attemptUpload(id: UUID, scope: ConversationScope, manual: Bool = false,
                               isCurrent: @MainActor () -> Bool, uploader: Uploader) async -> Date? {
        await beginEdit()
        guard !Task.isCancelled, isCurrent(),
              let index = items.firstIndex(where: { $0.id == id && $0.scope == scope && $0.sessionID == scope.sessionID }),
              items[index].status == .queued || items[index].status == .failed else { endEdit(); return nil }

        // Reserve before suspension. An overlapping retry or flush sees uploading.
        var upload = items[index]
        if manual, upload.status == .failed { upload.remoteID = UUID() }
        upload.status = .uploading
        if upload.attemptCount < Int.max { upload.attemptCount += 1 }
        upload.lastError = nil
        upload.retryAfter = nil
        items[index] = upload
        let payload = await io.perform { [files, items, upload] in
            Result {
                try files.persist(items)
                return try files.payloadURL(upload)
            }
        }
        endEdit()

        do {
            let file = try payload.get()
            try Task.checkCancellation()
            guard isCurrent() else { throw CancellationError() }
            try await uploader(upload, file)
            guard isCurrent() else { throw CancellationError() }
            upload.status = .uploaded
        } catch {
            upload.status = .failed
            upload.lastError = String(error.localizedDescription.prefix(512))
            // A timeout, disconnect after connect, or cancellation may have
            // reached the Mac. Only pre-connection failures are replayable.
            if let urlError = error as? URLError,
               [.notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed].contains(urlError.code) {
                let delay = min(60, 1 << min(6, upload.attemptCount - 1))
                upload.retryAfter = Date.now.addingTimeInterval(TimeInterval(delay))
            }
        }

        await beginEdit()
        defer { endEdit() }
        // Removal may have happened while the uploader was suspended.
        guard let index = items.firstIndex(where: { $0.id == id }) else { return nil }
        items[index] = upload
        // A successful upload stays successful in memory even on disk failure.
        await saveCurrentItems()
        return upload.retryAfter
    }

    func flush(for scope: ConversationScope, isCurrent: @MainActor () -> Bool, uploader: @escaping Uploader) async {
        await opening?.value
        let now = Date.now
        let queued = items.filter {
            $0.scope == scope &&
                ($0.status == .queued || ($0.status == .failed && ($0.retryAfter ?? .distantFuture) <= now))
        }
        for item in queued {
            guard !Task.isCancelled, !saver.shouldSuppressAutoImages else { return }
            // Do not let one item's backoff delay other sessions.
            guard items.contains(item) else { continue }
            _ = await attemptUpload(id: item.id, scope: scope, isCurrent: isCurrent, uploader: uploader)
        }
    }

    func remove(id: UUID) async {
        await beginEdit()
        defer { endEdit() }
        await removeItems(ids: [id])
    }

    func clearUploaded(for scope: ConversationScope) async {
        await beginEdit()
        defer { endEdit() }
        await removeItems(ids: Set(items(for: scope).filter { $0.status == .uploaded }.map(\.id)))
    }

    private func removeItems(ids: Set<UUID>) async {
        let remaining = items.filter { !ids.contains($0.id) }
        guard remaining.count != items.count else { return }
        let lease = OfflineWriteLease("Moshi attachment files")
        defer { lease.finish() }
        let result = await io.perform { [files] in
            Result {
                try files.persist(remaining)
                files.removeBytes(Array(ids))
            }
        }
        do {
            try result.get()
            items = remaining
            storageError = nil
        } catch { recordStorageFailure(error) }
    }

    func retrySaving() async {
        await beginEdit()
        defer { endEdit() }
        if restored { await saveCurrentItems() }
        else { install(await io.perform { [files] in Result { try files.restore() } }) }
    }

    private func saveCurrentItems() async {
        let lease = OfflineWriteLease("Moshi attachment metadata")
        defer { lease.finish() }
        let result = await io.perform { [files, items] in Result { try files.persist(items) } }
        do {
            try result.get()
            storageError = nil
        } catch { recordStorageFailure(error) }
    }

    private func recordStorageFailure(_ error: Error) {
        storageError = "附件队列无法读写，请检查可用空间并解锁设备后重试。"
        Self.log.error("Attachment metadata unavailable. \(error.localizedDescription, privacy: .private)")
    }
}

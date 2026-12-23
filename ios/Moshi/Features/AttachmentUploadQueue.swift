import Foundation
import Observation
import OSLog

struct QueuedAttachmentItem: Identifiable, Codable, Equatable, Sendable {
    enum Status: String, Codable, Equatable, Sendable {
        case queued, uploading, uploaded, failed
    }

    let id: UUID
    let sessionID: String
    var fileName: String
    let mimeType: String
    var localFilePath: String
    let byteCount: Int
    var status: Status
    var attemptCount: Int
    var lastError: String?
    let createdAt: Date
    var retryAfter: Date?
}

@MainActor @Observable
final class AttachmentUploadQueue {
    typealias Uploader = @Sendable (QueuedAttachmentItem, Data) async throws -> Void
    static let shared = AttachmentUploadQueue(loadInBackground: true)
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

    init(directory: URL = defaultDirectory, byteLimit: Int = 256 * 1024 * 1024,
         saver: MobileDataSaver = .shared, loadInBackground: Bool = false) {
        let legacy = directory == Self.defaultDirectory
            ? URL.cachesDirectory.appending(path: "MoshiAttachmentQueue", directoryHint: .isDirectory) : nil
        files = AttachmentFiles(directory: directory, legacy: legacy)
        self.byteLimit = byteLimit
        self.saver = saver
        if loadInBackground {
            opening = Task { [files] in
                let result = await io.perform { Result { try files.restore() } }
                if !restored { install(result) }
                opening = nil
            }
        } else {
            restoreIfNeeded()
        }
    }

    private func install(_ result: Result<[QueuedAttachmentItem], Error>) {
        do {
            items = try result.get()
            restored = true
            storageError = nil
        } catch { recordStorageFailure(error) }
    }

    private func restoreIfNeeded() {
        guard !restored else { return }
        install(io.immediate { [files] in Result { try files.restore() } })
    }

    func enqueueImageData(_ data: Data, fileName: String, sessionID: String) -> QueuedAttachmentItem? {
        guard (1...AttachmentFiles.fileLimit).contains(data.count), data.count <= byteLimit else { return nil }
        restoreIfNeeded()
        guard restored else { return nil }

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
        let result = io.immediate { [files, evicted] in
            Result { try files.append(data, fileName: fileName, sessionID: sessionID,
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

    func items(for sessionID: String) -> [QueuedAttachmentItem] {
        items.filter { $0.sessionID == sessionID }
    }

    func retry(id: UUID, uploader: @escaping Uploader) async {
        await opening?.value
        // Keep the uploader scoped to the original task. Do not retain a view
        // or an old Mac connection indefinitely for later replay.
        for attempt in 0..<3 {
            guard let retry = await attemptUpload(id: id, uploader: uploader), attempt < 2 else { return }
            do { try await Task.sleep(for: .seconds(max(0, retry.timeIntervalSinceNow))) }
            catch { return }
            guard !saver.shouldSuppressAutoImages,
                  items.contains(where: { $0.id == id && $0.retryAfter == retry }) else { return }
        }
    }

    private func attemptUpload(id: UUID, uploader: Uploader) async -> Date? {
        guard !Task.isCancelled, let index = items.firstIndex(where: { $0.id == id }),
              items[index].status == .queued || items[index].status == .failed else { return nil }

        // Reserve before suspension. An overlapping retry or flush sees uploading.
        var upload = items[index]
        upload.status = .uploading
        if upload.attemptCount < Int.max { upload.attemptCount += 1 }
        upload.lastError = nil
        upload.retryAfter = nil
        items[index] = upload
        let payload = await io.perform { [files, items, upload] in
            Result {
                try files.persist(items)
                return try files.payload(upload)
            }
        }
        guard items.contains(where: { $0.id == id }) else { return nil }

        do {
            let data = try payload.get()
            try Task.checkCancellation()
            try await uploader(upload, data)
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

        // Removal may have happened while the uploader was suspended.
        guard let index = items.firstIndex(where: { $0.id == id }) else { return nil }
        items[index] = upload
        // A successful upload stays successful in memory even on disk failure.
        await saveCurrentItems()
        return upload.retryAfter
    }

    func flush(for sessionID: String? = nil, uploader: @escaping Uploader) async {
        await opening?.value
        let now = Date.now
        let queued = items.filter {
            (sessionID == nil || $0.sessionID == sessionID) &&
                ($0.status == .queued || ($0.status == .failed && ($0.retryAfter ?? .distantFuture) <= now))
        }
        for item in queued {
            guard !Task.isCancelled, !saver.shouldSuppressAutoImages else { return }
            // Do not let one item's backoff delay other sessions.
            guard items.contains(item) else { continue }
            _ = await attemptUpload(id: item.id, uploader: uploader)
        }
    }

    func remove(id: UUID) {
        removeItems(ids: [id])
    }

    func clearUploaded(for sessionID: String) {
        removeItems(ids: Set(items(for: sessionID).filter { $0.status == .uploaded }.map(\.id)))
    }

    private func removeItems(ids: Set<UUID>) {
        let remaining = items.filter { !ids.contains($0.id) }
        guard remaining.count != items.count else { return }
        let result = io.immediate { [files] in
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
        await opening?.value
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

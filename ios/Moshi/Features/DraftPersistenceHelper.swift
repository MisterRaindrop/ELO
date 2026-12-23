import Foundation
import MoshiCore
import Observation
import os

/// One draft store for the terminal, session chat, daily chat, and bot composers.
@Observable @MainActor
public final class DraftPersistenceHelper {
    public static let shared: DraftPersistenceHelper = {
        // Decode saved slash commands before the user starts typing into a composer.
        Task.detached(priority: .utility) { _ = PromptSnippetStore.loadCustom() }
        return DraftPersistenceHelper()
    }()
    private static let log = Logger(subsystem: "com.misterraindrop.moshi", category: "drafts")

    private(set) var saveError: String?
    @ObservationIgnored private let fileURL: URL
    @ObservationIgnored private var store: DraftStore?
    @ObservationIgnored private var pending: [DraftKey: String] = [:]
    @ObservationIgnored private var worker: Task<Void, Never>?
    @ObservationIgnored private var lease: OfflineWriteLease?

    init(fileURL: URL = DraftStore.defaultFileURL) {
        self.fileURL = fileURL
    }

    public func load(for key: DraftKey) async -> String? {
        if store == nil { startWorker() }
        await worker?.value
        if let text = pending[key] { return text.contains(where: { !$0.isWhitespace }) ? text : nil }
        return await store?.record(for: key)?.text
    }

    public func save(_ text: String, for key: DraftKey) {
        pending[key] = text
        if text.isEmpty { flush() }
        else { startWorker() }
    }

    public func clear(for key: DraftKey) {
        save("", for: key)
    }

    public func flush() {
        guard store != nil || !pending.isEmpty || worker != nil else { return }
        if lease == nil { lease = OfflineWriteLease("Moshi drafts") }
        startWorker()
    }

    func flushAndWait() async {
        flush()
        await worker?.value
    }

    private func startWorker() {
        guard worker == nil else { return }
        worker = Task {
            defer {
                worker = nil
                lease?.finish()
                lease = nil
            }
            do {
                // Keep edits, including clears, in memory if file protection
                // prevents opening the store. A later flush retries the open.
                if store == nil { store = try await DraftStore.openRecovering(fileURL: fileURL) }
                guard let store else { return }
                repeat {
                    let edits = pending
                    pending.removeAll()
                    for (key, text) in edits { await store.setText(text, for: key) }
                    if lease != nil || saveError != nil { try await store.flush() }
                    saveError = nil
                } while !pending.isEmpty
            } catch {
                saveError = "草稿尚未写入手机，请解锁设备或检查可用空间后重试。"
                Self.log.error("Could not save drafts. \(error.localizedDescription, privacy: .private)")
            }
        }
    }
}

import SwiftUI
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
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--ui-testing"), arguments.contains("--isolated-drafts") {
            return DraftPersistenceHelper(fileURL: FileManager.default.temporaryDirectory
                .appendingPathComponent("test-drafts-\(UUID().uuidString).json"))
        }
        #endif
        return DraftPersistenceHelper()
    }()
    private static let log = Logger(subsystem: "com.misterraindrop.moshi", category: "drafts")

    private(set) var saveError: String?
    @ObservationIgnored private let fileURL: URL
    @ObservationIgnored private var store: DraftStore?
    @ObservationIgnored private var pending: [DraftKey: DraftRecord] = [:]
    // A response can outlive its SwiftUI page. Edits from a replacement page
    // and imports must also invalidate the old page's right to clear the draft.
    @ObservationIgnored private var submissions: [DraftKey: String] = [:]
    @ObservationIgnored private var revisions: [DraftKey: UInt64] = [:]
    @ObservationIgnored private var importing: Set<DraftKey> = []
    @ObservationIgnored private var worker: Task<Void, Never>?
    @ObservationIgnored private var lease: OfflineWriteLease?

    init(fileURL: URL = DraftStore.defaultFileURL) {
        self.fileURL = fileURL
    }

    public func load(for key: DraftKey) async -> String? {
        await loadRecord(for: key)?.text
    }

    func legacyKeys(for key: DraftKey) async -> [DraftKey] {
        if store == nil { startWorker() }
        await worker?.value
        return await store?.legacyKeys(for: key) ?? []
    }

    func loadRecord(for key: DraftKey) async -> DraftRecord? {
        let key = key.persistenceKey
        if store == nil { startWorker() }
        await worker?.value
        if let edit = pending[key] { return edit.text.isEmpty && edit.images == nil ? nil : edit }
        return await store?.record(for: key)
    }

    func importShare(id: String, text: String, images: [DailyChatImage], for key: DraftKey) async throws {
        let key = key.persistenceKey
        guard importing.insert(key).inserted else { throw MacError.server("正在导入到这份草稿，请稍后重试。") }
        defer { importing.remove(key) }
        // Invalidate stale in-flight composer writes (e.g. async photo callbacks) immediately.
        revisions[key, default: 0] &+= 1
        submissions[key] = nil
        if store == nil { startWorker() }
        await worker?.value
        guard let store, saveError == nil else { throw MacError.server(saveError ?? "无法打开草稿。") }
        try Task.checkCancellation()
        try await store.importShare(id: id, text: text, images: images, for: key)
        revisions[key, default: 0] &+= 1
    }

    func isImporting(for key: DraftKey) -> Bool {
        importing.contains(key.persistenceKey)
    }

    /// Merges newly imported images onto the latest persisted draft record without clobbering
    /// concurrent edits or freshly imported share text/images.
    func appendImages(_ added: [DailyChatImage], for key: DraftKey, maxCount: Int = 8) async -> DraftRecord? {
        let key = key.persistenceKey
        guard !added.isEmpty else { return await loadRecord(for: key) }
        if store == nil { startWorker() }
        await worker?.value
        let current = await loadRecord(for: key)
        let existingImages = current?.images ?? []
        let remaining = max(0, maxCount - existingImages.count)
        let mergedImages = existingImages + added.prefix(remaining)
        let mergedText = current?.text ?? ""
        save(mergedText, for: key, images: mergedImages)
        return DraftRecord(text: mergedText, images: mergedImages, importedShareIDs: current?.importedShareIDs)
    }

    struct ChatSubmission: Equatable {
        let key: DraftKey
        let revision: UInt64
        let id = UUID().uuidString
    }

    func revision(for key: DraftKey) -> UInt64 { revisions[key.persistenceKey] ?? 0 }

    func beginChatSubmission(for key: DraftKey, revision: UInt64) -> ChatSubmission? {
        let key = key.persistenceKey
        guard submissions[key] == nil, !importing.contains(key), self.revision(for: key) == revision else { return nil }
        let receipt = ChatSubmission(key: key, revision: revision)
        submissions[key] = receipt.id
        return receipt
    }

    func finishChatSubmission(_ receipt: ChatSubmission, sent: Bool) -> Bool {
        guard submissions[receipt.key] == receipt.id else { return false }
        submissions[receipt.key] = nil
        guard sent, revision(for: receipt.key) == receipt.revision else { return false }
        clear(for: receipt.key)
        return true
    }

    func beginSubmission(_ submission: DailyChatSubmission) {
        let key = DraftKey.scoped(.daily, submission.scope).persistenceKey
        guard !importing.contains(key) else { return }
        submissions[key] = submission.messageID
    }

    func endSubmission(_ submission: DailyChatSubmission) {
        let key = DraftKey.scoped(.daily, submission.scope).persistenceKey
        if submissions[key] == submission.messageID { submissions[key] = nil }
    }

    func clearSubmittedDraft(_ submission: DailyChatSubmission) -> Bool {
        let key = DraftKey.scoped(.daily, submission.scope).persistenceKey
        guard submissions[key] == submission.messageID else { return false }
        clear(for: key)
        return true
    }

    public func save(_ text: String, for key: DraftKey, images: [DailyChatImage] = []) {
        let key = key.persistenceKey
        revisions[key, default: 0] &+= 1
        submissions[key] = nil
        pending[key] = DraftRecord(text: text, images: images)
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
                    for (key, edit) in edits { await store.setText(edit.text, for: key, images: edit.images ?? []) }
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

/// Old drafts are kept, but never bound or sent on the strength of just a session ID.
struct LegacyDraftRecovery: View {
    let keys: [DraftKey]
    let destination: DraftKey
    @Binding var text: String
    var images: [DailyChatImage] = []
    @State private var candidate: (key: DraftKey, text: String)?
    @State private var confirming = false

    var body: some View {
        VStack(spacing: 0) {
            if let candidate {
                Button("有一份未确认归属的草稿，查看并恢复") { confirming = true }
                    .font(.footnote)
                    .confirmationDialog("将草稿加入当前会话？", isPresented: $confirming, titleVisibility: .visible) {
                        Button("加入当前草稿") {
                            let drafts = DraftPersistenceHelper.shared
                            let before = drafts.revision(for: destination)
                            let source = drafts.revision(for: candidate.key)
                            let merged = text.isEmpty ? candidate.text : text + "\n\n" + candidate.text
                            text = merged
                            guard text == merged else { return }
                            self.candidate = nil
                            // Most bindings register the edit synchronously. A second save
                            // would invalidate that composer's newly recorded revision.
                            if drafts.revision(for: destination) == before {
                                drafts.save(merged, for: destination, images: images)
                            }
                            Task {
                                await drafts.flushAndWait()
                                if drafts.saveError == nil, await drafts.load(for: destination) == merged,
                                   await drafts.load(for: candidate.key) == candidate.text,
                                   drafts.revision(for: candidate.key) == source {
                                    drafts.clear(for: candidate.key)
                                }
                            }
                        }
                        Button("保留原草稿", role: .cancel) {}
                    } message: { Text(String(candidate.text.prefix(160))) }
            }
        }
        .task(id: destination) {
            candidate = nil
            let previous = await DraftPersistenceHelper.shared.legacyKeys(for: destination)
            for key in keys + previous where key.persistenceKey != destination.persistenceKey {
                if let value = await DraftPersistenceHelper.shared.load(for: key), !value.isEmpty, !Task.isCancelled {
                    candidate = (key, value)
                    break
                }
            }
        }
    }
}

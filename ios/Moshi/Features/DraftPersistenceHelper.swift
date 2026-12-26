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
    @ObservationIgnored private var importing: Set<DraftKey> = []
    @ObservationIgnored private var worker: Task<Void, Never>?
    @ObservationIgnored private var lease: OfflineWriteLease?

    init(fileURL: URL = DraftStore.defaultFileURL) {
        self.fileURL = fileURL
    }

    public func load(for key: DraftKey) async -> String? {
        await loadRecord(for: key)?.text
    }

    func loadRecord(for key: DraftKey) async -> DraftRecord? {
        if store == nil { startWorker() }
        await worker?.value
        if let edit = pending[key] { return edit.text.isEmpty && edit.images == nil ? nil : edit }
        return await store?.record(for: key)
    }

    func importShare(id: String, text: String, images: [DailyChatImage], for key: DraftKey) async throws {
        guard importing.insert(key).inserted else { throw MacError.server("正在导入到这份草稿，请稍后重试。") }
        defer { importing.remove(key) }
        submissions[key] = nil
        if store == nil { startWorker() }
        await worker?.value
        guard let store, saveError == nil else { throw MacError.server(saveError ?? "无法打开草稿。") }
        try Task.checkCancellation()
        try await store.importShare(id: id, text: text, images: images, for: key)
    }

    func beginSubmission(_ submission: DailyChatSubmission) {
        let key = DraftKey.scoped(.daily, submission.scope)
        guard !importing.contains(key) else { return }
        submissions[key] = submission.messageID
    }

    func endSubmission(_ submission: DailyChatSubmission) {
        let key = DraftKey.scoped(.daily, submission.scope)
        if submissions[key] == submission.messageID { submissions[key] = nil }
    }

    func clearSubmittedDraft(_ submission: DailyChatSubmission) -> Bool {
        let key = DraftKey.scoped(.daily, submission.scope)
        guard submissions[key] == submission.messageID else { return false }
        clear(for: key)
        return true
    }

    public func save(_ text: String, for key: DraftKey, images: [DailyChatImage] = []) {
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
                            text = text.isEmpty ? candidate.text : text + "\n\n" + candidate.text
                            self.candidate = nil
                            let drafts = DraftPersistenceHelper.shared
                            drafts.save(text, for: destination, images: images)
                            Task {
                                await drafts.flushAndWait()
                                if drafts.saveError == nil, await drafts.load(for: candidate.key) == candidate.text {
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
            for key in keys where key != destination {
                if let value = await DraftPersistenceHelper.shared.load(for: key), !value.isEmpty, !Task.isCancelled {
                    candidate = (key, value)
                    break
                }
            }
        }
    }
}

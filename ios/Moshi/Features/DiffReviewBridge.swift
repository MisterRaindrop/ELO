import Foundation
import Observation
import MoshiCore

public struct DiffReviewItem: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let filePath: String
    public let startLine: Int
    public let endLine: Int
    public let snippetLines: [String]
    public let comment: String
}

@Observable @MainActor public final class DiffReviewBridge {
    public static let shared = DiffReviewBridge()

    private struct Scope: Hashable {
        let sessionID: String?
        let hostID: String?
        let repository: String?
    }

    public private(set) var activeSessionID: String?
    public private(set) var activeHostID: String?
    public private(set) var activeRepository: String?
    public private(set) var annotations: [DiffReviewItem] = []
    /// A prompt ready to paste into a composer when the bound Agent cannot receive it.
    public private(set) var fallbackDraft: String?
    @ObservationIgnored private var scopedAnnotations: [Scope: [DiffReviewItem]] = [:]
    @ObservationIgnored private var scopedFallbackDrafts: [Scope: String] = [:]
    private var isSending = false

    public init() {}

    private var currentScope: Scope {
        Scope(sessionID: activeSessionID, hostID: activeHostID, repository: activeRepository)
    }

    public func bindSession(id: String?, hostID: String?, directory: String?) {
        let next = Scope(sessionID: id, hostID: hostID, repository: directory)
        let previous = currentScope
        guard next != previous else { return }
        if annotations.isEmpty { scopedAnnotations.removeValue(forKey: previous) }
        else { scopedAnnotations[previous] = annotations }
        if let fallbackDraft { scopedFallbackDrafts[previous] = fallbackDraft }
        else { scopedFallbackDrafts.removeValue(forKey: previous) }
        activeSessionID = id
        activeHostID = hostID
        activeRepository = directory
        annotations = scopedAnnotations[next] ?? []
        fallbackDraft = scopedFallbackDrafts[next]
    }

    public func addAnnotation(filePath: String, startLine: Int, endLine: Int, snippetLines: [String], comment: String) {
        let comment = comment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !comment.isEmpty else { return }
        annotations.append(DiffReviewItem(id: UUID(), filePath: filePath, startLine: startLine, endLine: endLine,
                                          snippetLines: snippetLines, comment: comment))
        scopedAnnotations[currentScope] = annotations
    }

    public func removeAnnotation(id: UUID) {
        annotations.removeAll { $0.id == id }
        if annotations.isEmpty { scopedAnnotations.removeValue(forKey: currentScope) }
        else { scopedAnnotations[currentScope] = annotations }
    }

    public func clear() {
        annotations.removeAll()
        fallbackDraft = nil
        scopedAnnotations.removeValue(forKey: currentScope)
        scopedFallbackDrafts.removeValue(forKey: currentScope)
    }

    public func formattedPrompt(repository: String? = nil) -> String {
        Self.format(annotations, repository: repository ?? activeRepository)
    }

    private nonisolated static func format(_ items: [DiffReviewItem], repository: String?) -> String {
        guard !items.isEmpty else { return "" }
        var prompt = "Please address the following diff review comments."
        if let repository, !repository.isEmpty { prompt += "\n\nRepository: \(repository)" }
        for item in items {
            prompt += "\n\n### \(item.filePath):\(item.startLine)"
            if item.startLine != item.endLine { prompt += "-\(item.endLine)" }
            prompt += "\n\n"
            prompt += item.comment
            if !item.snippetLines.isEmpty { prompt += "\n" }
            for line in item.snippetLines {
                prompt += "\n    "
                prompt += line
            }
        }
        return prompt
    }

    @concurrent private static func prepare(_ items: [DiffReviewItem], repository: String?) async -> (String, Set<UUID>) {
        (format(items, repository: repository), Set(items.lazy.map(\.id)))
    }

    /// Returns the prompt. When delivery is unavailable, the review stays queued and the prompt is available as a draft.
    @discardableResult public func sendToActiveSession(store: WorkspaceStore) async throws -> String {
        try Task.checkCancellation()
        guard !isSending else { throw MacError.server("正在发送审阅意见，请稍候。") }
        guard !annotations.isEmpty else { return "" }
        isSending = true
        defer { isSending = false }

        let repository = activeRepository
        let session = activeSessionID
        let host = activeHostID
        let connection = store.connectionGeneration
        let (prompt, sentIDs) = await Self.prepare(annotations, repository: repository)
        func validateReview() throws {
            try Task.checkCancellation()
            guard connection == store.connectionGeneration else { throw MacError.disconnected }
            guard activeSessionID == session, activeHostID == host, activeRepository == repository,
                  sentIDs.isSubset(of: annotations.lazy.map(\.id)) else { throw CancellationError() }
        }
        try validateReview()

        let chat = "mobile:session-chat"
        let send = "mobile:session-chat-send"
        guard let sessionID = session, let hostID = host,
              store.session(sessionID)?.hostID == hostID,
              let client = store.macClient, store.capabilities.contains(chat), store.capabilities.contains(send) else {
            fallbackDraft = prompt
            scopedFallbackDrafts[currentScope] = prompt
            return prompt
        }
        // This read can fail when the pane has no Agent. The draft remains usable in that case.
        let transcript = try? await store.command(chat, input: [
            "hostId": .string(hostID), "sessionId": .string(sessionID), "cursor": .string(#"{"positionOnly":true}"#)
        ])
        try validateReview()
        guard store.macClient === client else { throw MacError.disconnected }
        guard let transcript, transcript["available"].bool, transcript["state"].string == "idle",
              let identity = transcript["identity"].string, !identity.isEmpty,
              let sequence = transcript["sequence"].number else {
            fallbackDraft = prompt
            scopedFallbackDrafts[currentScope] = prompt
            return prompt
        }

        let receipt = try await store.command(send, input: [
            "hostId": .string(hostID), "sessionId": .string(sessionID), "identity": .string(identity),
            "sequence": .number(sequence), "text": .string(prompt)
        ])
        guard receipt["sent"].bool else { throw MacError.invalidResponse }
        annotations.removeAll { sentIDs.contains($0.id) }
        if annotations.isEmpty { scopedAnnotations.removeValue(forKey: currentScope) }
        else { scopedAnnotations[currentScope] = annotations }
        fallbackDraft = nil
        scopedFallbackDrafts.removeValue(forKey: currentScope)
        return prompt
    }
}

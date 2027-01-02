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
    // Only inactive scopes live here. Keeping a copy of the active array
    // would force every annotation edit to copy the entire review.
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
        if !annotations.isEmpty { scopedAnnotations[previous] = annotations }
        scopedFallbackDrafts[previous] = fallbackDraft
        activeSessionID = id
        activeHostID = hostID
        activeRepository = directory
        annotations = scopedAnnotations.removeValue(forKey: next) ?? []
        fallbackDraft = scopedFallbackDrafts.removeValue(forKey: next)
    }

    public func addAnnotation(filePath: String, startLine: Int, endLine: Int, snippetLines: [String], comment: String) {
        let comment = comment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !comment.isEmpty else { return }
        annotations.append(DiffReviewItem(id: UUID(), filePath: filePath, startLine: startLine, endLine: endLine,
                                          snippetLines: snippetLines, comment: comment))
    }

    public func removeAnnotation(id: UUID) {
        annotations.removeAll { $0.id == id }
    }

    public func clear() {
        annotations.removeAll()
        fallbackDraft = nil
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

        let scope = currentScope
        let connection = store.connectionGeneration
        let (prompt, sentIDs) = await Self.prepare(annotations, repository: scope.repository)
        func validateReview() throws {
            try Task.checkCancellation()
            guard connection == store.connectionGeneration else { throw MacError.disconnected }
            guard currentScope == scope,
                  sentIDs.isSubset(of: annotations.lazy.map(\.id)) else { throw CancellationError() }
        }
        try validateReview()

        let chat = "mobile:session-chat"
        let send = "mobile:session-chat-send"
        guard let sessionID = scope.sessionID, let hostID = scope.hostID,
              store.session(sessionID)?.hostID == hostID,
              let client = store.client(forSessionID: sessionID), store.supports(command: chat, forSessionID: sessionID),
              store.supports(command: send, forSessionID: sessionID) else {
            fallbackDraft = prompt
            return prompt
        }
        // This read can fail when the pane has no Agent. The draft remains usable in that case.
        let transcript = try? await store.command(chat, input: [
            "hostId": .string(hostID), "sessionId": .string(sessionID), "cursor": .string(#"{"positionOnly":true}"#)
        ])
        try validateReview()
        guard store.client(forSessionID: sessionID) === client else { throw MacError.disconnected }
        guard let transcript, transcript["available"].bool, transcript["state"].string == "idle",
              let identity = transcript["identity"].string, !identity.isEmpty,
              let sequence = transcript["sequence"].number else {
            fallbackDraft = prompt
            return prompt
        }

        let receipt = try await store.command(send, input: [
            "hostId": .string(hostID), "sessionId": .string(sessionID), "identity": .string(identity),
            "sequence": .number(sequence), "text": .string(prompt)
        ])
        guard receipt["sent"].bool else { throw MacError.invalidResponse }
        // A successful send belongs to its original repository even if the
        // user switched sessions while waiting for the receipt.
        if currentScope == scope {
            annotations.removeAll { sentIDs.contains($0.id) }
            fallbackDraft = nil
        } else {
            scopedAnnotations[scope]?.removeAll { sentIDs.contains($0.id) }
            if scopedAnnotations[scope]?.isEmpty == true { scopedAnnotations[scope] = nil }
            scopedFallbackDrafts[scope] = nil
        }
        return prompt
    }
}

import Foundation
import MoshiCore

struct KnowledgeEntryContent: Identifiable, Sendable {
    let entry: MobileKnowledgeEntry
    let markdownBody: String
    let showsSeparateSummary: Bool
    var id: String { entry.id }

    @concurrent static func prepare(_ entry: MobileKnowledgeEntry) async -> Self {
        let summary = entry.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = entry.body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return Self(entry: entry, markdownBody: body.isEmpty ? summary : body,
                    showsSeparateSummary: !summary.isEmpty && !body.isEmpty && summary != body)
    }
}

struct KnowledgeSearchState {
    struct Request: Equatable {
        let id = UUID()
        let query: String
        let drafts: Bool
        let scope: String
        let immediate: Bool
    }

    private(set) var request: Request?
    private(set) var results: [MobileKnowledgeEntry] = []
    private(set) var hasSearched = false
    private(set) var error: String?
    var isSearching: Bool { request != nil }

    mutating func schedule(query: String, drafts: Bool, scope: String, immediate: Bool) {
        guard !query.isEmpty else {
            self = Self()
            return
        }
        // A quick term also triggers the search field's change notification.
        if let request, request.query == query, request.drafts == drafts, request.scope == scope,
           request.immediate || !immediate { return }
        request = Request(query: query, drafts: drafts, scope: scope, immediate: immediate)
        error = nil
    }

    mutating func complete(_ completed: Request, entries: [MobileKnowledgeEntry]) {
        guard request == completed else { return }
        request = nil
        results = entries
        hasSearched = true
    }

    mutating func fail(_ failed: Request, error: Error) {
        guard request == failed else { return }
        request = nil
        if !(error is CancellationError) { self.error = error.localizedDescription }
    }

    mutating func removeDraft(_ id: String) {
        request = nil
        results.removeAll { $0.id == id || $0.id == "draft:\(id)" }
    }
}

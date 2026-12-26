import CoreSpotlight
import Foundation
import MoshiCore
import OSLog
import UniformTypeIdentifiers

typealias Workspace = DerivedWorktree

enum MoshiSpotlightIndexer {
    static let domainIdentifier = "com.misterraindrop.moshi.sessions"
    private static let identifierPrefix = "moshi-session:"
    private static let indexedIdentifiersKey = "moshi.spotlight.indexedSessionIdentifiers"
    private static let log = Logger(subsystem: "com.misterraindrop.moshi", category: "SpotlightIndexer")

    private static let writer = Writer()

    static func searchableItems(for sessions: [AgentSession], workspaces: [Workspace]) -> [CSSearchableItem] {
        entries(for: sessions, workspaces: workspaces).map { $0.searchableItem() }
    }

    @MainActor static func index(sessions: [AgentSession], topology: WorkspaceTopology,
                                 isCurrent: () -> Bool) async {
        guard CSSearchableIndex.isIndexingAvailable() else { return }
        let next = await Task.detached(priority: .utility) {
            let workspaces = Array(topology.worktreesByID.values)
            return Dictionary(uniqueKeysWithValues: entries(for: sessions, workspaces: workspaces).map {
                ($0.identifier, $0)
            })
        }.value
        guard isCurrent() else { return }
        await writer.enqueue(next)
    }

    static func sessionID(from userActivity: NSUserActivity) -> String? {
        guard userActivity.activityType == CSSearchableItemActionType,
              let identifier = userActivity.userInfo?[CSSearchableItemActivityIdentifier] as? String,
              identifier.hasPrefix(identifierPrefix) else { return nil }
        let id = identifier.dropFirst(identifierPrefix.count)
        return id.isEmpty ? nil : String(id)
    }

    private struct Entry: Equatable, Sendable {
        let identifier: String
        let title: String
        let detail: String?
        let keywords: [String]

        func searchableItem() -> CSSearchableItem {
            let attributes = CSSearchableItemAttributeSet(contentType: .item)
            attributes.title = title
            attributes.displayName = title
            attributes.contentDescription = detail
            attributes.keywords = keywords
            let item = CSSearchableItem(uniqueIdentifier: identifier, domainIdentifier: domainIdentifier, attributeSet: attributes)
            item.expirationDate = .distantFuture
            return item
        }
    }

    private static func entries(for sessions: [AgentSession], workspaces: [Workspace]) -> [Entry] {
        var paths: [String: [String: Workspace]] = [:]
        for workspace in workspaces {
            guard let path = normalized(workspace.path) else { continue }
            if let existing = paths[workspace.hostID]?[path], existing.id < workspace.id { continue }
            paths[workspace.hostID, default: [:]][path] = workspace
        }
        var seen: Set<String> = []
        return sessions.compactMap { session in
            guard !session.id.isEmpty, seen.insert(session.id).inserted else { return nil }
            let workspace = matchingWorkspace(for: session, in: paths[session.hostID] ?? [:])
            let context = [workspace?.projectName, workspace?.name].compactMap { $0 }.filter { !$0.isEmpty }
            let keywords = context + [workspace?.branch, session.agentType].compactMap { $0 }.filter { !$0.isEmpty }
            return Entry(
                identifier: identifierPrefix + session.id,
                title: session.name.isEmpty ? session.id : session.name,
                detail: context.isEmpty ? nil : context.joined(separator: " / "),
                keywords: Set(keywords).sorted()
            )
        }
    }

    private static func normalized(_ path: String) -> String? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return nil }
        return "/" + trimmed.split(separator: "/").joined(separator: "/")
    }

    private static func matchingWorkspace(for session: AgentSession, in paths: [String: Workspace]) -> Workspace? {
        guard var path = normalized(session.directory) else { return nil }
        while path != "/" {
            if let match = paths[path] { return match }
            guard let slash = path.lastIndex(of: "/"), slash != path.startIndex else { break }
            path.removeSubrange(slash...)
        }
        return paths["/"]
    }

    // Keep diffing, item allocation and persistence off MainActor. A system
    // write can suspend, so hold one replacement rather than queueing bursts.
    private actor Writer {
        private var pending: [String: Entry]?
        private var worker: Task<Void, Never>?
        private var indexed: [String: Entry] = [:]
        private lazy var knownIdentifiers = Set(UserDefaults.standard.stringArray(forKey: indexedIdentifiersKey) ?? [])

        func enqueue(_ next: [String: Entry]) {
            guard next != pending else { return }
            if worker == nil, next == indexed, knownIdentifiers == Set(next.keys) { return }
            pending = next
            guard worker == nil else { return }
            worker = Task(priority: .utility) {
                while let snapshot = pending {
                    pending = nil
                    await publish(snapshot)
                }
                worker = nil
            }
        }

        private func publish(_ snapshot: [String: Entry]) async {
            let removed = knownIdentifiers.subtracting(snapshot.keys)
            let changes = snapshot.values.filter { indexed[$0.identifier] != $0 }
            guard !removed.isEmpty || !changes.isEmpty else { return }
            let index = CSSearchableIndex.default()
            do {
                if !removed.isEmpty {
                    try await index.deleteSearchableItems(withIdentifiers: Array(removed))
                    knownIdentifiers.subtract(removed)
                    for identifier in removed { indexed.removeValue(forKey: identifier) }
                }
                // Remember attempted IDs so the next launch can also remove partially indexed items.
                knownIdentifiers.formUnion(changes.map(\.identifier))
                UserDefaults.standard.set(knownIdentifiers.sorted(), forKey: indexedIdentifiersKey)
                if !changes.isEmpty {
                    for entry in changes { indexed.removeValue(forKey: entry.identifier) }
                    try await index.indexSearchableItems(changes.map { $0.searchableItem() })
                }
                indexed = snapshot
            } catch {
                log.error("Could not update the Spotlight session index.")
            }
        }
    }
}

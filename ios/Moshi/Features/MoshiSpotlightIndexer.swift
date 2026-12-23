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

    @MainActor private static var pending: [String: Entry]?
    @MainActor private static var worker: Task<Void, Never>?
    @MainActor private static var indexed: [String: Entry] = [:]
    @MainActor private static var knownIdentifiers = Set(
        UserDefaults.standard.stringArray(forKey: indexedIdentifiersKey) ?? []
    )

    static func searchableItems(for sessions: [AgentSession], workspaces: [Workspace]) -> [CSSearchableItem] {
        entries(for: sessions, workspaces: workspaces).map { $0.searchableItem() }
    }

    static func index(sessions: [AgentSession], workspaces: [Workspace]) {
        guard CSSearchableIndex.isIndexingAvailable() else { return }
        let next = Dictionary(uniqueKeysWithValues: entries(for: sessions, workspaces: workspaces).map {
            ($0.identifier, $0)
        })
        DispatchQueue.main.async { scheduleIndex(next) }
    }

    @MainActor
    private static func scheduleIndex(_ next: [String: Entry]) {
        guard next != pending else { return }
        if worker == nil, next == indexed, knownIdentifiers == Set(next.keys) { return }
        pending = next
        guard worker == nil else { return }

        worker = Task {
            while pending != nil {
                // Coalesce rapid snapshots and serialize writes to the system index.
                try? await Task.sleep(for: .milliseconds(400))
                guard let snapshot = pending else { break }
                pending = nil
                await publish(snapshot)
            }
            worker = nil
        }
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
        let workspacesByHost = Dictionary(grouping: workspaces, by: \.hostID)
        var seen: Set<String> = []
        return sessions.compactMap { session in
            guard !session.id.isEmpty, seen.insert(session.id).inserted else { return nil }
            let workspace = matchingWorkspace(for: session, in: workspacesByHost[session.hostID] ?? [])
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

    private static func matchingWorkspace(for session: AgentSession, in workspaces: [Workspace]) -> Workspace? {
        let directory = session.directory.trimmingCharacters(in: .whitespacesAndNewlines)
        guard directory.hasPrefix("/") else { return nil }
        let components = directory.split(separator: "/")
        var match: Workspace?
        var depth = -1
        for workspace in workspaces {
            let path = workspace.path.trimmingCharacters(in: .whitespacesAndNewlines)
            guard path.hasPrefix("/") else { continue }
            let scope = path.split(separator: "/")
            guard scope.count > depth, components.starts(with: scope) else { continue }
            match = workspace
            depth = scope.count
        }
        return match
    }

    @MainActor
    private static func publish(_ snapshot: [String: Entry]) async {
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

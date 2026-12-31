import Foundation
import MoshiCore
import Observation

@Observable @MainActor final class SidebarPreferencesStore {
    private enum Key {
        static let groupBy = "elo.minimal.sidebar.groupBy"
        static let sortBy = "elo.minimal.sidebar.sortBy"
        static let hideIdle = "elo.minimal.sidebar.hideIdle"
        static let collapsedGroupIDs = "elo.minimal.sidebar.collapsedGroupIDs"
    }

    private let defaults: UserDefaults

    var groupBy: SidebarGroupBy {
        didSet {
            guard groupBy != oldValue else { return }
            defaults.set(groupBy.rawValue, forKey: Key.groupBy)
            collapsedGroupIDs.removeAll()
        }
    }

    var sortBy: SidebarSortBy {
        didSet { defaults.set(sortBy.rawValue, forKey: Key.sortBy) }
    }

    var hideIdle: Bool {
        didSet { defaults.set(hideIdle, forKey: Key.hideIdle) }
    }

    var collapsedGroupIDs: Set<String> {
        didSet { defaults.set(collapsedGroupIDs.sorted(), forKey: Key.collapsedGroupIDs) }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        groupBy = defaults.string(forKey: Key.groupBy).flatMap(SidebarGroupBy.init(rawValue:)) ?? .project
        sortBy = defaults.string(forKey: Key.sortBy).flatMap(SidebarSortBy.init(rawValue:)) ?? .recent
        hideIdle = defaults.bool(forKey: Key.hideIdle)
        collapsedGroupIDs = Set(defaults.stringArray(forKey: Key.collapsedGroupIDs) ?? [])
    }

    func isCollapsed(_ groupID: String) -> Bool {
        collapsedGroupIDs.contains(groupID)
    }

    func toggleCollapsed(_ groupID: String) {
        collapsedGroupIDs.formSymmetricDifference([groupID])
    }

    func areAllCollapsed(in groups: [SidebarGroupModel]) -> Bool {
        groups.allSatisfy { isCollapsed($0.id) }
    }

    func setAllCollapsed(_ collapse: Bool, in groups: [SidebarGroupModel]) {
        if collapse {
            collapsedGroupIDs.formUnion(groups.map(\.id))
        } else {
            collapsedGroupIDs.removeAll()
        }
    }

    func setGroupBy(_ next: SidebarGroupBy) {
        groupBy = next
    }
}

enum SidebarGroupingEngine {
    static func hostKind(for host: MoshiCore.Host?, hostID: String, macName: String) -> WorkHostKind {
        if let local = host?.isLocal {
            if local { return .local }
            if host?.uplinkHostID != nil { return .ssh }
            return host?.environmentKind == "cloud" ? .cloud : .ssh
        }
        let id = hostID.lowercased()
        let name = host?.name.lowercased() ?? ""
        let address = host?.address.lowercased() ?? ""
        let localPrefixes = ["macbook", "imac", "mac mini", "mac studio", "mac pro", "此计算机"]
        if ["mac", "local", "localhost"].contains(id)
            || ["localhost", "127.0.0.1", "::1"].contains(address)
            || (!name.isEmpty && name == macName.lowercased())
            || localPrefixes.contains(where: { name.hasPrefix($0) }) {
            return .local
        }

        let cloudHints = ["cloud", "云端", "sandbox", "vm"]
        if cloudHints.contains(where: { id.contains($0) || name.contains($0) || address.contains($0) }) {
            return .cloud
        }
        return .ssh
    }

    static func hostShortLabel(for host: MoshiCore.Host?, hostID: String, kind: WorkHostKind) -> String {
        switch kind {
        case .local: return kind.shortDefaultLabel
        case .cloud:
            guard let name = host?.name, !name.isEmpty else { return kind.shortDefaultLabel }
            return name
        case .ssh: return host?.name ?? hostID
        }
    }

    static func isWorktreeSession(_ resolved: ResolvedSession) -> Bool {
        guard let worktree = resolved.worktree else { return false }
        if worktree.path.contains("/worktrees/") || worktree.path.contains("/.worktrees/")
            || (resolved.project?.worktrees.count ?? 0) > 1 {
            return true
        }

        // WorkspaceTopology gives ordinary directories a synthetic main branch.
        let branch = worktree.branch.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !branch.isEmpty, branch != "未上报" else { return false }
        return resolved.isManualLink || branch != "main" || worktree.name != "主工作区"
    }

    static func buildGroups(
        topology: WorkspaceTopology, macName: String, groupBy: SidebarGroupBy,
        sortBy: SidebarSortBy, hideIdle: Bool, archivedIDs: Set<String> = [],
        titleOverrides: [String: String] = [:]
    ) -> [SidebarGroupModel] {
        let rows = topology.sessions.compactMap { resolved -> SidebarSessionRowItem? in
            guard !archivedIDs.contains(resolved.id), !hideIdle || isActive(resolved.column) else { return nil }
            return row(for: resolved, macName: macName, titleOverrides: titleOverrides)
        }.sorted { left, right in
            if sortBy == .recent {
                let leftRank = priority(left.column)
                let rightRank = priority(right.column)
                if leftRank != rightRank { return leftRank < rightRank }
                if left.lastActiveAt != right.lastActiveAt { return left.lastActiveAt > right.lastActiveAt }
            }
            let order = left.title.localizedCaseInsensitiveCompare(right.title)
            return order == .orderedSame ? left.id < right.id : order == .orderedAscending
        }

        // The first sorted row in each group determines its position in the drawer.
        var headers: [(id: String, title: String)] = []
        var groups: [String: [SidebarSessionRowItem]] = [:]
        for item in rows {
            let header: (id: String, title: String) = switch groupBy {
            case .project: ("\(item.projectName)@\(item.hostID)", item.projectName)
            case .host: ("host:\(item.hostID)", item.hostKind == .local ? "此计算机" : item.hostLabel)
            case .status:
                switch item.column {
                case .waiting, .running: ("status:active", "进行中")
                case .failed, .unavailable: ("status:exceptions", "异常")
                case .paused, .done: ("status:idle", "已暂停 / 空闲 / 已完成")
                }
            }
            if groups[header.id] == nil { headers.append(header) }
            groups[header.id, default: []].append(item)
        }

        return headers.map { header in
            let items = groups[header.id] ?? []
            let hostItem = groupBy == .status ? nil : items.first
            return SidebarGroupModel(
                id: header.id, title: header.title, hostKind: hostItem?.hostKind, hostLabel: hostItem?.hostLabel ?? "",
                items: items, hasWaiting: items.contains { $0.column == .waiting },
                hasRunning: items.contains { $0.column == .running }
            )
        }
    }

    static func partitionDailyChats(_ chats: [DailyChatSummary]) -> (pinned: [DailyChatSummary], recent: [DailyChatSummary]) {
        var pinned: [DailyChatSummary] = []
        var recent: [DailyChatSummary] = []
        for chat in chats {
            if chat.pinned { pinned.append(chat) }
            else { recent.append(chat) }
        }
        return (pinned, recent)
    }

    private static func row(
        for resolved: ResolvedSession,
        macName: String,
        titleOverrides: [String: String]
    ) -> SidebarSessionRowItem {
        let session = resolved.session
        let kind = hostKind(for: resolved.host, hostID: session.hostID, macName: macName)
        let worktreeName = resolved.worktree?.name ?? ""
        let projectName = resolved.project?.name ?? resolved.worktree?.projectName
            ?? (resolved.originalDirectory as NSString).lastPathComponent
        let resolvedTitle = SessionTitleStore.resolveTitle(
            session: session,
            cachedTitle: titleOverrides[session.id]
        )
        return SidebarSessionRowItem(
            id: session.id, title: resolvedTitle,
            worktreeLabel: worktreeName.isEmpty ? resolvedTitle : worktreeName,
            projectName: ["", "/", "~", ".", ".."].contains(projectName) ? "未分组" : projectName,
            hostID: session.hostID,
            hostLabel: hostShortLabel(for: resolved.host, hostID: session.hostID, kind: kind),
            hostKind: kind, isWorktree: isWorktreeSession(resolved), column: resolved.column,
            lastActiveAt: session.activityDate ?? .distantPast
        )
    }

    private static func isActive(_ column: SessionBoardColumn) -> Bool {
        column == .waiting || column == .running
    }

    private static func priority(_ column: SessionBoardColumn) -> Int {
        switch column {
        case .waiting: 0
        case .running: 1
        case .failed, .unavailable: 2
        case .paused, .done: 3
        }
    }
}

/// Resolves and caches concise semantic session titles on iOS.
///
/// Explicit overrides and host titles take priority. Inbox summaries and lazy preview/chat
/// results fill the session and conversation indexes for hosts without a semantic title.
@Observable @MainActor
final class SessionTitleStore {
    static let shared = SessionTitleStore()

    private static let cacheKey = "elo.sessionTitleCache.v1"
    private static let conversationCacheKey = "elo.conversationTitleCache.v1"
    private static let maxCachedEntries = 300
    private static let retryCooldownSeconds: TimeInterval = 45
    private static let maxConcurrentFetches = 4

    private struct Titles: Equatable {
        var sessions: [String: String] = [:]
        var conversations: [String: String] = [:]

        mutating func set(_ title: String?, id: String, key: String?) {
            sessions[id] = title
            if let key { conversations[key] = title }
        }
    }
    private var titles = Titles()
    var titlesBySessionID: [String: String] { titles.sessions }
    var titlesByConversationKey: [String: String] { titles.conversations }
    private(set) var revision: UInt64 = 0

    @ObservationIgnored private var activeConnectionGeneration: UUID?
    @ObservationIgnored private var activeMacKey: String = ""
    @ObservationIgnored private var sessionsRevision: UInt64?
    @ObservationIgnored private var conversationKeysByID: [String: String] = [:]
    @ObservationIgnored private var renaming: Set<String> = []
    @ObservationIgnored private var inboxSessionIDs: Set<String> = []
    @ObservationIgnored private var inFlight: Set<String> = []
    @ObservationIgnored private var failedAt: [String: Date] = [:]
    @ObservationIgnored private var defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    static func resolveTitle(session: TerminalSession, override: String? = nil) -> String {
        shared.resolvedTitle(for: session, override: override)
    }

    nonisolated static func resolveTitle(
        session: TerminalSession,
        override: String? = nil,
        cachedTitle: String?,
        conversationTitle: String? = nil
    ) -> String {
        for candidate in [override, session.title, cachedTitle, conversationTitle] {
            if let cleaned = cleanTitle(candidate, agentSessionID: session.agentSessionID) {
                return cleaned
            }
        }
        return session.name
    }

    func resolvedTitle(for session: TerminalSession, override: String? = nil) -> String {
        Self.resolveTitle(session: session, override: override, cachedTitle: titlesBySessionID[session.id],
                          conversationTitle: session.conversationKey.flatMap { titlesByConversationKey[$0] })
    }

    func ingestInbox(_ snapshot: MobileInboxSnapshot?, store: WorkspaceStore? = nil) {
        if let store { syncConnectionIfNeeded(store) }
        guard let snapshot, !snapshot.isFallback else { return }
        var next = titles
        for item in snapshot.items {
            guard let sessionID = item.sessionId, !sessionID.isEmpty, !renaming.contains(sessionID) else { continue }
            let session = store?.session(sessionID)
            guard let summary = Self.cleanTitle(item.summaryTitle, agentSessionID: session?.agentSessionID) else { continue }
            inboxSessionIDs.insert(sessionID)
            failedAt.removeValue(forKey: sessionID)
            // A delayed inbox poll must not undo a custom title pushed by the host.
            let title = Self.cleanTitle(session?.title, agentSessionID: session?.agentSessionID) ?? summary
            next.set(title, id: sessionID, key: session?.conversationKey)
        }
        update(next, store: store)
    }

    func syncConnectionIfNeeded(_ store: WorkspaceStore) {
        let macKey = store.workspaceCacheKey
        let changed = activeConnectionGeneration != store.connectionGeneration || activeMacKey != macKey
        guard changed || sessionsRevision != store.sessionsRevision else { return }
        sessionsRevision = store.sessionsRevision
        var next = titles
        if changed {
            activeConnectionGeneration = store.connectionGeneration
            activeMacKey = macKey
            conversationKeysByID.removeAll()
            inboxSessionIDs.removeAll()
            renaming.removeAll()
            inFlight.removeAll()
            failedAt.removeAll()
            next = Titles(sessions: loadCache(Self.cacheKey), conversations: loadCache(Self.conversationCacheKey))
        }
        // Materialize the alias for background projections, which take an immutable session-ID map.
        for session in store.sessions where !renaming.contains(session.id) {
            let key = session.conversationKey
            if let oldKey = conversationKeysByID[session.id], let key, key != oldKey {
                next.sessions[session.id] = nil
                inboxSessionIDs.remove(session.id)
            }
            if let key { conversationKeysByID[session.id] = key }
            if let title = Self.cleanTitle(session.title, agentSessionID: session.agentSessionID)
                ?? key.flatMap({ next.conversations[$0] })
                ?? Self.cleanTitle(next.sessions[session.id], agentSessionID: session.agentSessionID) {
                next.set(title, id: session.id, key: key)
            }
        }
        update(next, store: store)
    }

    func rename(_ session: TerminalSession, title: String?, store: WorkspaceStore) async throws {
        syncConnectionIfNeeded(store)
        let generation = store.connectionGeneration
        guard renaming.insert(session.id).inserted else { return }
        defer { if generation == activeConnectionGeneration { renaming.remove(session.id) } }
        let result = try await store.setSessionTitle(sessionID: session.id, hostID: session.hostID, title: title)
        guard generation == store.connectionGeneration, generation == activeConnectionGeneration else { return }
        var next = titles
        let resolved = Self.cleanTitle(result ?? store.session(session.id)?.semanticTitle)
        next.set(resolved, id: session.id, key: session.conversationKey)
        if let key = session.conversationKey {
            for (id, alias) in conversationKeysByID where alias == key { next.sessions[id] = resolved }
        }
        update(next, store: store)
        if store.isFederated, let uid = store.host(session.hostID)?.uplinkHostID {
            store.refreshFederatedHost(uid)
        } else if store.capabilities.contains("mobile:inbox") {
            await WorkInboxStore.shared.refresh(store: store, silent: true)
        }
    }

    func prefetch(sessions: [ResolvedSession], store: WorkspaceStore, inboxSnapshot: MobileInboxSnapshot? = nil) async {
        ingestInbox(inboxSnapshot ?? WorkInboxStore.shared.activeSnapshot(for: store), store: store)

        guard store.isRemote else { return }
        let canPreview = store.capabilities.contains("mobile:activity-preview")
        let canChat = store.capabilities.contains("mobile:session-chat")
        guard canPreview || canChat else { return }

        let now = Date()
        let generation = store.connectionGeneration
        let candidates = sessions.filter { resolved in
            let session = resolved.session
            guard session.kind == .tmux, resolved.host?.online != false else { return false }
            if session.semanticTitle != nil || renaming.contains(session.id) { return false }
            if Self.cleanTitle(titlesBySessionID[session.id], agentSessionID: session.agentSessionID) != nil { return false }
            if let key = session.conversationKey, titlesByConversationKey[key] != nil { return false }
            if inFlight.contains(session.id) { return false }
            if let lastFail = failedAt[session.id], now.timeIntervalSince(lastFail) < Self.retryCooldownSeconds {
                return false
            }
            return true
        }
        guard !candidates.isEmpty else { return }

        var nextIndex = 0
        let workerCount = min(Self.maxConcurrentFetches, candidates.count)
        var workers: [Task<Void, Never>] = []
        workers.reserveCapacity(workerCount)
        for _ in 0..<workerCount {
            let worker = Task { @MainActor in
                while !Task.isCancelled, nextIndex < candidates.count,
                      store.connectionGeneration == generation {
                    let target = candidates[nextIndex]
                    nextIndex += 1
                    guard !self.inFlight.contains(target.id) else { continue }
                    self.inFlight.insert(target.id)
                    guard let client = store.client(forSessionID: target.id) else {
                        self.inFlight.remove(target.id)
                        continue
                    }
                    await self.fetchOne(
                        resolved: target, store: store, client: client,
                        generation: generation,
                        canPreview: store.supports(command: "mobile:activity-preview", forSessionID: target.id),
                        canChat: store.supports(command: "mobile:session-chat", forSessionID: target.id)
                    )
                }
            }
            workers.append(worker)
        }
        let activeWorkers = workers
        await withTaskCancellationHandler {
            for worker in activeWorkers { await worker.value }
        } onCancel: {
            for worker in activeWorkers { worker.cancel() }
        }
    }

    private func fetchOne(
        resolved: ResolvedSession,
        store: WorkspaceStore,
        client: MacClient,
        generation: UUID,
        canPreview: Bool,
        canChat: Bool
    ) async {
        let session = resolved.session
        defer { inFlight.remove(session.id) }

        var resolvedTitle: String?
        if canPreview {
            if let preview = try? await store.activityPreview(
                hostID: session.hostID,
                sessionID: session.id,
                eventID: nil,
                useAiSummary: false
            ), preview.available {
                resolvedTitle = Self.cleanTitle(preview.title)
            }
        }

        if resolvedTitle == nil, canChat, !Task.isCancelled,
           store.client(forSessionID: session.id) === client, store.connectionGeneration == generation {
            let cursor = #"{"tail":16384,"head":32768}"#
            if let page = try? await store.command("mobile:session-chat", input: [
                "hostId": .string(session.hostID),
                "sessionId": .string(session.id),
                "cursor": .string(cursor),
            ]), page["available"].bool {
                resolvedTitle = Self.cleanTitle(page["nativeTitle"].string)
                    ?? Self.extractTitle(fromEvents: page["headEvents"].array)
                    ?? Self.extractTitle(fromEvents: page["events"].array)
            }
        }

        guard !Task.isCancelled, store.client(forSessionID: session.id) === client, store.connectionGeneration == generation else { return }
        // Never let a slower fallback fetch overwrite a fresher snapshot, rename or inbox title.
        guard !inboxSessionIDs.contains(session.id), !renaming.contains(session.id),
              let current = store.session(session.id), current.conversationKey == session.conversationKey,
              current.semanticTitle == nil else { return }
        if let resolvedTitle {
            failedAt.removeValue(forKey: session.id)
            var next = titles
            next.set(resolvedTitle, id: session.id, key: session.conversationKey)
            update(next, store: store)
        } else {
            failedAt[session.id] = Date()
        }
    }

    nonisolated static func cleanTitle(_ raw: String?, agentSessionID: String? = nil) -> String? {
        guard let raw else { return nil }
        let sanitized = raw
            .replacingOccurrences(of: #"[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]"#, with: " ", options: .regularExpression)
        guard let collapsed = TerminalSession.semanticTitle(sanitized, agentSessionID: agentSessionID) else { return nil }
        return clip(collapsed, max: 48)
    }

    /// Mirrors desktop `extractActivityTitle` for Turn-1 or legacy sessions lacking a native/preview title.
    nonisolated static func extractTitle(fromEvents events: [JSONValue]) -> String? {
        var fallback: String?
        for item in events {
            guard item["kind"].string == "user", let raw = item["text"].string else { continue }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("<environment_context>") || trimmed.hasPrefix("<user_instructions>")
                || trimmed.hasPrefix("<permissions instructions>") || trimmed.hasPrefix("# AGENTS.md instructions for ") {
                continue
            }
            let withoutCode = raw.replacingOccurrences(of: #"```[\s\S]*?```"#, with: "\n", options: .regularExpression)
            for rawLine in withoutCode.components(separatedBy: .newlines) {
                let stripped = stripNoise(rawLine)
                guard stripped.count >= 2 else { continue }
                let cleaned = stripLeadingFiller(stripped)
                    .trimmingCharacters(in: CharacterSet(charactersIn: "。！？.!?:： \t"))
                guard !cleaned.isEmpty else { continue }
                if isSimpleAckOrSlash(cleaned) {
                    if fallback == nil { fallback = clip(cleaned, max: 36) }
                    continue
                }
                let firstSentence = firstSentence(of: cleaned)
                return clip(firstSentence, max: 36)
            }
        }
        return fallback
    }

    nonisolated private static func stripNoise(_ raw: String) -> String {
        var text = raw
        text = text.replacingOccurrences(of: #"`([^`\n]+)`"#, with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: #"!\[[^\]]*\]\([^)]*\)"#, with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        text = text.replacingOccurrences(of: #"<[^>]+>"#, with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"^[#>*\-\s]+"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"[*_~]+"#, with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: #"['"]?(?:/[^\s'"]*moshi-hub-images[^\s'"]*|/[^\s'"]+\.(?:png|jpe?g|gif|webp))['"]?"#, with: " ", options: [.regularExpression, .caseInsensitive])
        text = text.replacingOccurrences(of: #"(?:/[A-Za-z0-9._-]+){3,}(?:\.[A-Za-z0-9]+)?"#, with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: #"https?://\S+"#, with: " ", options: [.regularExpression, .caseInsensitive])
        return text.split(whereSeparator: \.isWhitespace).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    nonisolated private static func stripLeadingFiller(_ text: String) -> String {
        var result = text
        result = result.replacingOccurrences(
            of: #"^(?:(?:请|麻烦|可以|能不能|帮我|帮忙|你可以看|你看下?|看下|看一下|首先|先|再|然后|现在|继续|请问)[，,：:\s]*)+"#,
            with: "",
            options: .regularExpression
        )
        result = result.replacingOccurrences(
            of: #"^(?:(?:please|can you|could you|help me|let'?s)\s+)+"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    nonisolated private static func isSimpleAckOrSlash(_ text: String) -> Bool {
        if text.range(of: #"^(?:继续|好的?|行|嗯|收到|明白|可以|ok(?:ay)?|yes|sure|go ahead|continue|done|thanks?)[。！!.?？\s]*$"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return true
        }
        return text.range(of: #"^/[a-z][a-z0-9_-]*(?:\s+\S{1,40})?$"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    nonisolated private static func firstSentence(of text: String) -> String {
        if let range = text.range(of: #"[。！？\n]|(?:\.\s)"#, options: .regularExpression) {
            let head = String(text[..<range.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !head.isEmpty { return head }
        }
        return text
    }

    nonisolated private static func clip(_ text: String, max: Int) -> String {
        guard text.count > max else { return text }
        let prefix = String(text.prefix(max - 1)).trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(prefix)…"
    }

    private func loadCache(_ key: String) -> [String: String] {
        guard !activeMacKey.isEmpty, let stored = defaults.dictionary(forKey: key) as? [String: [String: String]] else {
            return [:]
        }
        return stored[activeMacKey] ?? [:]
    }

    private func update(_ next: Titles, store: WorkspaceStore?) {
        guard next != titles else { return }
        titles = next
        revision &+= 1
        store?.cacheSessionTitles(next.sessions)
        guard !activeMacKey.isEmpty else { return }
        for (key, values) in [(Self.cacheKey, next.sessions), (Self.conversationCacheKey, next.conversations)] {
            var stored = defaults.dictionary(forKey: key) as? [String: [String: String]] ?? [:]
            stored[activeMacKey] = Dictionary(uniqueKeysWithValues: values.prefix(Self.maxCachedEntries).map { ($0.key, $0.value) })
            defaults.set(stored, forKey: key)
        }
    }
}

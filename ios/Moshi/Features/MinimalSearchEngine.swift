import Foundation
import MoshiCore
import Observation
import SwiftUI

enum MinimalSearchHighlighter {
    static func highlighted(_ text: String, query: String) -> AttributedString {
        var result = AttributedString(text)
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !term.isEmpty else { return result }

        var start = result.startIndex
        while let match = result[start...].range(of: term, options: .caseInsensitive), !match.isEmpty {
            result[match].swiftUI.font = .system(size: 14.5, weight: .bold)
            result[match].swiftUI.underlineStyle = .single
            start = match.upperBound
        }
        return result
    }
}

@Observable @MainActor final class MinimalSearchModel {
    var query: String = "" {
        didSet {
            if let remoteKey, remoteKey.term != query.trimmingCharacters(in: .whitespacesAndNewlines) {
                clearRemoteSearch()
            }
        }
    }
    var scope: MinimalSearchScope = .all {
        // All and Worktree share the same transcript search.
        didSet { if scope == .bot { clearRemoteSearch() } }
    }
    private(set) var items: [MinimalSearchItem] = []
    private(set) var isSearchingRemote = false

    @ObservationIgnored private var remoteHits: [GlobalSearchHit] = []
    @ObservationIgnored private var remoteKey: CommandPaletteResults.Key?
    @ObservationIgnored private var requestID: UUID?
    @ObservationIgnored private var latestBotSnapshot: JSONValue = [:]

    func reset(for world: AppWorld) {
        query = ""
        scope = .all
        items = []
        latestBotSnapshot = [:]
        clearRemoteSearch()
    }

    private func clearRemoteSearch() {
        requestID = nil
        remoteKey = nil
        remoteHits = []
        isSearchingRemote = false
    }

    private func workSearchKey(_ store: WorkspaceStore) -> CommandPaletteResults.Key? {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard scope != .bot, !term.isEmpty, term.utf16.count <= 200, !term.contains("\0"),
              GlobalSearchClient.isSupported(store) else { return nil }
        return .init(term: term, connection: store.connectionGeneration, instance: store.remoteInstanceID)
    }

    /// The caller supplies BotMonitor.shared.snapshot so filtering can use a single consistent snapshot.
    func recompute(world: AppWorld, store: WorkspaceStore, dailyChats: DailyChatStore, botSnapshot: JSONValue) {
        switch world {
        case .chat:
            clearRemoteSearch()
            latestBotSnapshot = [:]
            items = Self.filterChatItems(query: query, chats: dailyChats.chats)
        case .work:
            let key = workSearchKey(store)
            if key != remoteKey {
                clearRemoteSearch()
                remoteKey = key
            }
            latestBotSnapshot = botSnapshot
            items = Self.filterWorkItems(
                query: query, scope: scope, topology: store.topology, botSnapshot: botSnapshot,
                localBots: store.snapshot.bots, localMessages: store.snapshot.messages,
                remoteHits: remoteHits, titleOverrides: SessionTitleStore.shared.titlesBySessionID
            )
        }
    }

    func runRemoteSearchIfNeeded(
        world: AppWorld, store: WorkspaceStore, dailyChats: DailyChatStore, botSnapshot: JSONValue
    ) async {
        guard !Task.isCancelled else { return }
        recompute(world: world, store: store, dailyChats: dailyChats, botSnapshot: botSnapshot)
        guard world == .work, let key = remoteKey else { return }

        let id = UUID()
        requestID = id
        isSearchingRemote = true
        defer {
            if requestID == id {
                requestID = nil
                isSearchingRemote = false
            }
        }

        do {
            try await Task.sleep(for: .milliseconds(180))
            guard !Task.isCancelled, requestID == id, workSearchKey(store) == key else { return }
            let response = try await GlobalSearchClient.search(store: store, query: key.term, limit: 25)
            guard !Task.isCancelled, requestID == id, workSearchKey(store) == key,
                  response.query == key.term else { return }
            remoteHits = response.hits
            // The monitor may have refreshed while the Mac was searching.
            recompute(world: world, store: store, dailyChats: dailyChats, botSnapshot: latestBotSnapshot)
        } catch {
            // Local results remain usable on cancellation or a failed Mac request.
        }
    }

    nonisolated static func filterChatItems(
        query: String, chats: [DailyChatSummary], now: Date = .now
    ) -> [MinimalSearchItem] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return chats.compactMap { chat in
            let model = chat.modelLabel
            let subtitle: String
            if term.isEmpty || chat.title.localizedCaseInsensitiveContains(term) || model.localizedCaseInsensitiveContains(term) {
                subtitle = model
            } else {
                let shortModel = chat.shortModelLabel
                guard shortModel.localizedCaseInsensitiveContains(term) else { return nil }
                subtitle = shortModel
            }
            return MinimalSearchItem(
                id: "chat:\(chat.id)", kind: .dailyChat(chatID: chat.id), title: chat.title,
                subtitle: subtitle, isMonoSubtitle: false,
                timeText: SessionTimestamp.parse(chat.updatedAt).map { SessionTimestamp.relativeTime($0, now: now) } ?? ""
            )
        }
    }

    static func filterWorkItems(
        query: String, scope: MinimalSearchScope, topology: WorkspaceTopology,
        botSnapshot: JSONValue = [:], localBots: [Bot] = [], localMessages: [ChatMessage] = [],
        remoteHits: [GlobalSearchHit] = [], titleOverrides: [String: String] = [:], now: Date = .now
    ) -> [MinimalSearchItem] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        var rows: [(date: Date, item: MinimalSearchItem)] = []
        var seen = Set<String>()

        func append(id: String, kind: MinimalSearchResultKind, title: String, subtitle: String, date: Date?, mono: Bool = true) {
            guard seen.insert(id).inserted else { return }
            let item = MinimalSearchItem(
                id: id, kind: kind, title: title, subtitle: subtitle, isMonoSubtitle: mono,
                timeText: date.map { SessionTimestamp.relativeTime($0, now: now) } ?? ""
            )
            rows.append((date ?? .distantPast, item))
        }

        if scope != .bot {
            for item in topology.sessions {
                let resolvedTitle = SessionTitleStore.resolveTitle(session: item.session, cachedTitle: titleOverrides[item.id])
                if !term.isEmpty,
                   !WorkspaceTopology.matches(term, fields: [
                    resolvedTitle, item.session.name, item.session.title, item.host?.name ?? "主机待确认",
                    item.hostNumber, item.project?.name, item.worktree?.name, item.worktree?.branch,
                    item.originalDirectory, item.worktree?.path, item.summaryText, item.task?.title,
                    item.worktree == nil ? "未关联工作区" : nil
                   ]) { continue }
                let worktree = item.worktree.map { $0.branch.isEmpty ? $0.name : $0.branch }
                let subtitle = [item.project?.name, worktree ?? item.originalDirectory, item.host?.name ?? item.session.hostID]
                    .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                append(id: "session:\(item.id)", kind: .workSession(sessionID: item.id, messageID: nil, column: item.column),
                       title: resolvedTitle, subtitle: subtitle, date: item.session.activityDate ?? item.task?.updatedAt)
            }
        }

        if scope != .worktree {
            let hosts = Dictionary(topology.hosts.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
            func appendBot(id: String, name: String, responsibility: String?, preview: String?, hostID: String?,
                           running: Bool, date: Date?) {
                let host = hostID.map { hosts[$0] ?? $0 }
                guard WorkspaceTopology.matches(term, fields: [name, "Bot", responsibility, preview, host]) else { return }
                let detail = !term.isEmpty && responsibility?.localizedCaseInsensitiveContains(term) == true
                    ? responsibility : preview ?? responsibility
                let subtitle = ["Bot", detail, host].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                append(id: "bot:\(id)", kind: .bot(conversationID: id, isRunning: running),
                       title: name, subtitle: subtitle, date: date)
            }

            var bots: [String: JSONValue] = [:]
            for bot in botSnapshot["bots"].array {
                if let id = bot["id"].string { bots[id] = bot }
            }
            let statuses = BotMonitor.statuses(in: botSnapshot)
            var directMembers = Set<String>()
            for conversation in botSnapshot["conversations"].array {
                let kind = conversation["kind"].string
                guard kind == "direct" || kind == "group", let id = conversation["id"].string, !id.isEmpty else { continue }
                let member = kind == "direct" ? conversation["memberIds"].array.first?.string : nil
                if let member { directMembers.insert(member) }
                let bot = member.flatMap { bots[$0] }
                let name = bot?["name"].string ?? conversation["name"].string ?? (kind == "group" ? "群聊" : "Bot")
                let running = if case .running = statuses[id] { true } else { false }
                appendBot(id: id, name: name, responsibility: bot?["responsibility"].string,
                          preview: BotMonitor.lastMessage(in: conversation),
                          hostID: conversation["workspace"]["hostId"].string ?? bot?["runHostId"].string,
                          running: running, date: conversation["updatedAt"].string.flatMap(SessionTimestamp.parse))
            }

            var lastDates: [String: Date] = [:]
            for message in localMessages { lastDates[message.botID] = message.createdAt }
            for bot in localBots where !directMembers.contains(bot.id) {
                appendBot(id: bot.id, name: bot.name, responsibility: bot.responsibility, preview: nil,
                          hostID: bot.runHostID, running: false, date: lastDates[bot.id])
            }
        }

        rows.sort { $0.date > $1.date }
        // Mac hits are already ranked. A transcript match is a distinct jump within its session.
        if scope != .bot, !term.isEmpty {
            for hit in remoteHits {
                guard hit.kind == "session" || hit.kind == "message",
                      let sessionID = hit.sessionId, !sessionID.isEmpty else { continue }
                let session = topology.sessionsByID[sessionID]
                let messageID = hit.kind == "message" ? hit.messageId : nil
                let id = messageID == nil ? "session:\(sessionID)" : hit.id
                append(id: id, kind: .workSession(sessionID: sessionID, messageID: messageID, column: session?.column ?? .unavailable),
                       title: hit.title, subtitle: hit.snippet ?? hit.subtitle,
                       date: hit.updatedAt.flatMap(SessionTimestamp.parse) ?? session?.session.activityDate, mono: messageID == nil)
            }
        }
        return rows.map(\.item)
    }
}

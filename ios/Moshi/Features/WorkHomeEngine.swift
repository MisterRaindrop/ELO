import Foundation
import MoshiCore

struct WorkHomeProjection: Equatable, Sendable {
    let active: [MinimalWorkHomeItem]
    let idle: [MinimalWorkHomeItem]

    var waitingCount: Int { active.count { $0.status == .waiting } }
}

enum WorkHomeEngine {
    @MainActor
    static func build(
        topology: WorkspaceTopology,
        isRemote: Bool,
        macName: String,
        botSnapshot: JSONValue,
        localBots: [Bot],
        localMessages: [ChatMessage],
        archivedSessionIDs: Set<String> = [],
        now: Date = .now
    ) -> WorkHomeProjection {
        var active: [MinimalWorkHomeItem] = []
        var idle: [MinimalWorkHomeItem] = []

        func append(_ item: MinimalWorkHomeItem) {
            switch item.status {
            case .waiting, .running: active.append(item)
            case .idle: idle.append(item)
            }
        }

        for item in topology.sessions where !archivedSessionIDs.contains(item.id) {
            let session = item.session
            let status: MinimalWorkHomeStatus = switch item.column {
            case .waiting: .waiting
            case .running: .running
            case .paused, .done, .failed, .unavailable: .idle
            }
            let host = item.host?.name ?? session.hostID
            let isLocal = ["mac", "local", "localhost"].contains(session.hostID.lowercased())
                || (!macName.isEmpty && host.caseInsensitiveCompare(macName) == .orderedSame)
            let date = session.activityDate ?? item.task?.updatedAt
            append(MinimalWorkHomeItem(
                id: "session:\(item.id)", target: .session(id: item.id), isBot: false,
                title: session.name, projectLabel: projectLabel(for: item), hostLabel: isLocal ? "本机" : host,
                status: status, timeText: relativeTimeLabel(from: date, now: now), sortDate: date ?? .distantPast
            ))
        }

        func appendBot(id: String, title: String, status: MinimalWorkHomeStatus, date: Date?) {
            append(MinimalWorkHomeItem(
                id: "bot:\(id)", target: .botConversation(id: id), isBot: true,
                title: title, projectLabel: "Bot", hostLabel: "本机",
                status: status, timeText: relativeTimeLabel(from: date, now: now), sortDate: date ?? .distantPast
            ))
        }

        if isRemote {
            var botNames: [String: String] = [:]
            for bot in botSnapshot["bots"].array {
                if let id = bot["id"].string { botNames[id] = bot["name"].string }
            }
            for conversation in botSnapshot["conversations"].array {
                let kind = conversation["kind"].string
                guard kind == "direct" || kind == "group",
                      let id = conversation["id"].string, !id.isEmpty else { continue }
                let member = conversation["memberIds"].array.first?.string
                let title = kind == "group"
                    ? (conversation["name"].string ?? "群聊")
                    : (member.flatMap { botNames[$0] } ?? conversation["name"].string ?? "Bot")
                let status: MinimalWorkHomeStatus = switch BotMonitor.status(botSnapshot, id) {
                case .needsYou: .waiting
                case .running: .running
                case .idle: .idle
                }
                let date = conversation["updatedAt"].string.flatMap(BotListTime.date)
                appendBot(id: id, title: title, status: status, date: date)
            }
        } else {
            var lastMessageDates: [String: Date] = [:]
            for message in localMessages { lastMessageDates[message.botID] = message.createdAt }
            for bot in localBots {
                appendBot(id: bot.id, title: bot.name, status: .idle, date: lastMessageDates[bot.id])
            }
        }

        active.sort { left, right in
            if left.status != right.status { return left.status == .waiting }
            return recentFirst(left, right)
        }
        idle.sort(by: recentFirst)
        return WorkHomeProjection(active: active, idle: idle)
    }

    static func relativeTimeLabel(from date: Date?, now: Date = .now) -> String {
        guard let date else { return "" }
        let minutes = Int(max(0, now.timeIntervalSince(date)) / 60)
        if minutes == 0 { return "刚刚" }
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h" }
        if hours < 48 { return "昨天" }
        return "\(hours / 24)天前"
    }

    private static func projectLabel(for item: ResolvedSession) -> String {
        if let name = item.project?.name ?? item.worktree?.projectName { return name }
        let directory = item.session.directory.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = (directory as NSString).lastPathComponent
        return ["", "/", "~", ".", ".."].contains(name) ? "Work" : name
    }

    private static func recentFirst(_ left: MinimalWorkHomeItem, _ right: MinimalWorkHomeItem) -> Bool {
        if left.sortDate != right.sortDate { return left.sortDate > right.sortDate }
        return left.title < right.title
    }
}

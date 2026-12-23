import Foundation

/// Agent activity is reported on the session records in WorkspaceSnapshot.
public typealias AgentSession = TerminalSession

public struct AgentShareStat: Identifiable, Equatable, Sendable {
    public var id: String { agentKind }
    public let agentKind: String
    public let sessionCount: Int
    public let activeCount: Int
    public let turnEstimate: Int
}

public struct SessionStatRow: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let agentKind: String
    public let workspaceName: String
    public let statusLabel: String
    public let estimatedMinutes: Int
    public let updatedAt: Date?
}

public struct DailyUsageSummary: Equatable, Sendable {
    public let totalSessions: Int
    public let activeSessions: Int
    public let waitingApprovalCount: Int
    public let completedTodayCount: Int
    public let byAgent: [AgentShareStat]
    public let topSessions: [SessionStatRow]
}

public enum SessionUsageStatsBuilder {
    /// A snapshot provides the latest activity but has no turn counts or elapsed
    /// time. Budget five minutes for each session with evidence of a turn.
    public static func build(sessions: [AgentSession], now: Date = .now) -> DailyUsageSummary {
        let calendar = Calendar.current
        let dayStart = calendar.startOfDay(for: now)
        var active = 0
        var waiting = 0
        var completed = 0
        var countsByAgent: [String: (sessions: Int, active: Int, turns: Int)] = [:]
        var rows: [SessionStatRow] = []
        for session in sessions {
            let status = session.activityStatus
            let date = session.activityDate
            let agent = session.agentType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            let kind = agent.isEmpty ? "terminal" : agent
            let isWaiting = if case .waiting = status { true } else { false }
            let isActive = status == .working || isWaiting
            let hasTurn = isActive || status == .completed || status == .failed
                || (date != nil && session.activitySummary != nil)
            if isActive { active += 1 }
            if isWaiting, session.programStatusKind != "auth",
               (session.attentionType ?? session.programStatusKind) != "question" { waiting += 1 }
            if status == .completed, let date, (dayStart...now).contains(date) { completed += 1 }

            var counts = countsByAgent[kind, default: (0, 0, 0)]
            counts.sessions += 1
            if isActive { counts.active += 1 }
            if hasTurn { counts.turns += 1 }
            countsByAgent[kind] = counts
            rows.append(SessionStatRow(
                id: session.id, title: session.name, agentKind: kind, workspaceName: session.activityWorkspaceName ?? "",
                statusLabel: status.label, estimatedMinutes: hasTurn ? 5 : 0, updatedAt: date
            ))
        }

        let shares: [AgentShareStat] = countsByAgent.map { kind, counts in
            AgentShareStat(agentKind: kind, sessionCount: counts.sessions, activeCount: counts.active, turnEstimate: counts.turns)
        }
        let rankedShares = shares.sorted {
            $0.sessionCount == $1.sessionCount ? $0.id < $1.id : $0.sessionCount > $1.sessionCount
        }
        let ranked = rows.sorted { left, right in
            if left.estimatedMinutes != right.estimatedMinutes { return left.estimatedMinutes > right.estimatedMinutes }
            if left.updatedAt != right.updatedAt {
                guard let leftDate = left.updatedAt else { return false }
                guard let rightDate = right.updatedAt else { return true }
                return leftDate > rightDate
            }
            return left.id < right.id
        }
        return DailyUsageSummary(
            totalSessions: sessions.count, activeSessions: active, waitingApprovalCount: waiting,
            completedTodayCount: completed, byAgent: rankedShares, topSessions: ranked
        )
    }
}

extension TerminalSession {
    public var activityDate: Date? {
        guard let lastActivityAt else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(lastActivityAt))
            ?? (try? Date.ISO8601FormatStyle().parse(lastActivityAt))
    }

    var activityWorkspaceName: String? {
        let path = directory.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let name = path.split(separator: "/").last, !["~", ".", ".."].contains(name) else { return nil }
        return String(name)
    }

    var activitySummary: String? {
        let generic: Set<String> = [
            "ready", "idle", "done", "completed", "failed", "error", "unknown", "working", "running",
            "等你确认", "等待输入", "空闲", "已完成", "本轮已完成", "就绪", "失败", "工作中", "状态未知",
        ]
        return [preview, programStatusLabel].compactMap { $0 }.lazy.map {
            $0.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        }.first {
            let content = $0.trimmingCharacters(in: .punctuationCharacters.union(.whitespaces))
            return content.contains(where: \.isLetter) && content != name && !generic.contains(content.lowercased())
        }
    }

    /// Uses the host's reported activity independently of host reachability.
    var activityStatus: SessionListStatus {
        let raw = state?.lowercased() ?? ""
        let status = raw.isEmpty || raw == "unknown" ? programStatusState?.lowercased() ?? raw : raw
        switch status {
        case "waiting", "waiting_permission", "needs_you", "waitingapproval", "waiting_approval", "blocked":
            if programStatusKind == "auth" { return .waiting("等登录") }
            switch attentionType ?? programStatusKind {
            case "permission", "approval": return .waiting("等批准")
            case "plan": return .waiting("等确认")
            case "question": return .waiting("等回答")
            default: return .waiting(status == "waiting_permission" ? "等批准" : "待确认")
            }
        case "working", "running", "thinking": return .working
        case "completed", "done": return .completed
        case "idle": return .idle
        case "failed", "error": return .failed
        case "connecting": return .connecting
        case "offline", "disconnected", "unavailable": return .offline
        default: return .ready
        }
    }
}

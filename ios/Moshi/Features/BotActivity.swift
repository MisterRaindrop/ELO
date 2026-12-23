import ActivityKit
import Foundation
import MoshiCore

/// Lock-screen cards for Bot tasks: one per conversation whose task runs or waits
/// for you, drawn from the Bot snapshot the monitor polls. A task that finishes
/// shows its result for a few minutes, then leaves. Without APNs from the Mac the
/// card only moves while the app is open or just left; after that it shows as stale.
@MainActor final class BotActivity {
    static let shared = BotActivity()
    /// The task each card shows, by conversation.
    private var shown: [String: String] = [:]
    private static let limit = 3

    func update(_ snapshot: JSONValue, store: WorkspaceStore) async {
        guard store.preferences.liveActivityEnabled == true, let mac = store.macClient?.credentials.fingerprint else {
            for (id, _) in Self.activities { await Self.end(id, nil, .immediate) }
            shown = [:]
            return
        }
        let executions = snapshot["executions"].array
        let picked = Self.activeExecutions(executions).values.sorted {
            ($0.priority, $0.updated) > ($1.priority, $1.updated)
        }.prefix(Self.limit).map(\.execution)
        let pickedIDs = Set(picked.compactMap { $0["conversationId"].string })

        for (activityID, attributes) in Self.activities {
            guard attributes.macFingerprint == mac, let conversationID = attributes.conversationID else {
                await Self.end(activityID, nil, .immediate); continue
            }
            if pickedIDs.contains(conversationID) { continue }
            // The task left the running set: show how it ended, or drop the card if it was paused or cancelled.
            let ended = shown[conversationID].flatMap { id in executions.first { $0["id"].string == id } }
            shown[conversationID] = nil
            if let ended, [.done, .failed].contains(Self.phase(ended)) {
                await Self.end(activityID, Self.content(ended, snapshot), .after(.now.addingTimeInterval(240)))
            } else {
                await Self.end(activityID, nil, .immediate)
            }
        }

        let scheme = Bundle.main.object(forInfoDictionaryKey: "MoshiURLScheme") as? String ?? "moshi"
        for execution in picked {
            guard let conversationID = execution["conversationId"].string, let executionID = execution["id"].string else { continue }
            shown[conversationID] = executionID
            let content = ActivityContent(state: Self.content(execution, snapshot), staleDate: .now.addingTimeInterval(90))
            if let (activityID, _) = Self.activities.first(where: { $0.attributes.conversationID == conversationID }) {
                await Self.update(activityID, content)
            } else {
                let face = BotAvatar.activityFace(Self.bot(snapshot, conversationID))
                let attributes = MoshiActivityAttributes(sessionID: executionID, hostID: execution["hostId"].string ?? "",
                    title: BotMonitor.name(snapshot, conversationID), macFingerprint: mac, scheme: scheme,
                    kind: "bot", conversationID: conversationID, avatarText: face.text, avatarSymbol: face.symbol, tint: face.tint)
                _ = try? Activity.request(attributes: attributes, content: content, pushType: nil)
            }
        }
    }

    /// Bot cards by id. ActivityKit's Activity is not Sendable, so each change
    /// looks the card up again inside a nonisolated call instead of passing it along.
    private static var activities: [(id: String, attributes: MoshiActivityAttributes)] {
        // An ended card stays listed until it leaves the lock screen; it is not touched again,
        // or the next poll would take a finished task's result away early.
        Activity<MoshiActivityAttributes>.activities.filter { $0.attributes.isBot && ($0.activityState == .active || $0.activityState == .stale) }
            .map { ($0.id, $0.attributes) }
    }
    nonisolated static func update(_ id: String, _ content: ActivityContent<MoshiActivityAttributes.ContentState>) async {
        await Activity<MoshiActivityAttributes>.activities.first { $0.id == id }?.update(content)
    }
    nonisolated private static func end(_ id: String, _ state: MoshiActivityAttributes.ContentState?, _ policy: ActivityUIDismissalPolicy) async {
        await Activity<MoshiActivityAttributes>.activities.first { $0.id == id }?.end(state.map { ActivityContent(state: $0, staleDate: nil) }, dismissalPolicy: policy)
    }

    enum Phase { case running, needsYou, done, failed, other }
    static func phase(_ execution: JSONValue) -> Phase {
        switch execution["state"].string ?? "" {
        case "waiting_approval": .needsYou
        case "waiting_user": execution["waitingFor"].string == "paused" ? .other : .needsYou
        case "queued", "understanding", "running", "verifying", "reconnecting": .running
        case "done": .done
        case "failed": .failed
        default: .other
        }
    }

    /// The monitor and the lock screen must pick the same execution for a chat.
    /// Preserve the Mac order for ties, and let a waiting execution displace a running one.
    static func activeExecutions(_ executions: [JSONValue], only requested: String? = nil)
        -> [String: (priority: Int, updated: String, execution: JSONValue)] {
        var selected: [String: (priority: Int, updated: String, execution: JSONValue)] = [:]
        for execution in executions {
            guard let id = execution["conversationId"].string, requested == nil || requested == id else { continue }
            let phase = phase(execution)
            guard phase == .needsYou || phase == .running else { continue }
            let priority = phase == .needsYou ? 1 : 0
            if let other = selected[id], other.priority >= priority { continue }
            selected[id] = (priority, execution["updatedAt"].string ?? "", execution)
        }
        return selected
    }

    /// The card's words: what waits on you, what the Agent last said, or how it ended.
    static func content(_ execution: JSONValue, _ snapshot: JSONValue) -> MoshiActivityAttributes.ContentState {
        let id = execution["id"].string ?? ""
        let state = execution["state"].string ?? ""
        let goal = clean(execution["goal"].string)
        let items = execution["workItems"].array
        let finishedItems = items.count { ["done", "skipped"].contains($0["state"].string ?? "") }
        let current = items.first { $0["id"].string == execution["currentWorkItemId"].string }
        let phase = phase(execution)
        let status: String
        let headline: String?
        let shownState: String
        var approval: ActivityApproval?
        switch phase {
        case .needsYou:
            shownState = "waiting"
            status = BotExecutionStrip.label(state: state, waitingFor: execution["waitingFor"].string, palette: Palette(dark: true)).0
            let pending = snapshot["pendingApprovals"].array.first { $0["executionId"].string == id }
            headline = clean(pending?["command"].string) ?? clean(execution["question"].string) ?? goal
            if state == "waiting_approval", let approvalID = pending?["id"].string { approval = .bot(executionID: id, approvalID: approvalID) }
        case .running:
            shownState = "working"
            status = BotExecutionStrip.label(state: state, waitingFor: nil, palette: Palette(dark: true)).0
            headline = clean(execution["lastReply"].string) ?? clean(current?["title"].string) ?? goal
        case .done:
            shownState = "done"; status = "完成了任务"
            headline = clean(execution["lastReply"].string) ?? goal
        case .failed, .other:
            shownState = "failed"; status = "任务没有完成"
            headline = clean(execution["failure"].string) ?? goal
        }
        let started = execution["startedAt"].string.flatMap(BotListTime.date) ?? execution["createdAt"].string.flatMap(BotListTime.date)
        return .init(status: status, state: shownState, updatedAt: Date().timeIntervalSince1970,
                     detail: nil, context: headline == goal ? nil : goal, headline: headline,
                     step: items.count > 1 ? finishedItems : nil, steps: items.count > 1 ? items.count : nil,
                     startedAt: started?.timeIntervalSince1970, approval: approval)
    }

    /// The Bot a private chat belongs to; a group or thread falls back to its own name's initial.
    private static func bot(_ snapshot: JSONValue, _ conversationID: String) -> JSONValue {
        let parent = snapshot["threads"].array.first { $0["id"].string == conversationID }?["parentId"].string ?? conversationID
        guard let conversation = snapshot["conversations"].array.first(where: { $0["id"].string == parent }),
              conversation["kind"].string != "group", let member = conversation["memberIds"].array.first?.string,
              let bot = snapshot["bots"].array.first(where: { $0["id"].string == member }) else {
            return ["id": .string(parent), "name": .string(BotMonitor.name(snapshot, parent))]
        }
        return bot
    }

    private static func clean(_ text: String?) -> String? { text.flatMap(plainLine) }

    /// One line of plain text for a card, cut to fit: Markdown marks go, but an
    /// underscore or a single `*` stays, since `df_core` and `a * b` mean what they say.
    nonisolated static func plainLine(_ text: String) -> String? {
        let plain = text
            .replacingOccurrences(of: #"(?m)^\s*(#{1,6}|>+|[-*+]|\d+\.)\s+"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"`+|\*\*|__"#, with: "", options: .regularExpression)
            .split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.joined(separator: " ")
        return plain.isEmpty ? nil : String(plain.prefix(160))
    }
}

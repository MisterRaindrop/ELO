import SwiftUI
import UIKit
import UserNotifications
import MoshiCore

/// Follows the Mac's Bots while the app is open, and for the half minute iOS
/// allows after it leaves: the Bot list draws from this snapshot, and a Bot that
/// finishes a reply or a task, or starts waiting for you, posts a notification.
/// With the app suspended only an APNs push from the Mac could do this.
@Observable @MainActor final class BotMonitor {
    static let shared = BotMonitor()
    private(set) var snapshot: JSONValue = [:]
    private(set) var botRevision: UInt64 = 0
    private(set) var statuses: [String: Status] = [:]
    private(set) var error: String?
    private(set) var diagnosticError: String?
    private(set) var isSyncing = false
    private(set) var lastSyncedAt: Date?
    private(set) var hasSynced = false
    private(set) var consecutiveFailures = 0

    @ObservationIgnored private var polledClient: MacClient?
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var polledConnection: UUID?
    @ObservationIgnored private var polledInstance: String?
    @ObservationIgnored private var inFlight: Task<Void, Never>?
    @ObservationIgnored private var lastEvent: UInt64?
    @ObservationIgnored private var snapshotVersion: String?
    /// The conversation on screen; it never notifies about itself while the app is open.
    var openConversationID: String?
    var requestedConversationID: String?

    private var baseline = false
    private var replying: Set<String> = []
    private var executionStates: [String: String] = [:]
    private var background = UIBackgroundTaskIdentifier.invalid
    private var backgroundLoop: Task<Void, Never>?

    func matches(_ store: WorkspaceStore) -> Bool {
        store.macClient != nil && polledClient === store.macClient && polledConnection == store.connectionGeneration && polledInstance == store.remoteInstanceID
    }

    // Only a stream that survives scene suspension can replace the background
    // poll. WorkspaceSceneServices cancels its stream on leaving the foreground.
    nonisolated static func backgroundNeeded(events backgroundEvents: Bool = false, notifications: Bool,
                                              liveActivity: Bool, hasRunning: Bool) -> Bool {
        !backgroundEvents && hasRunning && (notifications || liveActivity)
    }

    private func needsBackground(_ store: WorkspaceStore) -> Bool {
        matches(store) && Self.backgroundNeeded(
            notifications: store.systemPreferences.botNotificationsEnabled != false,
            liveActivity: store.systemPreferences.liveActivityEnabled == true,
            hasRunning: !replying.isEmpty || statuses.values.contains { if case .running = $0 { true } else { false } })
    }

    /// Polls until cancelled; called while the scene is active.
    func run(_ store: WorkspaceStore) async {
        guard !Task.isCancelled else { return }
        endBackground()
        while !Task.isCancelled {
            await poll(store)
            try? await Task.sleep(for: .seconds(store.isEventStreamConnected ? 30 : 4))
        }
    }

    /// Keeps polling for the time iOS grants after the app leaves the screen,
    /// so a reply that lands right after the user switches away still notifies.
    func enterBackground(_ store: WorkspaceStore) {
        guard backgroundLoop == nil else { return }
        guard store.isRemote, store.capabilities.contains("mobile:bot-snapshot"), needsBackground(store) else {
            inFlight?.cancel()
            return
        }
        background = UIApplication.shared.beginBackgroundTask(withName: "bot-monitor") { [weak self] in
            Task { @MainActor in self?.endBackground() }
        }
        guard background != .invalid else { inFlight?.cancel(); return }
        backgroundLoop = Task { @MainActor in
            while !Task.isCancelled, needsBackground(store) {
                do { try await Task.sleep(for: .seconds(4)) } catch { return }
                if !Task.isCancelled, needsBackground(store) { await poll(store) }
            }
            if !Task.isCancelled { endBackground() }
        }
    }

    private func endBackground() {
        if backgroundLoop != nil { inFlight?.cancel() }
        backgroundLoop?.cancel(); backgroundLoop = nil
        if background != .invalid { UIApplication.shared.endBackgroundTask(background); background = .invalid }
    }

    func poll(_ store: WorkspaceStore, forEvent: Bool = false) async {
        let client = store.isRemote && store.capabilities.contains("mobile:bot-snapshot") ? store.macClient : nil
        let connection = store.connectionGeneration
        let instance = store.remoteInstanceID
        if polledClient !== client || polledConnection != connection || polledInstance != instance {
            inFlight?.cancel()
            inFlight = nil
            generation = UUID()
            polledClient = client
            polledConnection = connection
            polledInstance = instance
            snapshotVersion = nil
            snapshot = [:]
            statuses = [:]
            lastEvent = nil
            botRevision &+= 1
            error = nil
            diagnosticError = nil
            isSyncing = false
            lastSyncedAt = nil
            if hasSynced { hasSynced = false }
            consecutiveFailures = 0
            baseline = false
            replying = []
            executionStates = [:]
        }
        guard client != nil else { return }
        while let active = inFlight {
            await active.value
            guard !Task.isCancelled, matches(store), active.isCancelled || forEvent else { return }
        }
        let event = store.botEventVersion
        guard !Task.isCancelled, !forEvent || event != lastEvent else { return }
        let request = generation
        let input: JSONValue = snapshotVersion.map { ["sinceVersion": .string($0)] } ?? [:]
        isSyncing = true
        let task = Task { @MainActor in
            defer {
                if generation == request { isSyncing = false; inFlight = nil }
            }
            do {
                let next = try await store.command("mobile:bot-snapshot", input: input)
                guard matches(store), generation == request, !Task.isCancelled else { return }
                error = nil
                diagnosticError = nil
                consecutiveFailures = 0
                lastSyncedAt = Date()
                if !hasSynced { hasSynced = true }
                lastEvent = event
                guard !next["unchanged"].bool else { return }
                snapshotVersion = next["snapshotVersion"].string
                notifyChanges(from: next, store: store)
                statuses = Self.statuses(in: next)
                snapshot = next
                botRevision &+= 1
                WorkspaceProjectionPublisher.shared.botChanged(store)
            } catch {
                guard matches(store), generation == request, !Task.isCancelled else { return }
                consecutiveFailures += 1
                diagnosticError = (error as? MacTransportError)?.diagnosticDescription ?? String(reflecting: error)
                if lastSyncedAt == nil || consecutiveFailures > 1 || !(error is MacTransportError) {
                    self.error = error.localizedDescription
                }
            }
        }
        inFlight = task
        await task.value
    }

    // MARK: Status

    nonisolated enum Status: Equatable, Sendable { case needsYou(String), running(String), idle }

    func status(of conversationID: String) -> Status { statuses[conversationID] ?? .idle }

    static func status(_ snapshot: JSONValue, _ conversationID: String) -> Status {
        statuses(in: snapshot, only: conversationID)[conversationID] ?? .idle
    }

    /// Index once per snapshot. Execution > active reply > linked thread. Among
    /// executions preserve the Mac's order, giving waiting actions priority.
    static func statuses(in snapshot: JSONValue, only requested: String? = nil) -> [String: Status] {
        var result: [String: Status] = [:]
        for thread in snapshot["threads"].array {
            guard let id = thread["parentId"].string, requested == nil || requested == id else { continue }
            switch thread["status"].string {
            case "waiting": result[id] = .needsYou("任务等你决定")
            case "running" where result[id] == nil: result[id] = .running("任务运行中")
            default: break
            }
        }
        for reply in snapshot["replying"].array {
            if let id = reply["conversationId"].string, requested == nil || requested == id { result[id] = .running("回复中") }
        }
        let palette = Palette(dark: false)
        for (id, selected) in BotActivity.activeExecutions(snapshot["executions"].array, only: requested) {
            let execution = selected.execution
            let label = BotExecutionStrip.label(state: execution["state"].string ?? "",
                                               waitingFor: execution["waitingFor"].string, palette: palette).0
            result[id] = needsYou(execution) ? .needsYou(label) : .running(label)
        }
        return result
    }

    private static func needsYou(_ execution: JSONValue) -> Bool { BotActivity.phase(execution) == .needsYou }

    // MARK: Notifications

    private func notifyChanges(from next: JSONValue, store: WorkspaceStore) {
        let nowReplying = Set(next["replying"].array.compactMap { $0["conversationId"].string })
        var nowStates: [String: String] = [:]
        for execution in next["executions"].array {
            if let id = execution["id"].string { nowStates[id] = Self.needsYou(execution) ? "needs" : execution["state"].string ?? "" }
        }
        defer { replying = nowReplying; executionStates = nowStates; baseline = true }
        // The first snapshot only sets what "before" means.
        guard baseline, store.preferences.botNotificationsEnabled != false else { return }

        for conversationID in replying.subtracting(nowReplying) {
            // A reply that turned into supervised work is reported when that work changes.
            guard !next["executions"].array.contains(where: { $0["conversationId"].string == conversationID && Self.needsYou($0) }) else { continue }
            let text = Self.lastMessage(next, conversationID)
            post(next, conversationID: conversationID, title: "回复了你", body: text ?? "点开查看回复", category: Self.replyCategory, kind: .completed)
        }
        for execution in next["executions"].array {
            guard let id = execution["id"].string, let conversationID = execution["conversationId"].string,
                  let before = executionStates[id], let now = nowStates[id], before != now else { continue }
            let goal = execution["goal"].string ?? "任务"
            switch now {
            case "done": post(next, conversationID: conversationID, title: "完成了任务", body: goal, kind: .completed)
            case "failed": post(next, conversationID: conversationID, title: "任务没有完成", body: goal, kind: .completed)
            case "needs":
                let label = BotExecutionStrip.label(state: execution["state"].string ?? "", waitingFor: execution["waitingFor"].string, palette: Palette(dark: false)).0
                // An approval can be answered from the notification itself.
                if execution["state"].string == "waiting_approval",
                   let approval = next["pendingApprovals"].array.first(where: { $0["executionId"].string == id }), let approvalID = approval["id"].string {
                    post(next, conversationID: conversationID, title: label, body: approval["command"].string ?? goal, category: Self.approvalCategory, kind: .approval,
                         extra: ["executionID": id, "approvalID": approvalID])
                } else {
                    post(next, conversationID: conversationID, title: label, body: goal,
                         kind: execution["state"].string == "waiting_approval" ? .approval : nil)
                }
            default: break
            }
        }
    }

    static let approvalCategory = "bot.approval"
    static let replyCategory = "bot.reply"

    /// The buttons a Bot notification offers when pressed and held: answer an approval, or reply.
    static func registerCategories() {
        // Each answer needs the phone unlocked first: a locked phone in someone else's hand must not approve or write.
        let approve = UNNotificationAction(identifier: "approve", title: EloL10n.t("Approve", zh: "批准"), options: [.authenticationRequired])
        let deny = UNNotificationAction(identifier: "deny", title: EloL10n.t("Deny", zh: "拒绝"), options: [.destructive, .authenticationRequired])
        let reply = UNTextInputNotificationAction(
            identifier: "reply",
            title: EloL10n.t("Reply", zh: "回复"),
            options: [.authenticationRequired],
            textInputButtonTitle: EloL10n.t("Send", zh: "发送"),
            textInputPlaceholder: EloL10n.t("Reply to Bot…", zh: "回复 Bot…")
        )
        let open = UNNotificationAction(identifier: "open", title: EloL10n.t("Open Chat", zh: "打开对话"), options: [.foreground])
        let security = BiometricSecurityManager.shared
        let approvalActions = security.requiresForegroundApproval ? [open, deny] : [approve, deny, open]
        let replyActions = security.appLockEnabled ? [open] : [reply, open]
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: approvalCategory, actions: approvalActions, intentIdentifiers: []),
            UNNotificationCategory(identifier: replyCategory, actions: replyActions, intentIdentifiers: []),
        ])
    }

    private func post(_ snapshot: JSONValue, conversationID: String, title: String, body: String, category: String? = nil,
                      kind: MobileNotificationKind? = nil, extra: [String: String] = [:]) {
        if UIApplication.shared.applicationState == .active, openConversationID == conversationID { return }
        guard NotificationPrefsLocalCache.shouldDeliver(kind: kind) else { return }
        let name = Self.name(snapshot, conversationID)
        let content = UNMutableNotificationContent()
        content.title = "\(name) \(title)"
        content.body = String(body.prefix(180))
        content.sound = .default
        content.threadIdentifier = "bot-\(conversationID)"
        guard let fingerprint = polledClient?.credentials.fingerprint else { return }
        content.userInfo = extra.merging(["botConversationID": conversationID, "macFingerprint": fingerprint]) { _, new in new }
        if let category { content.categoryIdentifier = category }
        // Waiting on you may break through a Focus; the user still decides in Settings.
        if category == Self.approvalCategory { content.interruptionLevel = .timeSensitive }
        let request = UNNotificationRequest(identifier: "bot-\(conversationID)-\(UUID().uuidString)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    static func name(_ snapshot: JSONValue, _ conversationID: String) -> String {
        if let thread = snapshot["threads"].array.first(where: { $0["id"].string == conversationID }), let parent = thread["parentId"].string {
            return "\(name(snapshot, parent)) · \(thread["title"].string ?? "任务")"
        }
        guard let conversation = snapshot["conversations"].array.first(where: { $0["id"].string == conversationID }) else { return "Bot" }
        if conversation["kind"].string == "group" { return conversation["name"].string ?? "群聊" }
        let member = conversation["memberIds"].array.first?.string
        return snapshot["bots"].array.first { $0["id"].string == member }?["name"].string ?? conversation["name"].string ?? "Bot"
    }

    static func lastMessage(_ snapshot: JSONValue, _ conversationID: String) -> String? {
        snapshot["conversations"].array.first { $0["id"].string == conversationID }.flatMap(lastMessage(in:))
    }

    static func lastMessage(in conversation: JSONValue) -> String? {
        conversation["lastMessage"]["text"].string
            .map { $0.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces) }
            .flatMap { $0.isEmpty ? nil : $0 }
    }

    /// Asks once, the first time a Bot could notify.
    func requestPermission() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        guard settings.authorizationStatus == .notDetermined else { return }
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
    }
}

import ActivityKit
import UserNotifications
import UIKit
import SwiftUI
import MoshiCore

@Observable @MainActor final class SessionNavigation {
    var requestedSessionID: String?
    var requestedMacFingerprint: String?
    var requestedUplinkNodeID: String?
    static let shared = SessionNavigation()
    func open(_ url: URL) {
        let scheme = Bundle.main.object(forInfoDictionaryKey: "MoshiURLScheme") as? String ?? "moshi"
        guard let c = URLComponents(url: url, resolvingAgainstBaseURL: false), c.host == "session" || c.host == "bot", c.scheme == scheme else { return }
        var sessionID: String?
        var fingerprint: String?
        for item in c.queryItems ?? [] {
            switch item.name {
            case "id":
                guard sessionID == nil, let value = item.value else { return }
                sessionID = value
            case "mac":
                guard fingerprint == nil, let value = item.value else { return }
                fingerprint = value
            default: continue
            }
        }
        guard let id = sessionID, let mac = fingerprint else { return }
        // A Bot task's card opens its chat, only for the Mac it came from.
        if c.host == "bot" {
            Task {
                if (try? await MacCredentials.shared.load())?.fingerprint == mac { BotMonitor.shared.requestedConversationID = id }
            }
            return
        }
        SessionActivity.expectedHostID = nil
        requestedUplinkNodeID = nil
        requestedMacFingerprint = mac; requestedSessionID = id
    }
}

@MainActor final class MoshiNotificationDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static var token: String?
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        BotMonitor.registerCategories()
        MoshiQuickActionKind.registerShortcutItems()
        if let item = launchOptions?[.shortcutItem] as? UIApplicationShortcutItem,
           let kind = MoshiQuickActionKind(shortcutItem: item) {
            MoshiDeepLinkRouter.shared.enqueue(kind.deepLink)
        }
        return true
    }
    func application(_ application: UIApplication, performActionFor shortcutItem: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        if let kind = MoshiQuickActionKind(shortcutItem: shortcutItem) {
            MoshiDeepLinkRouter.shared.enqueue(kind.deepLink)
            completionHandler(true)
        } else {
            completionHandler(false)
        }
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.pushTokenHex
        Self.token = hex
        guard let bundleID = Bundle.main.bundleIdentifier else { return }
        #if DEBUG
        let env = UplinkPushEnvironment.sandbox
        #else
        let env = UplinkPushEnvironment.production
        #endif
        Task(priority: .background) {
            try? await NodeCatalogStore.shared.syncPushToken(hex, topic: bundleID, environment: env)
        }
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let sessionID = NotificationDismissalLedger.extractSessionID(from: notification.request.content.userInfo)
        return await Self.presentationOptions(sessionID: sessionID)
    }

    static func presentationOptions(sessionID: String?) -> UNNotificationPresentationOptions {
        if let sessionID, sessionID == NotificationDismissalLedger.shared.activeSessionID { return [] }
        return [.banner, .sound, .list]
    }
    /// iOS finishes the response (and may snapshot the app) when the completion handler
    /// runs, which UIKit only allows on the main thread; answered in the background from
    /// another thread, a button press ends the app. So the work and the call both happen
    /// on the main actor.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        handle(response.notification.request.content.userInfo, action: response.actionIdentifier,
               text: (response as? UNTextInputNotificationResponse)?.userText ?? "", completionHandler: completionHandler)
    }

    nonisolated func handle(
        _ info: [AnyHashable: Any], action: String, text: String, completionHandler: @escaping () -> Void
    ) {
        nonisolated(unsafe) let finish = completionHandler
        // Even a malformed or stale Uplink wake must never trigger a legacy Mac or Bot action.
        if info["elo_uplink"] != nil {
            let payload = UplinkPushWakePayload(userInfo: info)
            Task { @MainActor in
                defer { finish() }
                guard let payload, let nodeID = try? await NodeCatalogStore.shared.nodeID(forWake: payload),
                      (try? await NodeCatalogStore.shared.activate(nodeID)) != nil else { return }
                SessionActivity.expectedHostID = nil
                SessionNavigation.shared.requestedMacFingerprint = nil
                SessionNavigation.shared.requestedSessionID = nil
                SessionNavigation.shared.requestedUplinkNodeID = nodeID
            }
            return
        }
        let fields = info.reduce(into: [String: String]()) { result, pair in
            if let key = pair.key as? String, let value = pair.value as? String { result[key] = value }
        }
        Task { @MainActor in
            await Self.respond(fields, action: action, text: text)
            finish()
        }
    }

    static func respond(_ info: [String: String], action: String, text: String) async {
        if let conversationID = info["botConversationID"] {
            let mac = info["macFingerprint"]
            // A button pressed on the notification is answered in place; only a tap opens the chat.
            switch action {
            case "approve", "deny":
                guard let executionID = info["executionID"], let approvalID = info["approvalID"] else { return }
                await OutsideActions.answer(executionID: executionID, approvalID: approvalID,
                                            approve: action == "approve", macFingerprint: mac)
            case "reply":
                await OutsideActions.reply(conversationID: conversationID, text: text, macFingerprint: mac)
            default:
                guard await OutsideActions.notificationStore(for: mac) != nil else { return }
                BotMonitor.shared.requestedConversationID = conversationID
            }
            return
        }
        guard let id = info["sessionID"], let hostID = info["hostID"], let mac = info["macFingerprint"],
              let credentials = try? await MacCredentials.shared.load(), credentials.fingerprint == mac else { return }
        // The registration only targets this Mac; routing still validates the
        // selected host/session against its current snapshot before opening.
        SessionNavigation.shared.requestedUplinkNodeID = nil
        SessionNavigation.shared.requestedMacFingerprint = credentials.fingerprint
        SessionActivity.expectedHostID = hostID
        SessionNavigation.shared.requestedSessionID = id
    }
}

private extension Data {
    var pushTokenHex: String { map { String(format: "%02x", $0) }.joined() }
}

/// Keep ActivityKit references on the main actor. Only the content and token bytes cross isolation.
@MainActor protocol SessionActivityCard: AnyObject {
    var id: String { get }
    var attributes: MoshiActivityAttributes { get }
    var pushToken: Data? { get }
    func endImmediately() async
    func display(_ content: ActivityContent<MoshiActivityAttributes.ContentState>) async
    func watchTokens(_ receive: @MainActor (Data) async -> Void) async
}

extension Activity: SessionActivityCard where Attributes == MoshiActivityAttributes {
    func endImmediately() async {
        await Self.end(id: id)
    }

    private nonisolated static func end(id: String) async {
        await activities.first { $0.id == id }?.end(nil, dismissalPolicy: .immediate)
    }

    func display(_ content: ActivityContent<MoshiActivityAttributes.ContentState>) async {
        await Self.display(id: id, content: content)
    }

    // Activity is not Sendable. Resolve it inside the async operation.
    private nonisolated static func display(id: String, content: ActivityContent<MoshiActivityAttributes.ContentState>) async {
        await activities.first { $0.id == id }?.update(content)
    }

    func watchTokens(_ receive: @MainActor (Data) async -> Void) async {
        for await token in pushTokenUpdates {
            if Task.isCancelled { return }
            await receive(token)
        }
    }
}

@MainActor struct SessionActivitySystem {
    var cards: () -> [any SessionActivityCard] = { Activity<MoshiActivityAttributes>.activities }
    var request: (MoshiActivityAttributes, ActivityContent<MoshiActivityAttributes.ContentState>) throws -> any SessionActivityCard = {
        try Activity.request(attributes: $0, content: $1, pushType: .token)
    }
    var registerForPush: () -> Void = { UIApplication.shared.registerForRemoteNotifications() }
    var alertToken: () -> String? = { MoshiNotificationDelegate.token }
    var now: () -> ContinuousClock.Instant = { .now }
}

/// Revocation is per paired device. Persist only the opaque pairing keys so a
/// restart can resume removal when the corresponding client reconnects.
@MainActor final class SessionNotificationRevocations {
    private static let defaultsKey = "Moshi.pendingNotificationRemovals"
    private let defaults: UserDefaults
    private let remove: @MainActor (MacClient) async throws -> Void
    private let delays: [Duration]
    private(set) var pending: Set<String>
    private var clients: [String: MacClient] = [:]
    private var active: Set<String> = []
    private var repeatAfterActive: Set<String> = []
    private var delayed: [String: Task<Void, Never>] = [:]

    init(defaults: UserDefaults = .standard, delays: [Duration] = [.seconds(2), .seconds(8), .seconds(30)],
         remove: @escaping @MainActor (MacClient) async throws -> Void = {
             let response = try await $0.mobileFeature(.notificationRemove)
             guard response["removed"].bool || response["ok"].bool else { throw MacError.invalidResponse }
         }) {
        self.defaults = defaults
        self.delays = delays
        self.remove = remove
        pending = Set(defaults.stringArray(forKey: Self.defaultsKey) ?? [])
    }

    func enqueue(_ client: MacClient) {
        guard !client.isUplink else { return }
        let key = client.pairingCacheKey
        clients[key] = client
        if pending.insert(key).inserted { defaults.set(pending.sorted(), forKey: Self.defaultsKey) }
        // A register response arriving during a removal requires another
        // removal even if the older one subsequently succeeds.
        if active.contains(key) { repeatAfterActive.insert(key) }
    }

    func retry(using client: MacClient?) async {
        if let client, !client.isUplink, pending.contains(client.pairingCacheKey) {
            clients[client.pairingCacheKey] = client
        }
        for key in Array(clients.keys) { await attempt(key, index: 0) }
    }

    private func attempt(_ key: String, index: Int) async {
        guard let client = clients[key], active.insert(key).inserted else { return }
        delayed.removeValue(forKey: key)?.cancel()
        let removed: Bool
        do {
            try await remove(client)
            removed = true
        } catch { removed = false }
        active.remove(key)
        if repeatAfterActive.remove(key) != nil {
            await attempt(key, index: 0)
        } else if removed {
            clients[key] = nil
            pending.remove(key)
            defaults.set(pending.sorted(), forKey: Self.defaultsKey)
        } else if delays.indices.contains(index) {
            let delay = delays[index]
            delayed[key] = Task { [weak self] in
                do { try await Task.sleep(for: delay) } catch { return }
                self?.delayed[key] = nil
                await self?.attempt(key, index: index + 1)
            }
        }
    }
}

@Observable @MainActor final class SessionActivity {
    static let shared = SessionActivity()
    static var expectedHostID: String?
    private let system: SessionActivitySystem
    let revocations: SessionNotificationRevocations

    init(system: SessionActivitySystem = .init(), revocations: SessionNotificationRevocations = .init()) {
        self.system = system
        self.revocations = revocations
    }

    var status: String?
    private var tokenTasks: [String: Task<Void, Never>] = [:]
    private var registered: Set<String> = []
    private var currentMac: String?
    private var currentSession: String?
    private var requestedAPNsToken = false
    private var registrationClient: MacClient?
    @ObservationIgnored private var registrationGeneration = UUID()
    private var busy = false
    private var needsUpdate = false
    private var enabled = false
    @ObservationIgnored private var waitingApprovalSessionIDs: Set<String> = []
    @ObservationIgnored private var pushSupport: (generation: UUID, configured: Bool, expires: ContinuousClock.Instant)?
    @ObservationIgnored private var completion = SessionActivityCompletion()
    @ObservationIgnored private var completionTask: Task<Void, Never>?
    /// The Agent's closing words per finished turn, read once from its record.
    private var summaries: [String: String] = [:]
    /// While the Agent works: when it started and what it last said.
    private var workingSince: [String: Date] = [:]
    private var liveWords: [String: (text: String, at: Date)] = [:]
    func disable(client: MacClient? = nil) async {
        enabled = false
        pushSupport = nil
        resetCompletion()
        resetRegistrations()
        currentSession = nil; requestedAPNsToken = false
        let registeredClient = registrationClient
        registrationClient = nil
        if let registeredClient { revocations.enqueue(registeredClient) }
        if let client { revocations.enqueue(client) }
        for activity in system.cards() { await activity.endImmediately() }
        if registeredClient != nil || client != nil { await revocations.retry(using: client) }
    }

    private func resetRegistrations() {
        registrationGeneration = UUID()
        for task in tokenTasks.values { task.cancel() }
        tokenTasks.removeAll()
        registered.removeAll()
    }

    private func resetCompletion() {
        completionTask?.cancel()
        completionTask = nil
        completion = SessionActivityCompletion()
    }

    func update(_ store: WorkspaceStore) async {
        enabled = store.preferences.liveActivityEnabled == true
        guard !busy else { needsUpdate = true; return }
        busy = true
        defer {
            busy = false
            if needsUpdate {
                needsUpdate = false
                Task { await update(store) }
            }
        }
        let generation = store.connectionGeneration
        let sessions = store.sessions
        let waiting = Set(sessions.lazy.filter { AgentActivity($0.state) == .waiting }.map(\.id))
        if !waiting.isSubset(of: waitingApprovalSessionIDs) {
            MoshiHaptics.play(.approvalArrived)
        }
        waitingApprovalSessionIDs = waiting
        await NotificationDismissalLedger.shared.reconcileWithSystem(sessions: sessions)
        guard generation == store.connectionGeneration else { return }
        guard enabled, let client = store.macClient else {
            await disable()
            return
        }
        if currentMac != client.credentials.fingerprint {
            resetCompletion()
            resetRegistrations()
            // Session IDs are local to a Mac. Never reuse another Mac's transcript or start time.
            workingSince.removeAll()
            liveWords.removeAll()
            summaries.removeAll()
            currentMac = client.credentials.fingerprint
            for activity in system.cards() where !activity.attributes.isBot && activity.attributes.macFingerprint != currentMac {
                await activity.endImmediately()
            }
        }
        guard store.preferences.lastTerminalMacFingerprint == client.credentials.fingerprint,
              let id = store.preferences.lastTerminalSessionID, let session = store.session(id) else {
            resetCompletion()
            return
        }
        if currentSession != id {
            resetCompletion()
            currentSession = id
            resetRegistrations()
        }
        if !requestedAPNsToken {
            requestedAPNsToken = true
            system.registerForPush()
        }
        let wasFinished = completion.finished
        let (rawState, wakeAt) = completion.observe(session, online: store.connectionError == nil, now: system.now())
        let finished = completion.finished
        if !finished || !wasFinished { summaries[id] = nil }
        completionTask?.cancel()
        completionTask = wakeAt.map { deadline in
            Task {
                do { try await ContinuousClock().sleep(until: deadline) } catch { return }
                guard UIApplication.shared.applicationState == .active else { return }
                await update(store)
            }
        }
        // The card follows the Agent while it works, waits for a choice, or has
        // just ended its turn. A quiet or lost session shows no card.
        let activityState = AgentActivity(rawState)
        if activityState == .working { if workingSince[id] == nil { workingSince[id] = Date(); liveWords[id] = nil } }
        else { workingSince[id] = nil }
        let shown: String? = activityState == .waiting ? "需要你确认" : finished ? "本轮已完成" : activityState == .working ? "处理中" : nil
        var detail: String?
        var approval: ActivityApproval?
        if activityState == .waiting { (detail, approval) = await Self.pendingAsk(store, session) }
        else if finished {
            if summaries[id] == nil { summaries[id] = await Self.closingWords(store, session) ?? "" }
            detail = summaries[id].flatMap { $0.isEmpty ? nil : $0 }
        } else if activityState == .working {
            // What the Agent last said, read from its record at most every 15 seconds.
            if (liveWords[id]?.at).map({ Date().timeIntervalSince($0) > 15 }) ?? true {
                liveWords[id] = (await Self.closingWords(store, session) ?? "", Date())
            }
            detail = liveWords[id].flatMap { $0.text.isEmpty ? nil : $0.text }
        }
        guard generation == store.connectionGeneration, enabled, currentSession == id,
              let topology = await store.topology(for: store.topologyRevision),
              generation == store.connectionGeneration else { return }
        let task = store.workTasks.first { $0.sessionID == id }
        let hostName = store.host(session.hostID)?.name
        let dirName = (session.directory as NSString).lastPathComponent
        let worktreeBranch = topology.sessionsByID[id]?.worktree?.branch
        let location = worktreeBranch.flatMap { $0.isEmpty ? nil : $0 } ?? dirName
        let context = [hostName, location].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        let fallbackHeadline: String? = switch activityState {
        case .waiting: "正在等待你的操作确认"
        case .working: "正在分析上下文并执行任务…"
        default: finished ? "本轮任务已完成，点开查看结果" : nil
        }
        let state = MoshiActivityAttributes.ContentState(
            status: shown ?? activityState.label,
            state: rawState,
            updatedAt: Date().timeIntervalSince1970,
            detail: detail ?? fallbackHeadline,
            context: context.isEmpty ? nil : context,
            startedAt: workingSince[id]?.timeIntervalSince1970,
            approval: approval
        )
        do {
            let configured: Bool
            if client.isUplink {
                configured = false
                status = "已连接 Linux 直连节点（实时状态更新由中继推送唤醒提供）"
            } else {
                if let cache = pushSupport, cache.generation == generation, cache.expires > system.now() {
                    configured = cache.configured
                } else {
                    let support = try await client.mobileFeature(.notificationStatus)
                    guard enabled, generation == store.connectionGeneration else { return }
                    configured = support["configured"].bool
                    pushSupport = (generation, configured, system.now().advanced(by: .seconds(60)))
                }
                guard !needsUpdate, enabled, generation == store.connectionGeneration else { return }
                status = configured ? "锁屏由 Mac 更新" : "前台更新已开启；Mac 尚未配置 APNs，后台状态会标记过期"
            }
            let cards = system.cards()
            for old in cards where !old.attributes.isBot && (old.attributes.sessionID != id || shown == nil) {
                tokenTasks.removeValue(forKey: old.id)?.cancel(); await old.endImmediately()
            }
            if shown == nil {
                if configured, let token = system.alertToken() { try await register(token, kind: "alert", session: session, client: client) }
                return
            }
            let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(45))
            let activity: any SessionActivityCard
            if let existing = cards.first(where: { !$0.attributes.isBot && $0.attributes.sessionID == id && $0.attributes.macFingerprint == client.credentials.fingerprint }) {
                activity = existing
                await existing.display(content)
            } else {
                let scheme = Bundle.main.object(forInfoDictionaryKey: "MoshiURLScheme") as? String ?? "moshi"
                activity = try system.request(
                    MoshiActivityAttributes(
                        sessionID: id,
                        hostID: session.hostID,
                        title: task?.title ?? session.name,
                        macFingerprint: client.credentials.fingerprint,
                        scheme: scheme,
                        agentType: session.agentType ?? task?.assistant,
                        hostName: hostName,
                        branch: location.isEmpty ? nil : location
                    ),
                    content
                )
            }
            if configured, tokenTasks[activity.id] == nil {
                tokenTasks[activity.id] = Task { @MainActor in
                    await activity.watchTokens { token in
                        guard !Task.isCancelled else { return }
                        do { try await self.register(token.pushTokenHex, kind: "activity", session: session, client: client) }
                        catch { self.status = "锁屏推送注册失败：\(error.localizedDescription)" }
                    }
                }
            }
            // Retry registration after a transient network failure even when
            // ActivityKit has not rotated its token.
            if configured, let token = activity.pushToken {
                try await register(token.pushTokenHex, kind: "activity", session: session, client: client)
            }
            if configured, let token = system.alertToken() { try await register(token, kind: "alert", session: session, client: client) }
        } catch { status = error.localizedDescription }
    }
    /// The permission the Agent waits for, as the home page's attention card words it,
    /// and the request itself when the Mac can answer it by pressing a verified key.
    private static func pendingAsk(_ store: WorkspaceStore, _ session: TerminalSession) async -> (text: String?, approval: ActivityApproval?) {
        guard store.capabilities.contains("mobile:session-approval"),
              let approval = try? await store.command("mobile:session-approval", input: ["hostId": .string(session.hostID), "sessionId": .string(session.id)]),
              approval["open"].bool else { return (nil, nil) }
        let answer = approval["canAnswer"].bool ? approval["permissionSeq"].number.map { ActivityApproval.session(hostID: session.hostID, sessionID: session.id, permissionSeq: $0) } : nil
        let tool = approval["tool"].string ?? ""
        let summary = AgentToolSummary(name: tool, input: approval["input"].string ?? "")
        if !summary.detail.isEmpty { return (tool.isEmpty ? summary.detail : "\(tool)：\(summary.detail)", answer) }
        return (tool.isEmpty ? nil : tool, answer)
    }
    /// The first lines of the Agent's last reply, from the tail of its record.
    private static func closingWords(_ store: WorkspaceStore, _ session: TerminalSession) async -> String? {
        guard store.capabilities.contains("mobile:session-chat"),
              let page = try? await store.command("mobile:session-chat", input: ["hostId": .string(session.hostID), "sessionId": .string(session.id), "cursor": .string(#"{"tail":65536}"#)]) else { return nil }
        var transcript = AgentTranscript()
        guard (try? transcript.apply(page)) != nil, let last = transcript.entries.last(where: { $0.kind == "assistant" && !$0.text.isEmpty }) else { return nil }
        return BotActivity.plainLine(last.text)
    }
    private func register(_ token: String, kind: String, session: TerminalSession, client: MacClient) async throws {
        let key = "\(client.credentials.deviceID):\(session.id):\(kind):\(token)"
        guard !registered.contains(key) else { return }
        guard enabled, currentSession == session.id, currentMac == client.credentials.fingerprint else { return }
        guard !revocations.pending.contains(client.pairingCacheKey) else { return }
        let generation = registrationGeneration
        registrationClient = client
        #if DEBUG
        let sandbox = true
        #else
        let sandbox = false
        #endif
        _ = try await client.mobileFeature(.notificationRegister, input: ["bundle": .string(Bundle.main.bundleIdentifier ?? ""),
            "sandbox": .bool(sandbox), "hostID": .string(session.hostID), "sessionID": .string(session.id), "kind": .string(kind), "token": .string(token)])
        guard generation == registrationGeneration, enabled, !Task.isCancelled,
              currentSession == session.id, currentMac == client.credentials.fingerprint else {
            revocations.enqueue(client)
            registered = []
            await revocations.retry(using: client)
            return
        }
        registered.insert(key)
    }
}

struct SessionNotificationSettings: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(WorkspaceStore.self) private var store
    @State private var error: String?
    var body: some View {
        List { Group {
            Section {
                // The label stays a single line of text: UI tests find this switch by that exact label.
                Toggle(isOn: Binding(get: { store.preferences.liveActivityEnabled == true }, set: { enabled in
                    let client = store.macClient
                    store.preferences.liveActivityEnabled = enabled
                    Task {
                        if enabled {
                            do {
                                _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
                                UIApplication.shared.registerForRemoteNotifications()
                            } catch { self.error = error.localizedDescription }
                        } else {
                            await SessionActivity.shared.disable(client: client)
                        }
                        await SessionActivity.shared.update(store)
                    }
                })) { rowTitle("锁屏状态与会话提醒") }.tint(palette.switchOn)
                if let status = SessionActivity.shared.status { note(status, color: palette.secondary) }
                if let error { note(error, color: palette.bad).accessibilityLabel("错误：\(error)") }
            } footer: {
                EloSettingsSectionFooter("跟随最近打开的会话，以及正在运行或等你确认的 Bot 任务（最多 3 个），显示进度。点击锁屏卡片回到对应会话或 Bot 对话。完成提醒表示 Agent 本轮结束，不代表任务验收通过。")
            }
            Section {
                Toggle(isOn: Binding(get: { store.preferences.botNotificationsEnabled != false }, set: { store.preferences.botNotificationsEnabled = $0 })) {
                    VStack(alignment: .leading, spacing: 2) {
                        rowTitle("Bot 提醒")
                        Text("回复完、任务做完或等你时通知").font(EloTypography.settingsSubtitle).foregroundStyle(palette.secondary)
                            .lineSpacing(1.5).fixedSize(horizontal: false, vertical: true)
                    }.padding(.vertical, 2)
                }.tint(palette.switchOn).accessibilityIdentifier("my.botNotifications")
            } footer: { EloSettingsSectionFooter("App 在前台或刚切走的半分钟内由手机提醒；完全退到后台后的提醒需要 Mac 配置苹果推送。") }
            NotificationRulesSections()
        }.listRowBackground(palette.settingsCard) }
        .eloSettingsListChrome()
        .navigationTitle("通知与灵动岛").navigationBarTitleDisplayMode(.inline)
    }

    private func rowTitle(_ text: String) -> some View {
        Text(text).font(EloTypography.settingsRow).tracking(EloTypography.settingsRowTracking).foregroundStyle(palette.ink)
    }
    /// A line of status or error under the switch it belongs to.
    private func note(_ text: String, color: Color) -> some View {
        Text(text).font(EloTypography.settingsValue).foregroundStyle(color)
            .lineSpacing(1.5).fixedSize(horizontal: false, vertical: true)
    }
}

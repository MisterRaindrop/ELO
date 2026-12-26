import SwiftUI
import MoshiCore

/// Read an older slice without disturbing the live cursor, delivery queue or approval state.
/// Only a matching slice is published. The moving window also bounds unsuccessful searches.
struct HistorySearchOperation: Sendable {
    struct Window: Sendable {
        let transcript: AgentTranscript
        let projection: ChatTranscriptPresentation

        init(_ transcript: AgentTranscript) {
            self.transcript = transcript
            projection = ChatTranscriptPresentation(entries: transcript.entries)
        }

        @concurrent func prepending(_ page: JSONValue) async throws -> Self {
            var next = transcript
            try next.apply(page)
            guard next.beforeOffset != transcript.beforeOffset else { throw MacError.invalidResponse }
            return Self(next.historyWindow(limit: AgentTranscript.maxPreservedHistoryRecords))
        }
    }

    private struct Cursor: Hashable {
        let identity: String
        let beforeOffset: Int
    }

    let targetID: String
    var maxPages = 48

    @concurrent func find(in live: AgentTranscript,
                          fetch: @MainActor @Sendable (Int) async throws -> JSONValue) async throws -> Window? {
        var window = live.historyWindow(limit: 1_024)
        var visited = Set<Cursor>()
        var emptyPages = 0
        while let offset = window.beforeOffset, offset > 0, visited.count < maxPages,
              visited.insert(Cursor(identity: window.identity, beforeOffset: offset)).inserted {
            try Task.checkCancellation()
            let page = try await fetch(offset)
            try Task.checkCancellation()
            guard page["available"].bool, page["mode"].string == "older",
                  page["identity"].string == window.identity, !page["reset"].bool else { return nil }
            let count = window.entries.count
            try window.apply(page)
            guard let next = window.beforeOffset, next < offset else { return nil }
            if window.entries.contains(where: { $0.id == targetID }) {
                return Window(window.historyWindow(limit: 2_000, including: targetID))
            }
            emptyPages = window.entries.count <= count ? emptyPages + 1 : 0
            guard emptyPages < 2 else { return nil }
            window = window.historyWindow(limit: 1_024)
        }
        return nil
    }
}

/// The live Agent behind one tmux session: its transcript, the open
/// permission prompt and the messages queued for its next turn. The chat and
/// terminal share it so they show the same prompt.
@Observable @MainActor final class AgentSessionModel {
    @ObservationIgnored private var rawTranscript = AgentTranscript()
    private var publishedState = "unknown"
    private var publishedAgent = ""
    private var publishedModel = ""
    private var publishedIdentity = ""
    private var publishedTruncated = false

    var transcriptState: String { publishedState }
    var transcriptAgent: String { publishedAgent }
    var transcriptModel: String { publishedModel }
    var transcriptIdentity: String { publishedIdentity }
    var transcriptTruncated: Bool { publishedTruncated }

    var transcript: AgentTranscript {
        get {
            // Preserve the full snapshot while observing only what the chat can display.
            _ = (publishedState, publishedAgent, publishedModel, publishedIdentity, publishedTruncated, transcriptEntriesRevision)
            return rawTranscript
        }
        set {
            if newValue.identity != rawTranscript.identity { closeHistoryWindow() }
            previewCatchUp = nil
            let presentation = newValue.entries == rawTranscript.entries ? nil : ChatTranscriptPresentation(
                entries: newValue.entries, previous: projection
            )
            publishTranscript(newValue, presentation: presentation)
        }
    }
    private var projection = ChatTranscriptPresentation()
    private var historyWindow: HistorySearchOperation.Window?
    private var visibleProjection: ChatTranscriptPresentation { historyWindow?.projection ?? projection }
    private(set) var searchingHistory = false
    @ObservationIgnored private var searchGeneration = 0
    var showingHistoryWindow: Bool { historyWindow != nil }
    private(set) var canLocateMessage = false

    var cachedBlocks: [ChatBlock] { visibleProjection.blocks }
    var appendedBlockStart: Int? { visibleProjection.appendedAt }
    var changedBlockIndices: Set<Int> { visibleProjection.changedIndices }
    var toolBlockIndices: [Int] { visibleProjection.toolIndices }
    var cachedBlockSignatures: [Int] { visibleProjection.signatures }
    var cachedJumpAnchors: [ChatJumpAnchor] { visibleProjection.anchors }
    var cachedAnchorIndexByID: [String: Int] { visibleProjection.anchorIndexByID }
    var cachedBlockIndexByID: [String: Int] { visibleProjection.blockIndexByID }
    var cachedAnchorInsertionIndexByBlockID: [String: Int] { visibleProjection.anchorInsertionIndexByBlockID }
    private(set) var cachedChoicePrompt: ApprovalChoices.NumberedPrompt?
    private(set) var transcriptEntriesRevision = 0
    private var liveBeforeOffset: Int?
    var beforeOffset: Int? { historyWindow?.transcript.beforeOffset ?? liveBeforeOffset }
    var hasOlder: Bool { (beforeOffset ?? 0) > 0 }
    private(set) var loadingOlder = false
    private(set) var historyError: String?
    @ObservationIgnored var readingHistory = false
    @ObservationIgnored var viewport: ChatTextLayoutEngine.Viewport?
    @ObservationIgnored private var pollGeneration = 0
    private var target: ConversationScope?
    var error: String?
    private(set) var transcriptUnavailable = false
    var sending = false
    var approval: JSONValue?
    var approvalError: String?
    var deciding = false
    /// Task restart identifier retained for callers that explicitly refresh.
    var refresh = 0
    /// The queued message being sent; it can no longer be taken back.
    var inFlightID: String?
    @ObservationIgnored private var approvalGeneration = 0
    @ObservationIgnored private var pollSleep: Task<Void, Never>?
    @ObservationIgnored private var wakePending = false
    @ObservationIgnored private var transcriptGeneration = 0
    @ObservationIgnored private var previewCatchUp: AgentTranscript?
    @ObservationIgnored var saveTranscriptPreview: (@MainActor (AgentTranscript) -> Void)?

    var showingCachedPreview: Bool { !transcriptIdentity.isEmpty && rawTranscript.cursor.isEmpty }

    func hydratePreview(_ cached: SessionInstantCache.Chat) {
        guard rawTranscript.identity.isEmpty, !cached.entries.isEmpty else { return }
        transcript = AgentTranscript(previewEntries: cached.entries, identity: cached.identity)
        previewCatchUp = AgentTranscript()
    }

    func toolGroupSummary(for blockID: String) -> ChatToolGroupSummary? {
        visibleProjection.summaries[blockID]?.withSessionWorking(transcriptState == "working")
    }

    func closeHistoryWindow() {
        searchGeneration &+= 1
        searchingHistory = false
        guard historyWindow != nil else { return }
        historyWindow = nil
        loadingOlder = false
        historyError = nil
        transcriptEntriesRevision &+= 1
        transcriptGeneration &+= 1
    }

    /// Forward polls can trim their own window while this operation is in flight.
    /// Neither a replacement jump nor a changed conversation may publish a stale result.
    func locateMessage(_ id: String,
                       fetch: @MainActor @Sendable (Int) async throws -> JSONValue) async throws -> Bool {
        searchGeneration &+= 1
        let generation = searchGeneration
        searchingHistory = true
        defer { if searchGeneration == generation { searchingHistory = false } }
        if visibleProjection.blockIndexByID[id] != nil { return true }
        if projection.blockIndexByID[id] != nil {
            closeHistoryWindow()
            return true
        }
        let result = try await HistorySearchOperation(targetID: id).find(in: rawTranscript) { offset in
            guard generation == self.searchGeneration else { throw CancellationError() }
            return try await fetch(offset)
        }
        try Task.checkCancellation()
        guard generation == searchGeneration else { throw CancellationError() }
        guard let result else { return false }
        historyWindow = result
        historyError = nil
        loadingOlder = false
        transcriptEntriesRevision &+= 1
        transcriptGeneration &+= 1
        return true
    }

    /// Enqueue on the polling lane. A second drag while the read is in flight
    /// cannot request the same boundary twice or race the forward cursor.
    func requestOlder() {
        guard hasOlder, !loadingOlder, !searchingHistory, !transcriptUnavailable else { return }
        readingHistory = true
        historyError = nil
        loadingOlder = true
        wake()
    }

    func transcriptRequest(hostID: String, sessionID: String) -> JSONValue {
        let cursor = previewCatchUp?.cursor ?? rawTranscript.cursor
        var input: [String: JSONValue] = [
            "hostId": .string(hostID), "sessionId": .string(sessionID), "cursor": .string(cursor)
        ]
        if loadingOlder, let beforeOffset, beforeOffset > 0 {
            input["beforeOffset"] = .number(Double(beforeOffset))
            input["identity"] = .string(rawTranscript.identity)
        } else if cursor.isEmpty {
            input["tail"] = true
        }
        return .object(input)
    }

    func applyTranscriptPage(_ page: JSONValue, isCurrent: () -> Bool = { true }) async throws {
        let generation = transcriptGeneration
        if page["mode"].string == "older", let historyWindow {
            let window = try await historyWindow.prepending(page)
            try Task.checkCancellation()
            guard generation == transcriptGeneration, isCurrent() else { throw CancellationError() }
            self.historyWindow = window
            loadingOlder = false
            transcriptEntriesRevision &+= 1
            transcriptGeneration &+= 1
            return
        }
        let publication = try await ChatTranscriptPresentation.applying(
            page, to: previewCatchUp ?? rawTranscript, visible: rawTranscript,
            projection: projection, preservingHistory: readingHistory && historyWindow == nil,
            viewport: historyWindow == nil ? viewport : nil
        )
        try Task.checkCancellation()
        guard generation == transcriptGeneration, isCurrent() else { throw CancellationError() }
        if case let .forward(change, delta) = publication {
            try rawTranscript.applyForward(change)
            if let delta { projection.apply(delta) }
            publishState(rawTranscript, changed: delta != nil)
            if delta != nil { saveTranscriptPreview?(rawTranscript) }
            return
        }
        guard case let .replace(next, presentation, deferPublication) = publication else { return }
        if deferPublication {
            previewCatchUp = next
            transcriptGeneration += 1
            return
        }
        let identityChanged = next.identity != rawTranscript.identity
        let replacingPreview = previewCatchUp != nil
        previewCatchUp = nil
        if page["mode"].string == "older", loadingOlder { loadingOlder = false }
        if identityChanged || page["mode"].string == "tail" || page["reset"].bool {
            closeHistoryWindow()
            readingHistory = false
            loadingOlder = false
            historyError = nil
            if approval != nil { approval = nil }
            approvalGeneration += 1
        }
        publishTranscript(next, presentation: presentation)
        if page["mode"].string != "older", presentation != nil || replacingPreview || identityChanged {
            saveTranscriptPreview?(next)
        }
    }

    private func publishTranscript(_ next: AgentTranscript, presentation: ChatTranscriptPresentation?) {
        guard presentation != nil || rawTranscript != next else { return }
        rawTranscript = next
        if let presentation { projection = presentation }
        publishState(next, changed: presentation != nil)
    }

    private func publishState(_ next: AgentTranscript, changed: Bool) {
        transcriptGeneration += 1
        if publishedState != next.state { publishedState = next.state }
        if publishedAgent != next.agent { publishedAgent = next.agent }
        if publishedModel != next.currentModel { publishedModel = next.currentModel }
        if publishedIdentity != next.identity { publishedIdentity = next.identity }
        if publishedTruncated != next.truncated { publishedTruncated = next.truncated }
        if liveBeforeOffset != next.beforeOffset { liveBeforeOffset = next.beforeOffset }
        let ready = !next.cursor.isEmpty && (next.beforeOffset != nil || !next.hasMore)
        if canLocateMessage != ready { canLocateMessage = ready }
        if changed { transcriptEntriesRevision += 1 }
        let visibleChoicePrompt = next.cursor.isEmpty ? nil : projection.choicePrompt
        if cachedChoicePrompt != visibleChoicePrompt { cachedChoicePrompt = visibleChoicePrompt }
    }

    /// Warm an already cached session on appearance or palette changes.
    func prewarmRecentMarkdown(dark: Bool, mode: ChatMarkdownCache.PrewarmMode = .nativeProseLayout) {
        let recent = rawTranscript.entries.reversed().lazy
            .filter { $0.kind == "assistant" && !$0.text.isEmpty && $0.text.utf8.count <= ChatTextLayoutEngine.maxNativeBytes }
            .prefix(60)
        if let viewport, mode == .nativeProseLayout {
            ChatTextLayoutEngine.shared.prefetch(items: recent.map { (id: $0.id, text: $0.text) },
                                                 width: viewport.width, dark: dark, category: viewport.category)
        } else if !recent.isEmpty {
            ChatMarkdownCache.shared.prewarmWindow(sources: recent.map(\.text), dark: dark, priority: .utility, mode: mode)
        }
    }

    var waiting: Bool { !transcriptUnavailable && AgentActivity(transcriptState) == .waiting }
    /// An open prompt the Mac can answer by pressing a key.
    var answerableApproval: JSONValue? {
        guard waiting, let approval, approval["open"].bool else { return nil }
        return approval
    }

    /// Ends the current polling delay or skips the next one if a request is in flight.
    func wake() {
        wakePending = true
        pollSleep?.cancel()
    }

    func sleepOrWake(for duration: Duration) async {
        guard !Task.isCancelled else { return }
        if wakePending {
            wakePending = false
            return
        }

        let sleeper = Task<Void, Never> {
            try? await Task.sleep(for: duration)
        }
        pollSleep = sleeper
        await withTaskCancellationHandler {
            await sleeper.value
        } onCancel: {
            sleeper.cancel()
        }
        // A cancelled run may finish its wait after a replacement starts waiting.
        if pollSleep == sleeper {
            pollSleep = nil
            if !Task.isCancelled { wakePending = false }
        }
    }

    /// Also distinguishes A -> B -> A when the first A's command completes late.
    @discardableResult
    func beginPolling(pairingKey: String, sessionID: String, hostID: String = "") -> Int {
        pollGeneration &+= 1
        let next = ConversationScope(pairingKey: pairingKey, hostID: hostID, sessionID: sessionID)
        if let target, target != next {
            transcript = AgentTranscript()
            error = nil
            approval = nil
            approvalError = nil
            transcriptUnavailable = false
            readingHistory = false
            historyError = nil
            approvalGeneration += 1
        }
        loadingOlder = false
        if target != next { target = next }
        return pollGeneration
    }

    func isPolling(_ generation: Int) -> Bool { pollGeneration == generation }

    func run(store: WorkspaceStore, sessionID: String, isCurrent: () -> Bool = { true },
             allowsActions: () -> Bool = { true }, hasPendingDelivery: () -> Bool = { false },
             catchUp: () -> Bool) async {
        let connection = store.connectionGeneration
        let hostID = store.session(sessionID)?.hostID
        let run = beginPolling(pairingKey: store.macClient?.pairingCacheKey ?? "local",
                               sessionID: sessionID, hostID: hostID ?? "")
        func current() -> Bool {
            !Task.isCancelled && isPolling(run) && connection == store.connectionGeneration && hostID == store.session(sessionID)?.hostID && isCurrent()
        }
        var backgroundPagesRemaining = 3
        while current() {
            guard let session = store.session(sessionID) else { error = "会话已不存在"; return }
            var delay: Duration = allowsActions() ? .seconds(2) : .seconds(30)
            let input = transcriptRequest(hostID: session.hostID, sessionID: sessionID)
            let history = input["beforeOffset"].number != nil
            do {
                let generation = transcriptGeneration
                let page: JSONValue
                do {
                    page = try await store.command("mobile:session-chat", input: input)
                } catch let failure as MacError where input["tail"].bool && [400, 422].contains(failure.statusCode ?? 0) {
                    // Strict old bridges can reject unknown fields. Most simply
                    // ignore tail and return a normal forward page.
                    guard current() else { return }
                    page = try await store.command("mobile:session-chat", input: [
                        "hostId": .string(session.hostID), "sessionId": .string(sessionID), "cursor": ""
                    ])
                }
                guard current() else { return }
                guard generation == transcriptGeneration else { continue }
                if history {
                    guard page["available"].bool else { throw MacError.server(page["reason"].string ?? "无法读取历史记录") }
                    guard page["mode"].string == "older" || page["mode"].string == "tail" else {
                        throw MacError.invalidResponse
                    }
                } else {
                    let unavailable = !page["available"].bool
                    if transcriptUnavailable != unavailable { transcriptUnavailable = unavailable }
                    if unavailable, approval != nil { approval = nil }
                }
                try await applyTranscriptPage(page, isCurrent: current)
                guard current() else { return }
                if history {
                    // Resume the live cursor immediately. Do not act on older pane state.
                    continue
                }
                if error != nil { error = nil }
                if previewCatchUp == nil, allowsActions() || hasPendingDelivery() {
                    await deliverQueued(store: store, sessionID: sessionID)
                    guard current() else { return }
                }
                if previewCatchUp == nil, allowsActions() {
                    await loadApproval(store: store, sessionID: sessionID, isCurrent: current)
                    guard current() else { return }
                }

                let hasMore = (previewCatchUp ?? rawTranscript).hasMore
                if !hasMore { backgroundPagesRemaining = 0 }
                if !allowsActions() {
                    // Only an actual queued delivery competes with the foreground for catch-up pages.
                    delay = hasMore && hasPendingDelivery() ? .seconds(2) : .seconds(30)
                } else if catchUp() {
                    if hasMore { delay = .milliseconds(60) }
                    else if rawTranscript.state == "working" { delay = .milliseconds(1_200) }
                } else if hasMore, backgroundPagesRemaining > 0 {
                    backgroundPagesRemaining -= 1
                    delay = .milliseconds(150)
                }
            } catch is CancellationError {
                guard current() else { return }
            } catch {
                guard current() else { return }
                if history {
                    historyError = error.localizedDescription
                    loadingOlder = false
                } else {
                    self.error = error.localizedDescription
                }
            }
            await sleepOrWake(for: delay)
        }
    }

    func scope(store: WorkspaceStore, sessionID: String) -> ConversationScope? {
        guard let scope = store.conversationScope(sessionID, transcriptIdentity: transcriptIdentity),
              target == nil || target == scope.session else { return nil }
        return scope
    }

    /// Capture before scheduling an async action. A late response must never
    /// acknowledge another pairing, host or incarnation of the same pane.
    func send(_ text: String, store: WorkspaceStore, sessionID: String, transcriptIdentity: String? = nil) async -> Bool {
        guard let destination = scope(store: store, sessionID: sessionID), destination.isAgent,
              transcriptIdentity == nil || transcriptIdentity == destination.transcriptIdentity,
              !sending, !transcriptUnavailable, !showingCachedPreview else { return false }
        let connection = store.connectionGeneration
        let sequence = rawTranscript.sequence
        func current() -> Bool {
            connection == store.connectionGeneration && scope(store: store, sessionID: sessionID) == destination
        }
        sending = true
        defer { sending = false }
        do {
            let result = try await store.command("mobile:session-chat-send", input: ["hostId": .string(destination.hostID),
                "sessionId": .string(sessionID), "identity": .string(rawTranscript.identity),
                "sequence": .number(Double(sequence)), "text": .string(text)])
            guard current() else { return false }
            guard result["sent"].bool else { throw MacError.invalidResponse }
            error = nil
            updateQueue(store: store, sessionID: sessionID) {
                $0.lastSentSequence = sequence
                $0.lastSentIdentity = destination.transcriptIdentity
            }
            wake()
            return true
        } catch {
            guard current() else { return false }
            self.error = "发送结果未确认，文字已保留。请查看原会话后决定是否重发。\n\(error.localizedDescription)"
            return false
        }
    }

    // MARK: Permission prompts

    func loadApproval(store: WorkspaceStore, sessionID: String, isCurrent: () -> Bool = { true }) async {
        guard waiting, store.capabilities.contains("mobile:session-approval"),
              let session = store.session(sessionID) else {
            if approval != nil { approval = nil }
            if approvalError != nil { approvalError = nil }
            return
        }
        guard !deciding else { return }
        let generation = approvalGeneration
        do {
            let next = try await store.command("mobile:session-approval", input: ["hostId": .string(session.hostID), "sessionId": .string(sessionID)])
            // A decision made while this read was in flight wins over its stale answer.
            guard !Task.isCancelled, isCurrent(), generation == approvalGeneration, !deciding else { return }
            if next["permissionSeq"] != approval?["permissionSeq"], approvalError != nil { approvalError = nil }
            if approval != next { approval = next }
        } catch {
            if !Task.isCancelled, isCurrent(), generation == approvalGeneration, approval != nil { approval = nil }
        }
    }
    /// The Mac presses the key only while this same request is open; a changed
    /// prompt comes back as an error and nothing is pressed.
    func decide(_ allow: Bool, store: WorkspaceStore, sessionID: String) async {
        guard !deciding, let session = store.session(sessionID), let seq = approval?["permissionSeq"].number else { return }
        deciding = true
        defer { deciding = false }
        let connection = store.connectionGeneration
        if allow {
            let verified = await BiometricSecurityManager.shared.authenticateForApproval(
                reason: EloL10n.t("Authenticate to approve this remote session action", zh: "验证身份以批准远程会话操作")
            )
            guard verified else { return }
        }
        guard !Task.isCancelled, store.connectionGeneration == connection, approval?["permissionSeq"].number == seq else { return }
        approvalGeneration += 1
        do {
            _ = try await store.command("mobile:session-approval-decide", input: ["hostId": .string(session.hostID),
                "sessionId": .string(sessionID), "permissionSeq": .number(seq), "approve": .bool(allow)])
            approval = nil; approvalError = nil; wake()
        } catch { approvalError = error.localizedDescription }
    }

    // MARK: Queue for the next turn

    /// Keep the old transcript's paused messages accessible for explicit
    /// recovery. Eligibility is checked per message, never inferred from this key.
    func queue(store: WorkspaceStore, sessionID: String) -> AgentMessageQueue? {
        guard let fingerprint = store.macClient?.credentials.fingerprint,
              let key = scope(store: store, sessionID: sessionID)?.session.storageKey,
              let queues = store.preferences.agentMessageQueues,
              let queue = queues[key] ?? queues[sessionID], queue.macFingerprint == fingerprint else { return nil }
        return queue
    }

    func canQueue(store: WorkspaceStore) -> Bool {
        store.macClient != nil && !transcriptUnavailable && !transcriptIdentity.isEmpty && !showingCachedPreview
            && ["working", "waiting", "waiting_permission", "idle"].contains(transcriptState)
    }

    func updateQueue(store: WorkspaceStore, sessionID: String, _ change: (inout AgentMessageQueue) -> Void) {
        guard let fingerprint = store.macClient?.credentials.fingerprint,
              let key = scope(store: store, sessionID: sessionID)?.session.storageKey else { return }
        var queues = store.preferences.agentMessageQueues ?? [:]
        var queue = queue(store: store, sessionID: sessionID) ?? AgentMessageQueue(macFingerprint: fingerprint)
        if queues[key] == nil, queues[sessionID]?.macFingerprint == fingerprint {
            queues.removeValue(forKey: sessionID)
            queue.lastSentSequence = nil
        }
        change(&queue)
        queues[key] = queue.messages.isEmpty && queue.lastSentSequence == nil ? nil : queue
        store.preferences.agentMessageQueues = queues.isEmpty ? nil : queues
    }

    func deliverQueued(store: WorkspaceStore, sessionID: String) async {
        guard !sending, inFlightID == nil, !transcriptUnavailable, !showingCachedPreview,
              let destination = scope(store: store, sessionID: sessionID), destination.isAgent,
              let queue = queue(store: store, sessionID: sessionID), let head = queue.messages.first,
              head.failure == nil else { return }
        let sequence = rawTranscript.sequence
        guard head.matches(destination) else {
            updateQueue(store: store, sessionID: sessionID) {
                $0.failed(head.id, reason: "原会话已变化或身份不明，已暂停发送。可保留或转为当前草稿。")
            }
            return
        }
        if let last = queue.lastSentSequence, sequence < last, queue.lastSentIdentity == destination.transcriptIdentity {
            updateQueue(store: store, sessionID: sessionID) {
                $0.failed(head.id, reason: "会话计数已重置，请核对后转为草稿。")
                $0.lastSentSequence = nil
            }
            return
        }
        guard let message = queue.next(state: rawTranscript.state, sequence: sequence, in: destination) else { return }
        let connection = store.connectionGeneration
        inFlightID = message.id
        defer { inFlightID = nil }
        // This transition cannot wait for the preference debounce. A crash
        // after a successful send must not automatically replay the message.
        updateQueue(store: store, sessionID: sessionID) {
            $0.failed(message.id, reason: "发送结果未确认，请查看原会话后决定重试或删除。")
        }
        await store.flushPersistence()
        guard !Task.isCancelled, connection == store.connectionGeneration,
              scope(store: store, sessionID: sessionID) == destination,
              rawTranscript.sequence == sequence, rawTranscript.state == "idle",
              let current = self.queue(store: store, sessionID: sessionID)?.messages.first,
              current.id == message.id, current.failure != nil, current.matches(destination) else { return }
        guard store.persistenceError == nil else {
            updateQueue(store: store, sessionID: sessionID) {
                $0.failed(message.id, reason: "无法保存发送状态，消息未发送。请修复手机缓存后重试。")
            }
            return
        }
        guard await send(message.text, store: store, sessionID: sessionID, transcriptIdentity: message.transcriptIdentity),
              connection == store.connectionGeneration, scope(store: store, sessionID: sessionID) == destination else { return }
        updateQueue(store: store, sessionID: sessionID) { $0.delivered(message.id, atSequence: sequence) }
    }
}

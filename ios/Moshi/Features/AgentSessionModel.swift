import SwiftUI
import MoshiCore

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
            previewCatchUp = nil
            let presentation = newValue.entries == rawTranscript.entries ? nil : ChatTranscriptPresentation(
                entries: newValue.entries, previous: projection
            )
            publishTranscript(newValue, presentation: presentation)
        }
    }
    private var projection = ChatTranscriptPresentation()
    var cachedBlocks: [ChatBlock] { projection.blocks }
    var appendedBlockStart: Int? { projection.appendedAt }
    var cachedBlockSignatures: [Int] { projection.signatures }
    var cachedJumpAnchors: [ChatJumpAnchor] { projection.anchors }
    var cachedAnchorIndexByID: [String: Int] { projection.anchorIndexByID }
    var cachedBlockIndexByID: [String: Int] { projection.blockIndexByID }
    var cachedAnchorInsertionIndexByBlockID: [String: Int] { projection.anchorInsertionIndexByBlockID }
    private(set) var cachedChoicePrompt: ApprovalChoices.NumberedPrompt?
    private(set) var transcriptEntriesRevision = 0
    private(set) var beforeOffset: Int?
    var hasOlder: Bool { (beforeOffset ?? 0) > 0 }
    private(set) var loadingOlder = false
    private(set) var historyError: String?
    @ObservationIgnored var readingHistory = false
    @ObservationIgnored var viewport: ChatTextLayoutEngine.Viewport?
    @ObservationIgnored private var pollGeneration = 0
    @ObservationIgnored private var target: SessionInstantCache.Key?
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
        projection.summaries[blockID]?.withSessionWorking(transcriptState == "working")
    }

    /// Enqueue on the polling lane. A second drag while the read is in flight
    /// cannot request the same boundary twice or race the forward cursor.
    func requestOlder() {
        guard hasOlder, !loadingOlder, !transcriptUnavailable else { return }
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
        let (next, presentation, deferPublication) = try await ChatTranscriptPresentation.applying(
            page, to: previewCatchUp ?? rawTranscript, visible: rawTranscript,
            projection: projection, preservingHistory: readingHistory, viewport: viewport
        )
        try Task.checkCancellation()
        guard generation == transcriptGeneration, isCurrent() else { throw CancellationError() }
        if deferPublication {
            previewCatchUp = next
            transcriptGeneration += 1
            return
        }
        let identityChanged = next.identity != rawTranscript.identity
        let replacingPreview = previewCatchUp != nil
        previewCatchUp = nil
        if page["mode"].string == "older", loadingOlder { loadingOlder = false }
        if identityChanged || page["mode"].string == "tail" {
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
        transcriptGeneration += 1
        if publishedState != next.state { publishedState = next.state }
        if publishedAgent != next.agent { publishedAgent = next.agent }
        if publishedModel != next.currentModel { publishedModel = next.currentModel }
        if publishedIdentity != next.identity { publishedIdentity = next.identity }
        if publishedTruncated != next.truncated { publishedTruncated = next.truncated }
        if beforeOffset != next.beforeOffset { beforeOffset = next.beforeOffset }
        if let presentation {
            projection = presentation
            transcriptEntriesRevision += 1
        }
        let visibleChoicePrompt = next.cursor.isEmpty ? nil : projection.choicePrompt
        if cachedChoicePrompt != visibleChoicePrompt { cachedChoicePrompt = visibleChoicePrompt }
    }

    /// Warm an already cached session on appearance or palette changes.
    func prewarmRecentMarkdown(dark: Bool) {
        let recent = rawTranscript.entries.reversed().lazy
            .filter { $0.kind == "assistant" && !$0.text.isEmpty }
            .prefix(60)
        if let viewport {
            ChatTextLayoutEngine.shared.prefetch(items: recent.map { (id: $0.id, text: $0.text) },
                                                 width: viewport.width, dark: dark, category: viewport.category)
        } else if !recent.isEmpty {
            ChatMarkdownCache.shared.prewarmWindow(sources: recent.map(\.text), dark: dark, priority: .utility)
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
    func beginPolling(pairingKey: String, sessionID: String) -> Int {
        pollGeneration &+= 1
        let next = SessionInstantCache.Key(pairingKey: pairingKey, sessionID: sessionID)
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
        target = next
        return pollGeneration
    }

    func isPolling(_ generation: Int) -> Bool { pollGeneration == generation }

    func run(store: WorkspaceStore, sessionID: String, isCurrent: () -> Bool = { true },
             allowsActions: () -> Bool = { true }, catchUp: () -> Bool) async {
        let connection = store.connectionGeneration
        let run = beginPolling(pairingKey: store.macClient?.credentials.pairingCacheKey ?? "local", sessionID: sessionID)
        func current() -> Bool {
            !Task.isCancelled && isPolling(run) && connection == store.connectionGeneration && isCurrent()
        }
        var backgroundPagesRemaining = 3
        while current() {
            guard let session = store.session(sessionID) else { error = "会话已不存在"; return }
            var delay: Duration = allowsActions() ? .seconds(2) : .seconds(8)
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
                if allowsActions(), previewCatchUp == nil {
                    await deliverQueued(store: store, sessionID: sessionID)
                    guard current() else { return }
                    await loadApproval(store: store, sessionID: sessionID, isCurrent: current)
                    guard current() else { return }
                }

                let hasMore = (previewCatchUp ?? rawTranscript).hasMore
                if !hasMore { backgroundPagesRemaining = 0 }
                if catchUp() {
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

    /// Returns true when the Mac confirmed the text reached the Agent.
    func send(_ text: String, store: WorkspaceStore, sessionID: String, transcriptIdentity: String? = nil) async -> Bool {
        guard transcriptIdentity == nil || transcriptIdentity == rawTranscript.identity else { return false }
        guard let session = store.session(sessionID), !sending, !transcriptUnavailable else { return false }
        sending = true; defer { sending = false }
        do {
            let result = try await store.command("mobile:session-chat-send", input: ["hostId": .string(session.hostID),
                "sessionId": .string(sessionID), "identity": .string(rawTranscript.identity),
                "sequence": .number(Double(rawTranscript.sequence)), "text": .string(text)])
            guard result["sent"].bool else { throw MacError.invalidResponse }
            error = nil
            updateQueue(store: store, sessionID: sessionID) { $0.lastSentSequence = rawTranscript.sequence }
            wake()
            return true
        } catch {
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

    /// Only messages queued against the currently paired Mac are shown or sent.
    func queue(store: WorkspaceStore, sessionID: String) -> AgentMessageQueue? {
        guard let fingerprint = store.macClient?.credentials.fingerprint,
              let queue = store.preferences.agentMessageQueues?[sessionID], queue.macFingerprint == fingerprint else { return nil }
        return queue
    }
    func canQueue(store: WorkspaceStore) -> Bool {
        store.macClient != nil && !transcriptUnavailable && !transcriptIdentity.isEmpty
            && ["working", "waiting", "waiting_permission", "idle"].contains(transcriptState)
    }
    func updateQueue(store: WorkspaceStore, sessionID: String, _ change: (inout AgentMessageQueue) -> Void) {
        guard let fingerprint = store.macClient?.credentials.fingerprint else { return }
        var queues = store.preferences.agentMessageQueues ?? [:]
        var queue = queues[sessionID].flatMap { $0.macFingerprint == fingerprint ? $0 : nil } ?? AgentMessageQueue(macFingerprint: fingerprint)
        change(&queue)
        queues[sessionID] = queue.messages.isEmpty && queue.lastSentSequence == nil ? nil : queue
        store.preferences.agentMessageQueues = queues.isEmpty ? nil : queues
    }
    /// Sends at most one queued message, only after the Agent reported a new
    /// idle turn. A failure stays on the message; nothing is resent on its own.
    private func deliverQueued(store: WorkspaceStore, sessionID: String) async {
        guard !sending, let client = store.macClient, let session = store.session(sessionID),
              let message = queue(store: store, sessionID: sessionID)?.next(state: rawTranscript.state, sequence: rawTranscript.sequence) else { return }
        if let identity = message.transcriptIdentity, identity != rawTranscript.identity {
            updateQueue(store: store, sessionID: sessionID) {
                $0.failed(message.id, reason: "访客留言属于原会话记录，当前 Agent 会话已变化。")
            }
            return
        }
        sending = true; inFlightID = message.id; defer { sending = false; inFlightID = nil }
        let sequence = rawTranscript.sequence
        do {
            let result = try await store.command("mobile:session-chat-send", input: ["hostId": .string(session.hostID),
                "sessionId": .string(sessionID), "identity": .string(rawTranscript.identity),
                "sequence": .number(Double(sequence)), "text": .string(message.text)])
            guard result["sent"].bool else { throw MacError.invalidResponse }
            guard store.macClient === client else { return }
            updateQueue(store: store, sessionID: sessionID) { $0.delivered(message.id, atSequence: sequence) }
            wake()
        } catch {
            guard store.macClient === client else { return }
            updateQueue(store: store, sessionID: sessionID) { $0.failed(message.id, reason: "发送结果未确认，请查看原会话后决定重试或删除。\(error.localizedDescription)") }
        }
    }
}

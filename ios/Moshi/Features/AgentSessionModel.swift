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

        @concurrent static func earlierInRecord(_ transcript: AgentTranscript) async -> Self? {
            transcript.earlierRecordWindow().map(Self.init)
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
        if live.hasEarlierInRecord {
            let local = live.historyWindow(limit: 2_000, including: targetID)
            if local.entries.contains(where: { $0.id == targetID }) { return Window(local) }
        }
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
    private var publishedAgentSessionID: String?
    private var publishedTruncated = false
    private(set) var contextUsage: AgentContextUsage?
    private(set) var availableCommands: [AgentSlashCommand] = []
    private(set) var isCompacting = false
    @ObservationIgnored private var compaction: AgentCompaction?
    @ObservationIgnored private var compactTimeout: Task<Void, Never>?

    var transcriptState: String { publishedState }
    var transcriptAgent: String { publishedAgent }
    var transcriptModel: String { publishedModel }
    var transcriptIdentity: String { publishedIdentity }
    var transcriptTruncated: Bool { publishedTruncated }

    var transcript: AgentTranscript {
        get {
            // Preserve the full snapshot while observing only what the chat can display.
            _ = (publishedState, publishedAgent, publishedModel, publishedIdentity, publishedAgentSessionID, publishedTruncated, transcriptEntriesRevision, contextUsage, availableCommands)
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

    var planSteps: [ChatPlanStepModel] { structuredPlan ?? projection.planSteps }
    private var structuredPlan: [ChatPlanStepModel]?
    private var structuredTurnDiff: ChatTurnDiffModel?
    private var hasStructuredDiff = false
    var turnDiff: ChatTurnDiffModel? { hasStructuredDiff ? structuredTurnDiff : projection.reportedTurnDiff }
    private(set) var pendingPromptCount = 0
    private(set) var artifactSubmissions = ChatArtifactSubmissions()
    var artifactIndices: Set<Int> { visibleProjection.artifactIndices }
    var chatTurns: [ChatTurnNode] { visibleProjection.turns }
    var completedTurnEnds: Set<String> { visibleProjection.completedAssistantIDs }
    var lastAssistantID: String? { visibleProjection.lastAssistantID }
    var settledAssistantID: String? {
        guard !showingCachedPreview, !showingHistoryWindow, !effectiveWaiting, !effectiveWorking else { return nil }
        return lastAssistantID
    }

    func isTurnEnd(_ id: String) -> Bool {
        completedTurnEnds.contains(id) || id == settledAssistantID
    }

    var cachedBlocks: [ChatBlock] { visibleProjection.blocks }
    var appendedBlockStart: Int? { visibleProjection.appendedAt }
    var blockOverlap: ChatTranscriptPresentation.Overlap? { visibleProjection.overlap }
    var changedBlockIndices: Set<Int> { visibleProjection.changedIndices }
    var tailProcessIndex: Int? { visibleProjection.tailProcessIndex }
    var cachedBlockSignatures: [Int] { visibleProjection.signatures }
    var cachedJumpAnchors: [ChatJumpAnchor] { visibleProjection.anchors }
    var cachedAnchorIndexByID: [String: Int] { visibleProjection.anchorIndexByID }
    var cachedBlockIndexByID: [String: Int] { visibleProjection.blockIndexByID }
    var cachedAnchorInsertionIndexByBlockID: [String: Int] { visibleProjection.anchorInsertionIndexByBlockID }
    private(set) var cachedChoicePrompt: ApprovalChoices.NumberedPrompt?
    private(set) var transcriptEntriesRevision = 0
    private var historyEntriesRevision = 0
    var visibleEntriesRevision: Int { showingHistoryWindow ? historyEntriesRevision : transcriptEntriesRevision }
    private var liveEarlierInRecord = false
    private var hasEarlierInRecord: Bool { historyWindow?.transcript.hasEarlierInRecord ?? liveEarlierInRecord }
    private var liveBeforeOffset: Int?
    var beforeOffset: Int? { historyWindow?.transcript.beforeOffset ?? liveBeforeOffset }
    var hasOlder: Bool { hasEarlierInRecord || (beforeOffset ?? 0) > 0 }
    private(set) var loadingOlder = false
    private(set) var historyError: String?
    @ObservationIgnored var readingHistory = false
    @ObservationIgnored var viewport: ChatTextLayoutEngine.Viewport?
    @ObservationIgnored private var pollGeneration = 0
    private var target: ConversationScope?
    var error: String?
    private(set) var transcriptUnavailable = false
    var sending = false
    var approval: JSONValue? {
        didSet {
            if oldValue?["open"].bool != approval?["open"].bool { updateTurn() }
        }
    }
    var approvalError: String?
    var deciding = false
    /// Task restart identifier retained for callers that explicitly refresh.
    var refresh = 0
    /// The queued message being sent; it can no longer be taken back.
    var inFlightID: String?
    var queueError: String?
    @ObservationIgnored var deliveryFinished: (() -> Void)?
    @ObservationIgnored private var approvalGeneration = 0
    @ObservationIgnored private var lastTranscriptProgressAt: ContinuousClock.Instant = .now
    @ObservationIgnored private var lastPromptReadAt: ContinuousClock.Instant?
    @ObservationIgnored private var lastPromptPollKey: String?
    @ObservationIgnored private var pollSleep: Task<Void, Never>?
    @ObservationIgnored private var wakePending = false
    @ObservationIgnored private var transcriptGeneration = 0
    @ObservationIgnored private var previewCatchUp: AgentTranscript?
    @ObservationIgnored var saveTranscriptPreview: (@MainActor (AgentTranscript) -> Void)?

    private(set) var showingCachedPreview = false

    func hydratePreview(_ cached: SessionInstantCache.Chat) {
        guard rawTranscript.identity.isEmpty, !cached.entries.isEmpty else { return }
        transcript = AgentTranscript(previewEntries: cached.entries, identity: cached.identity, agentSessionID: cached.agentSessionID)
        previewCatchUp = AgentTranscript()
    }

    private(set) var disclosures = ChatDisclosureStore()
    private(set) var activeTurn: ChatActiveTurnModel?
    var activeTurnStartedAt: Double? { activeTurn?.startedAt }
    private(set) var lastTurn: ChatTurnResultModel?
    private(set) var interrupting = false
    @ObservationIgnored private var interruptedTurnID: String?

    func tailProcess(cwd: String?) -> ChatProcessRow? {
        guard !showingHistoryWindow, !showingCachedPreview, !transcriptUnavailable else { return nil }
        let status = effectiveWaiting ? "waiting" : effectiveWorking ? "working" : "idle"
        return projection.tail(status: status, activeTurn: activeTurn, lastTurn: lastTurn, cwd: cwd)
    }

    /// Pane sequence numbers also change for hooks within a turn. Use the
    /// user event as the clock anchor and pause it across prompt redraws.
    private func updateTurn(now: Date = .now) {
        guard !showingCachedPreview, !transcriptUnavailable, !publishedIdentity.isEmpty else { return }
        let ms = now.timeIntervalSince1970 * 1_000
        guard publishedState == "working" || waiting || answerableApproval != nil else {
            if let activeTurn {
                let stopped = interruptedTurnID == activeTurn.id || ["stopped", "interrupted"].contains(publishedState)
                let status = stopped ? "interrupted" : publishedState == "failed" ? "failed" : "done"
                lastTurn = .init(status: status, endedAt: now.ISO8601Format(Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
                self.activeTurn = nil
                interruptedTurnID = nil
            }
            return
        }
        let user = rawTranscript.entries.last { $0.kind == "user" && $0.text.contains { !$0.isWhitespace } }
        let prior = activeTurn.flatMap { $0.userEventId == user?.id ? $0 : nil }
        let last = rawTranscript.entries.last
        let id = last?.turnId ?? user?.turnId ?? prior?.id ?? user?.id ?? publishedIdentity
        let first = user ?? rawTranscript.entries.first
        let since = prior?.startedAt ?? first?.sessionStartMilliseconds ?? ms
        var waited = prior?.waitedMs ?? 0
        let paused = waiting || answerableApproval != nil || hasPendingQuestionTool
        if !paused, let start = prior?.waitingSince { waited += max(0, ms - start) }
        let turn = ChatActiveTurnModel(id: id, userEventId: user?.id, startedAt: since,
                                       waitingSince: paused ? prior?.waitingSince ?? ms : nil, waitedMs: waited)
        if activeTurn != turn { activeTurn = turn }
        if lastTurn != nil { lastTurn = nil }
    }

    func didRequestInterrupt() {
        interruptedTurnID = activeTurn?.id
    }

    func interrupt(store: WorkspaceStore, sessionID: String) async {
        guard !interrupting, !showingCachedPreview, !transcriptUnavailable, effectiveWorking || effectiveWaiting,
              let destination = scope(store: store, sessionID: sessionID), destination.isAgent,
              let turn = activeTurn, store.capabilities.contains("mobile:session-chat-interrupt") else { return }
        let connection = store.connectionGeneration
        let sequence = rawTranscript.sequence
        func current() -> Bool {
            connection == store.connectionGeneration && scope(store: store, sessionID: sessionID) == destination
                && activeTurn?.id == turn.id && !Task.isCancelled
        }
        interrupting = true
        defer { interrupting = false }
        do {
            let result = try await store.command("mobile:session-chat-interrupt", input: [
                "hostId": .string(destination.hostID), "sessionId": .string(sessionID),
                "identity": .string(rawTranscript.identity), "sequence": .number(Double(sequence))
            ])
            guard current() else { return }
            guard result["sent"].bool else { throw MacError.invalidResponse }
            didRequestInterrupt()
            error = nil
            wake()
        } catch {
            guard current() else { return }
            self.error = error.localizedDescription
        }
    }

    func closeHistoryWindow() {
        searchGeneration &+= 1
        searchingHistory = false
        guard historyWindow != nil else { return }
        historyWindow = nil
        loadingOlder = false
        historyError = nil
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
        publishHistory(result)
        return true
    }

    private func publishHistory(_ window: HistorySearchOperation.Window) {
        historyWindow = window
        historyError = nil
        loadingOlder = false
        historyEntriesRevision &+= 1
        transcriptGeneration &+= 1
    }

    /// Run on the same polling lane as a network-backed history request.
    func loadEarlierInRecord(isCurrent: () -> Bool = { true }) async -> Bool {
        guard loadingOlder, hasEarlierInRecord else { return false }
        let generation = transcriptGeneration
        let source = historyWindow?.transcript ?? rawTranscript
        if let window = await HistorySearchOperation.Window.earlierInRecord(source),
           !Task.isCancelled, generation == transcriptGeneration, isCurrent() {
            publishHistory(window)
        }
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
        if loadingOlder, !hasEarlierInRecord, let beforeOffset, beforeOffset > 0 {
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
            publishHistory(window)
            return
        }
        let publication = try await ChatTranscriptPresentation.applying(
            page, to: previewCatchUp ?? rawTranscript, visible: rawTranscript,
            projection: projection, preservingHistory: readingHistory && historyWindow == nil,
            viewport: historyWindow == nil ? viewport : nil
        )
        try Task.checkCancellation()
        guard generation == transcriptGeneration, isCurrent() else { throw CancellationError() }
        let previousUser = projection.anchors.last?.entryID
        if case let .forward(change, delta) = publication {
            try rawTranscript.applyForward(change)
            if let delta { projection.apply(delta) }
            publishState(rawTranscript, changed: delta != nil)
            publishDock(page, previousUser: previousUser)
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
        if page["mode"].string != "older" { publishDock(page, previousUser: previousUser) }
        if page["mode"].string != "older", presentation != nil || replacingPreview || identityChanged {
            saveTranscriptPreview?(next)
        }
    }

    // Session pages are deltas. An omitted field keeps the current turn's
    // dock, whereas an explicit null clears it. History must never replace it.
    private func publishDock(_ page: JSONValue, previousUser: String?) {
        guard case .object(let fields) = page else { return }
        func decode<T: Decodable>(_ value: JSONValue) -> T? {
            guard let data = try? JSONEncoder().encode(value) else { return nil }
            return try? JSONDecoder().decode(T.self, from: data)
        }
        if previousUser != projection.anchors.last?.entryID || page["mode"].string == "tail" || page["reset"].bool {
            structuredPlan = nil
            structuredTurnDiff = nil
            hasStructuredDiff = false
            pendingPromptCount = 0
        }
        if let value = fields["plan"] { structuredPlan = decode(value) }
        if let value = fields["turnDiff"] {
            hasStructuredDiff = true
            structuredTurnDiff = decode(value)
        }
        if let value = fields["pendingPromptCount"] {
            pendingPromptCount = value.number.flatMap(Int.init(exactly:)) ?? 0
        }
    }

    private func publishTranscript(_ next: AgentTranscript, presentation: ChatTranscriptPresentation?) {
        guard presentation != nil || rawTranscript != next else { return }
        if let presentation, next.identity == rawTranscript.identity,
           case .process(let previous) = projection.blocks.first, let first = previous.items.first,
           let index = presentation.blockIndexByID[first.event.id],
           case .process(let updated) = presentation.blocks[index] {
            disclosures.moveProcess(from: previous.id, to: updated.id)
        }
        rawTranscript = next
        if let presentation { projection = presentation }
        publishState(next, changed: presentation != nil)
    }

    private func publishState(_ next: AgentTranscript, changed: Bool) {
        transcriptGeneration += 1
        let preview = !next.identity.isEmpty && next.cursor.isEmpty
        if showingCachedPreview != preview { showingCachedPreview = preview }
        let stateChanged = publishedState != next.state
        let rotated = publishedIdentity != next.identity || publishedAgentSessionID != next.agentSessionID
        if rotated {
            disclosures = ChatDisclosureStore()
            artifactSubmissions = ChatArtifactSubmissions()
            structuredPlan = nil
            structuredTurnDiff = nil
            hasStructuredDiff = false
            pendingPromptCount = 0
            activeTurn = nil
            lastTurn = nil
            interruptedTurnID = nil
        }
        if stateChanged { publishedState = next.state }
        if contextUsage != next.contextUsage { contextUsage = next.contextUsage }
        if availableCommands != next.availableCommands { availableCommands = next.availableCommands }
        if compaction?.finished(in: next) == true { finishCompaction() }
        if publishedAgent != next.agent { publishedAgent = next.agent }
        if publishedModel != next.currentModel { publishedModel = next.currentModel }
        if publishedIdentity != next.identity { publishedIdentity = next.identity }
        if publishedAgentSessionID != next.agentSessionID { publishedAgentSessionID = next.agentSessionID }
        if publishedTruncated != next.truncated { publishedTruncated = next.truncated }
        if liveBeforeOffset != next.beforeOffset { liveBeforeOffset = next.beforeOffset }
        if liveEarlierInRecord != next.hasEarlierInRecord { liveEarlierInRecord = next.hasEarlierInRecord }
        let ready = !next.cursor.isEmpty && (next.beforeOffset != nil || !next.hasMore)
        if canLocateMessage != ready { canLocateMessage = ready }
        if changed {
            transcriptEntriesRevision += 1
            lastTranscriptProgressAt = .now
        }
        if changed || stateChanged || rotated || activeTurn == nil && !preview && (waiting || publishedState == "working") {
            updateTurn()
        }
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
    /// Latest unresolved interactive question tool in the live transcript (e.g. Antigravity `ask_question`).
    private var pendingQuestionToolEntry: AgentTranscriptEntry? {
        guard !transcriptUnavailable, !showingCachedPreview, !showingHistoryWindow,
              ["working", "waiting", "waiting_permission"].contains(transcriptState) else { return nil }
        let questionTools: Set<String> = ["ask_question", "askuserquestion", "request_user_input"]
        var resolved = Set<String>()
        for entry in rawTranscript.entries.reversed() {
            if entry.kind == "result", !entry.callID.isEmpty {
                resolved.insert(entry.callID)
            } else if entry.kind == "tool", questionTools.contains(entry.name.lowercased()) {
                if entry.result != nil || entry.toolStatus == "completed" || entry.toolStatus == "failed" { return nil }
                if entry.callID.isEmpty || !resolved.contains(entry.callID) { return entry }
                return nil
            } else if entry.kind == "user" {
                return nil
            }
        }
        return nil
    }
    var hasPendingQuestionTool: Bool { pendingQuestionToolEntry != nil }
    /// Fallback read-only card when an older Mac does not yet expose `mobile:session-chat-prompt`.
    private var pendingQuestionFallbackPrompt: JSONValue? {
        guard let entry = pendingQuestionToolEntry else { return nil }
        let questions = ApprovalChoices.questions(in: entry)
        var obj: [String: JSONValue] = [
            "open": .bool(true),
            "kind": .string("question"),
            "id": .string("pending-tool:\(entry.id)"),
            "tool": .string(entry.name),
            "canAnswer": .bool(false),
        ]
        if !questions.isEmpty {
            obj["questions"] = .array(questions)
        } else {
            obj["title"] = .string(entry.name)
        }
        return .object(obj)
    }
    /// An open prompt returned by the Mac (either hook permission or working-state screen sheet / menu).
    var answerableApproval: JSONValue? {
        guard let approval, approval["open"].bool else { return nil }
        return approval
    }
    /// Authoritative prompt to display in Session Chat (Mac prompt preferred, pending tool fallback on older Macs).
    var displayPrompt: JSONValue? {
        answerableApproval ?? pendingQuestionFallbackPrompt
    }
    func displayInteraction(agent: String) -> ChatInteractionModel? {
        if let displayPrompt { return SessionInteraction.display(displayPrompt, agent: agent) }
        return waiting ? SessionInteraction.handoff(agent: agent) : nil
    }

    /// Effective waiting state: yields the working spinner whenever an approval or question prompt is open.
    var effectiveWaiting: Bool {
        waiting || displayPrompt != nil
    }
    var effectiveWorking: Bool {
        !transcriptUnavailable && transcriptState == "working" && !effectiveWaiting
    }
    /// Stable prompt identifier for UI state resets and floating terminal dismissal.
    static func promptIdentifier(_ approval: JSONValue) -> String? {
        if let id = approval["id"].string, !id.isEmpty {
            let v2 = approval["interaction"]
            guard let revision = v2["revision"].number else { return id }
            return "\(id):\(revision):\(v2["artifact"]["revision"].string ?? "")"
        }
        if let seq = approval["permissionSeq"].number { return "seq:\(Int(seq))" }
        return nil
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
            lastPromptReadAt = nil
            lastPromptPollKey = nil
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
        let run = beginPolling(pairingKey: store.client(forSessionID: sessionID)?.pairingCacheKey ?? "local",
                               sessionID: sessionID, hostID: hostID ?? "")
        func current() -> Bool {
            !Task.isCancelled && isPolling(run) && connection == store.connectionGeneration && hostID == store.session(sessionID)?.hostID && isCurrent()
        }
        var backgroundPagesRemaining = 3
        while current() {
            guard let session = store.session(sessionID) else { error = "会话已不存在"; return }
            if loadingOlder, await loadEarlierInRecord(isCurrent: current) { continue }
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
                    finishCompaction()
                    self.error = error.localizedDescription
                }
            }
            await sleepOrWake(for: delay)
        }
    }

    func scope(store: WorkspaceStore, sessionID: String) -> ConversationScope? {
        guard let scope = store.conversationScope(sessionID, transcriptIdentity: transcriptIdentity, agentSessionID: publishedAgentSessionID),
              target == nil || target == scope.session else { return nil }
        return scope
    }

    var canCompact: Bool {
        !sending && !isCompacting && !transcriptUnavailable && !showingCachedPreview &&
            !effectiveWaiting && transcriptState == "idle" && !transcriptIdentity.isEmpty
    }

    func compact(focus: String = "", store: WorkspaceStore, sessionID: String, transcriptIdentity: String) async -> Bool {
        guard canCompact else { return false }
        let instructions = focus.trimmingCharacters(in: .whitespacesAndNewlines)
        return await send(instructions.isEmpty ? "/compact" : "/compact \(instructions)",
                          store: store, sessionID: sessionID, transcriptIdentity: transcriptIdentity)
    }

    private func beginCompaction() {
        compaction = AgentCompaction(startingAt: rawTranscript)
        isCompacting = true
        compactTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(120)) } catch { return }
            self?.finishCompaction()
        }
    }

    private func finishCompaction() {
        compactTimeout?.cancel()
        compactTimeout = nil
        compaction = nil
        if isCompacting { isCompacting = false }
    }

    /// Capture before scheduling an async action. A late response must never
    /// acknowledge another pairing, host or incarnation of the same pane.
    func send(_ text: String, store: WorkspaceStore, sessionID: String, transcriptIdentity: String? = nil) async -> Bool {
        guard let destination = scope(store: store, sessionID: sessionID), destination.isAgent,
              transcriptIdentity == nil || transcriptIdentity == destination.transcriptIdentity,
              !sending, !isCompacting, !transcriptUnavailable, !showingCachedPreview else { return false }
        if case .compact = SessionSlashAction(draft: text) {
            guard canCompact else { return false }
            beginCompaction()
        }
        let connection = store.connectionGeneration
        let sequence = rawTranscript.sequence
        func current() -> Bool {
            connection == store.connectionGeneration && scope(store: store, sessionID: sessionID) == destination
        }
        sending = true
        var accepted = false
        defer {
            sending = false
            if !accepted { finishCompaction() }
        }
        do {
            let result = try await store.command("mobile:session-chat-send", input: ["hostId": .string(destination.hostID),
                "sessionId": .string(sessionID), "identity": .string(rawTranscript.identity),
                "sequence": .number(Double(sequence)), "text": .string(text)])
            guard current() else { return false }
            guard result["sent"].bool else { throw MacError.invalidResponse }
            accepted = true
            error = nil
            if inFlightID == nil {
                await updateQueue(store: store, sessionID: sessionID) {
                    $0.lastSentSequence = sequence
                    $0.lastSentIdentity = destination.transcriptIdentity
                }
            }
            wake()
            return true
        } catch {
            guard current() else { return false }
            let detail = isCompacting ? "未能确认压缩结果，请检查原会话。" : "发送结果未确认，文字已保留。请查看原会话后决定是否重发。"
            self.error = detail + "\n" + error.localizedDescription
            return false
        }
    }

    // MARK: Permission prompts

    // The host Core's hook cards are answered with permissionSeq. Its shared command
    // catalog can also list the Hub's screen-prompt commands.
    private func usesCoreApproval(_ store: WorkspaceStore, _ sessionID: String) -> Bool {
        store.client(forSessionID: sessionID)?.isUplink == true &&
            store.supports(command: "mobile:session-approval", forSessionID: sessionID)
    }

    func loadApproval(store: WorkspaceStore, sessionID: String, isCurrent: () -> Bool = { true }) async {
        guard let session = store.session(sessionID) else {
            if approval != nil { approval = nil }
            if approvalError != nil { approvalError = nil }
            return
        }
        let supportsRichPrompt = !usesCoreApproval(store, sessionID) &&
            store.supports(command: "mobile:session-chat-prompt", forSessionID: sessionID)
        let supportsLegacy = store.supports(command: "mobile:session-approval", forSessionID: sessionID)
        guard supportsRichPrompt || supportsLegacy else {
            if approval != nil { approval = nil }
            if approvalError != nil { approvalError = nil }
            return
        }
        let sessionWaiting = AgentActivity(session.state) == .waiting
        let isWaiting = waiting || sessionWaiting
        let isWorking = !transcriptUnavailable && transcriptState == "working"
        let hasPendingQuestion = hasPendingQuestionTool
        let shouldCheck: Bool
        if supportsRichPrompt {
            guard isWaiting || isWorking || hasPendingQuestion else {
                if approval != nil { approval = nil }
                if approvalError != nil { approvalError = nil }
                lastPromptPollKey = nil
                return
            }
            let now = ContinuousClock.now
            let pollKey = "\(transcriptState):\(session.state ?? ""):\(hasPendingQuestion):\(rawTranscript.sequence)"
            let keyChanged = pollKey != lastPromptPollKey
            let refreshDue = lastPromptReadAt.map { $0.duration(to: now) >= .seconds(4) } ?? true
            let quietWorking = lastTranscriptProgressAt.duration(to: now) >= .seconds(5)
                && (lastPromptReadAt.map { $0.duration(to: now) >= .seconds(4) } ?? true)
            shouldCheck = isWaiting || hasPendingQuestion || keyChanged
                || (approval?["open"].bool == true && refreshDue)
                || (isWorking && quietWorking)
            if shouldCheck {
                lastPromptPollKey = pollKey
                lastPromptReadAt = now
            }
        } else {
            guard isWaiting else {
                if approval != nil { approval = nil }
                if approvalError != nil { approvalError = nil }
                return
            }
            shouldCheck = true
        }
        guard shouldCheck, !deciding else { return }
        let generation = approvalGeneration
        let command = supportsRichPrompt ? "mobile:session-chat-prompt" : "mobile:session-approval"
        do {
            let next = try await store.command(command, input: ["hostId": .string(session.hostID), "sessionId": .string(sessionID)])
            // A decision made while this read was in flight wins over its stale answer.
            guard !Task.isCancelled, isCurrent(), generation == approvalGeneration, !deciding else { return }
            if Self.promptIdentifier(next) != approval.flatMap(Self.promptIdentifier), approvalError != nil { approvalError = nil }
            if approval != next { approval = next }
        } catch {
            if !Task.isCancelled, isCurrent(), generation == approvalGeneration, approval != nil { approval = nil }
        }
    }

    /// The Mac presses the key only while this same request is open; a changed
    /// prompt comes back as an error and nothing is pressed.
    func submitInteraction(_ submission: ChatInteractionSubmission, store: WorkspaceStore, sessionID: String) async {
        guard let destination = scope(store: store, sessionID: sessionID),
              let session = store.session(sessionID) else { return }
        let connection = store.connectionGeneration
        let rich = approval?["id"].string != nil && store.capabilities.contains("mobile:session-chat-answer")
        await submitInteraction(submission, hostID: session.hostID, sessionID: sessionID, rich: rich) {
            connection == store.connectionGeneration && self.scope(store: store, sessionID: sessionID) == destination
        } authenticate: {
            await BiometricSecurityManager.shared.authenticateForApproval(
                reason: EloL10n.t("Authenticate to approve this remote session action", zh: "验证身份以批准远程会话操作")
            )
        } send: { command, input in
            try await store.command(command, input: input)
        }
    }

    /// Choose the transport once. Retrying an unanswered command on a
    /// different channel could apply the same grant to a subsequent prompt.
    func submitInteraction(_ submission: ChatInteractionSubmission, hostID: String, sessionID: String, rich: Bool,
                           isCurrent: () -> Bool, authenticate: () async -> Bool,
                           send: (String, JSONValue) async throws -> JSONValue) async {
        guard !Task.isCancelled, !deciding, let current = answerableApproval, isCurrent(),
              displayInteraction(agent: submission.interaction.source.agent) == submission.interaction else { return }
        guard let request = submission.request(prompt: current, hostID: hostID, sessionID: sessionID, rich: rich) else {
            approvalError = EloL10n.t("This prompt requires the terminal.", zh: "请在终端中处理此请求。")
            return
        }
        deciding = true
        approvalError = nil
        defer { deciding = false }
        approvalGeneration &+= 1
        let generation = approvalGeneration
        func stillCurrent() -> Bool {
            !Task.isCancelled && generation == approvalGeneration && isCurrent() && current == approval
        }
        if request.needsApproval {
            guard await authenticate() else { return }
        }
        guard stillCurrent() else { return }
        do {
            let result = try await send(request.command, request.input)
            guard stillCurrent() else { return }
            if result["sent"] == .bool(false) { throw MacError.invalidResponse }
            approval = nil
            approvalError = nil
            lastPromptPollKey = nil
            wake()
        } catch {
            guard stillCurrent() else { return }
            approvalError = submission.interaction.containsSecret
                ? EloL10n.t("Submission failed. Please try again.", zh: "提交失败，请重试。")
                : error.localizedDescription
        }
    }

    func decide(_ allow: Bool, option: (id: String, label: String)? = nil, store: WorkspaceStore, sessionID: String) async {
        guard !deciding, let session = store.session(sessionID), let current = approval, current["open"].bool else { return }
        let promptID = current["id"].string
        let seq = current["permissionSeq"].number
        let useRich = promptID != nil && !usesCoreApproval(store, sessionID) &&
            store.supports(command: "mobile:session-chat-answer", forSessionID: sessionID)
        guard useRich || seq != nil else { return }
        deciding = true
        defer { deciding = false }
        let connection = store.connectionGeneration
        let originalClient = store.client(forSessionID: sessionID)
        if allow {
            let verified = await BiometricSecurityManager.shared.authenticateForApproval(
                reason: EloL10n.t("Authenticate to approve this remote session action", zh: "验证身份以批准远程会话操作")
            )
            guard verified else { return }
        }
        guard !Task.isCancelled, store.connectionGeneration == connection,
              store.client(forSessionID: sessionID) === originalClient,
              Self.promptIdentifier(current) == approval.flatMap(Self.promptIdentifier) else { return }
        approvalGeneration += 1
        do {
            if useRich, let promptID {
                var input: [String: JSONValue] = [
                    "hostId": .string(session.hostID),
                    "sessionId": .string(sessionID),
                    "promptId": .string(promptID),
                    "optionIds": .array([.string(allow ? "approve" : "deny")]),
                ]
                if let option {
                    input["approve"] = .bool(allow)
                    input["option"] = .string(option.id)
                    input["label"] = .string(option.label)
                }
                _ = try await store.command("mobile:session-chat-answer", input: .object(input))
            } else if let seq {
                var input: [String: JSONValue] = [
                    "hostId": .string(session.hostID),
                    "sessionId": .string(sessionID),
                    "permissionSeq": .number(seq),
                    "approve": .bool(allow),
                ]
                if let option {
                    input["option"] = .string(option.id)
                    input["label"] = .string(option.label)
                }
                _ = try await store.command("mobile:session-approval-decide", input: .object(input))
            }
            approval = nil; approvalError = nil; lastPromptPollKey = nil; wake()
        } catch { approvalError = error.localizedDescription }
    }

    /// Submits selected option IDs for a terminal choice menu (single or multi-select).
    func answerChoice(_ optionIDs: [String], store: WorkspaceStore, sessionID: String) async {
        guard !deciding, !optionIDs.isEmpty,
              let session = store.session(sessionID),
              let current = approval, current["open"].bool,
              let promptID = current["id"].string,
              store.supports(command: "mobile:session-chat-answer", forSessionID: sessionID) else { return }
        deciding = true
        defer { deciding = false }
        let connection = store.connectionGeneration
        guard !Task.isCancelled, store.connectionGeneration == connection,
              Self.promptIdentifier(current) == approval.flatMap(Self.promptIdentifier) else { return }
        approvalGeneration += 1
        do {
            _ = try await store.command("mobile:session-chat-answer", input: [
                "hostId": .string(session.hostID),
                "sessionId": .string(sessionID),
                "promptId": .string(promptID),
                "optionIds": .array(optionIDs.map { .string($0) }),
            ])
            approval = nil; approvalError = nil; lastPromptPollKey = nil; wake()
        } catch { approvalError = error.localizedDescription }
    }

    /// Submits structured Claude `AskUserQuestion` answers (labels per question).
    func answerQuestions(_ answers: [[String]], store: WorkspaceStore, sessionID: String) async {
        guard !deciding, !answers.isEmpty,
              let session = store.session(sessionID),
              let current = approval, current["open"].bool else { return }
        let promptID = current["id"].string
        let seq = current["permissionSeq"].number
        let useRich = promptID != nil && !usesCoreApproval(store, sessionID) &&
            store.supports(command: "mobile:session-chat-answer", forSessionID: sessionID)
        guard useRich || seq != nil else { return }
        deciding = true
        defer { deciding = false }
        let connection = store.connectionGeneration
        guard !Task.isCancelled, store.connectionGeneration == connection,
              Self.promptIdentifier(current) == approval.flatMap(Self.promptIdentifier) else { return }
        approvalGeneration += 1
        let encodedAnswers: JSONValue = .array(answers.map { .array($0.map { .string($0) }) })
        do {
            if useRich, let promptID {
                _ = try await store.command("mobile:session-chat-answer", input: [
                    "hostId": .string(session.hostID),
                    "sessionId": .string(sessionID),
                    "promptId": .string(promptID),
                    "approve": .bool(true),
                    "answers": encodedAnswers,
                ])
            } else if let seq {
                _ = try await store.command("mobile:session-approval-decide", input: [
                    "hostId": .string(session.hostID),
                    "sessionId": .string(sessionID),
                    "permissionSeq": .number(seq),
                    "approve": .bool(true),
                    "answers": encodedAnswers,
                ])
            }
            approval = nil; approvalError = nil; lastPromptPollKey = nil; wake()
        } catch { approvalError = error.localizedDescription }
    }

    // MARK: Queue for the next turn

    /// Keep the old transcript's paused messages accessible for explicit
    /// recovery. Eligibility is checked per message, never inferred from this key.
    func queue(store: WorkspaceStore, sessionID: String) -> AgentMessageQueue? {
        guard let fingerprint = store.client(forSessionID: sessionID)?.credentials.fingerprint,
              let key = scope(store: store, sessionID: sessionID)?.session.storageKey,
              let queues = store.agentMessageQueues,
              let queue = queues[key] ?? queues[sessionID], queue.macFingerprint == fingerprint else { return nil }
        return queue
    }

    func canQueue(store: WorkspaceStore) -> Bool {
        store.isRemote && !transcriptUnavailable && !transcriptIdentity.isEmpty && !showingCachedPreview
            && ["working", "waiting", "waiting_permission", "idle"].contains(transcriptState)
    }

    @discardableResult
    func updateQueue(store: WorkspaceStore, sessionID: String, delivery: WorkspaceStore.AgentDelivery? = nil,
                     _ change: @escaping @MainActor (inout AgentMessageQueue) throws -> Void) async -> Bool {
        guard let target = scope(store: store, sessionID: sessionID) else { return false }
        do {
            try await store.commitAgentQueue(in: target, delivery: delivery, change)
            queueError = nil
            return true
        } catch is CancellationError {
            return false
        } catch {
            queueError = "队列更改未保存，原内容已保留。请检查手机缓存后重试。\n\(error.localizedDescription)"
            return false
        }
    }

    func enqueue(_ text: String, in destination: ConversationScope, store: WorkspaceStore) async -> Bool {
        guard destination.isAgent, scope(store: store, sessionID: destination.sessionID) == destination,
              canQueue(store: store), text.contains(where: { !$0.isWhitespace }) else { return false }
        let committed = await updateQueue(store: store, sessionID: destination.sessionID) {
            $0.enqueue(text, in: destination)
        }
        if committed { wake() }
        return committed
    }

    /// Both files have a durable copy during the handoff. A crash can leave a
    /// paused item, but never a sendable item alongside the recovered draft.
    func moveToDraft(_ message: QueuedAgentMessage, in destination: ConversationScope,
                     scratch: SessionScratch, store: WorkspaceStore) async -> Bool {
        let id = destination.sessionID
        let connection = store.connectionGeneration
        func current() -> Bool {
            connection == store.connectionGeneration && scope(store: store, sessionID: id) == destination
                && destination.isAgent && scratch.matches(destination) && !showingCachedPreview && !transcriptUnavailable
        }
        guard current(), store.deliveringMessage(in: destination) != message.id else { return false }
        let paused = await updateQueue(store: store, sessionID: id) {
            guard $0.messages.contains(message) else { throw CancellationError() }
            $0.beginDraftTransfer(message.id)
        }
        guard paused, current() else { return false }
        do {
            try await scratch.importChat(id: "queue/" + message.id, text: message.text)
        } catch {
            queueError = "转回草稿失败，消息仍保留在队列中。\(error.localizedDescription)"
            return false
        }
        guard current() else { return false }
        return await updateQueue(store: store, sessionID: id) {
            guard $0.messages.contains(where: { $0.id == message.id && $0.movingToDraft == true }) else { throw CancellationError() }
            $0.remove(message.id)
        }
    }

    func deliverQueued(store: WorkspaceStore, sessionID: String) async {
        guard !Task.isCancelled, !sending, !isCompacting, inFlightID == nil, !transcriptUnavailable, !showingCachedPreview,
              let destination = scope(store: store, sessionID: sessionID), destination.isAgent,
              let queue = queue(store: store, sessionID: sessionID), let head = queue.messages.first,
              head.failure == nil else { return }
        let sequence = rawTranscript.sequence
        guard head.matches(destination) else {
            await updateQueue(store: store, sessionID: sessionID) {
                guard $0.messages.first == head else { throw CancellationError() }
                $0.failed(head.id, reason: "原会话已变化或身份不明，已暂停发送。可保留或转为当前草稿。")
            }
            return
        }
        if let last = queue.lastSentSequence, sequence < last, queue.lastSentIdentity == destination.transcriptIdentity {
            await updateQueue(store: store, sessionID: sessionID) {
                guard $0.messages.first == head else { throw CancellationError() }
                $0.failed(head.id, reason: "会话计数已重置，请核对后转为草稿。")
                $0.lastSentSequence = nil
            }
            return
        }
        guard let message = queue.next(state: rawTranscript.state, sequence: sequence, in: destination),
              let delivery = store.claimAgentDelivery(in: destination, message: message) else { return }
        let connection = store.connectionGeneration
        inFlightID = message.id
        defer {
            store.endAgentDelivery(delivery)
            inFlightID = nil
            deliveryFinished?()
        }
        // A withdrawal or another sender may already be in the disk FIFO.
        let uncertain = AgentMessageQueue.unconfirmedDelivery
        let reserved = await updateQueue(store: store, sessionID: sessionID, delivery: delivery) {
            guard $0.next(state: "idle", sequence: sequence, in: destination) == message else { throw CancellationError() }
            $0.failed(message.id, reason: uncertain)
        }
        guard reserved else { return }
        guard !Task.isCancelled, !sending, !showingCachedPreview, !transcriptUnavailable,
              connection == store.connectionGeneration, scope(store: store, sessionID: sessionID) == destination,
              rawTranscript.sequence == sequence, rawTranscript.state == "idle",
              let current = self.queue(store: store, sessionID: sessionID)?.messages.first,
              current.id == message.id, current.failure == uncertain, current.matches(destination) else {
            // No request left the phone. Undo only our own reservation.
            if connection == store.connectionGeneration {
                await updateQueue(store: store, sessionID: sessionID, delivery: delivery) {
                    guard let head = $0.messages.first, head.id == message.id, head.failure == uncertain,
                          head.matches(destination) else { throw CancellationError() }
                    $0.retry(message.id)
                }
            }
            return
        }
        guard store.markDispatched(delivery),
              await send(message.text, store: store, sessionID: sessionID, transcriptIdentity: message.transcriptIdentity),
              connection == store.connectionGeneration, scope(store: store, sessionID: sessionID) == destination else { return }
        await updateQueue(store: store, sessionID: sessionID, delivery: delivery) { $0.delivered(message.id, atSequence: sequence) }
    }
}

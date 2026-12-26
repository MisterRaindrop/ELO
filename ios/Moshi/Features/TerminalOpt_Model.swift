import Observation
import UIKit
import MoshiCore
import GhosttyTerminal

protocol LiveTerminalTransport: Sendable {
    var supportsBinaryTerminalStream: Bool { get }
    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int) async throws -> TerminalOpened
    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int, requestID: String,
                      attachmentId: String?, lastCursor: Int?, generation: String?) async throws -> TerminalOpened
    func openTerminalStream(_ connectionID: String, cursor: Int, resync: Bool) async throws -> AsyncThrowingStream<TerminalStreamEvent, any Error>
    func pollTerminal(_ connectionID: String, cursor: Int) async throws -> TerminalOutput
    func pollTerminal(_ connectionID: String, cursor: Int, immediate: Bool) async throws -> TerminalOutput
    func writeTerminal(_ connectionID: String, data: String) async throws
    func resizeTerminal(_ connectionID: String, columns: Int, rows: Int) async throws
    func closeTerminal(_ connectionID: String) async
}
extension LiveTerminalTransport {
    var supportsBinaryTerminalStream: Bool { false }

    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int, requestID: String,
                      attachmentId: String?, lastCursor: Int?, generation: String?) async throws -> TerminalOpened {
        try await openTerminal(hostID: hostID, sessionID: sessionID, columns: columns, rows: rows)
    }

    func pollTerminal(_ connectionID: String, cursor: Int, immediate: Bool) async throws -> TerminalOutput {
        try await pollTerminal(connectionID, cursor: cursor)
    }

    func openTerminalStream(_ connectionID: String, cursor: Int, resync: Bool) async throws -> AsyncThrowingStream<TerminalStreamEvent, any Error> {
        throw MacError.invalidResponse
    }
}
extension MacClient: LiveTerminalTransport {
    var supportsBinaryTerminalStream: Bool { true }
}

@Observable @MainActor final class LiveTerminalModel {
    var status = "正在连接"
    var error: String?
    var connected = false
    private(set) var connectionState: TerminalConnectionState = .connecting
    private(set) var lastResyncedAt: Date?
    private(set) var lastFailureMessage: String? = nil
    var columns = 80
    var rows = 24
    var scratch = SessionScratch()
    var draft: String {
        get { scratch.text }
        set { scratch.text = newValue }
    }
    /// Images uploaded to the host, shown as thumbnails; their paths go out with the draft.
    var images: [TerminalImage] {
        get { scratch.images }
        set { scratch.images = newValue }
    }
    var draftFocused = false
    var isSendingDraft: Bool { scratch.sendID != nil }
    var draftError: String? {
        get { scratch.error }
        set { scratch.error = newValue }
    }
    var inputNotice: String?
    var prefersBinaryStream = true
    var predictiveEchoEnabled = false {
        didSet { if oldValue && !predictiveEchoEnabled { resetPredictiveEcho() } }
    }
    private(set) var predictedEchoText = ""
    /// Bounded ring buffer of recent PTY output powering the 1-tap single-line copy sheet.
    private(set) var recentOutput = ""
    /// nil shows the live surface. An empty string is an opaque cold placeholder.
    private(set) var cachedPreviewText: String?
    @ObservationIgnored var saveViewportPreview: (@MainActor (String) -> Void)?
    @ObservationIgnored private var lastViewportText: String?
    @ObservationIgnored private var viewportTask: Task<Void, Never>?
    @ObservationIgnored private var snapshot: TerminalSnapshotGate?
    @ObservationIgnored private var frame = TerminalFrameBuffer()
    @ObservationIgnored private lazy var clock = TerminalFrameClock { [weak self] in self?.displayFrame() }
    @ObservationIgnored private var receivedLiveBytes = false
    @ObservationIgnored var onOpenDetectedFile: (@MainActor (String, Int?) -> Void)?
    @ObservationIgnored var onOpenDetectedURL: (@MainActor (URL) -> Void)?
    @ObservationIgnored weak var view: NativeTerminalSurface?
    @ObservationIgnored weak var draftEditorView: UITextView?
    @ObservationIgnored private var client: (any LiveTerminalTransport)?
    @ObservationIgnored private var connectionID: String?
    @ObservationIgnored private var writes: Task<Bool, Never>?
    @ObservationIgnored private var pendingBatch: InputBatch?
    private final class InputBatch {
        var text: String
        var sealed = false
        init(_ text: String) { self.text = text }
    }
    @ObservationIgnored private var resizeTask: Task<Void, Never>?
    @ObservationIgnored private var resizeDeadline: ContinuousClock.Instant?
    @ObservationIgnored private var runID = UUID()
    @ObservationIgnored private var recoveryID = UUID()
    @ObservationIgnored var outputObserver: (@MainActor () -> Void)?
    @ObservationIgnored var onRendered: (@MainActor () -> Void)?
    @ObservationIgnored var fontSizeChanged: (@MainActor (Int) -> Void)?
    @ObservationIgnored private(set) var acceptsClipboardWrites = false
    @ObservationIgnored private var inputFailure: String?
    @ObservationIgnored private var firstLiveReadAt: ContinuousClock.Instant?
    @ObservationIgnored private var resumeState: SessionInstantCache.TerminalResumeState?
    @ObservationIgnored private var resumeSaveTask: Task<Void, Never>?
    @ObservationIgnored private var echoPredictor = TerminalEchoPredictor()
    @ObservationIgnored private var echoExpiryTask: Task<Void, Never>?
    @ObservationIgnored private weak var liveGridSurface: TerminalSurface?
    @ObservationIgnored private var resumeTarget: TerminalSession?
    @ObservationIgnored private var openRequestID = UUID().uuidString
    @ObservationIgnored private var attachmentID = UUID().uuidString
    @ObservationIgnored var saveTerminalResume: (@MainActor (SessionInstantCache.TerminalResumeState) -> Void)?
    @ObservationIgnored var onDiagnostic: (@MainActor (String) -> Void)?
    @ObservationIgnored var onLivePollSucceeded: (@MainActor () -> Void)?
    @ObservationIgnored var keepRemoteAttachmentOnCancel = false
    @ObservationIgnored private(set) var waitingForWorkspaceSnapshot = false

    func hydratePreview(_ text: String?) {
        lastViewportText = text
        cachedPreviewText = text
    }

    func hydrateResumeState(_ state: SessionInstantCache.TerminalResumeState?) {
        if state != resumeState { liveGridSurface = nil }
        resumeSaveTask?.cancel()
        resumeSaveTask = nil
        resumeState = state
        attachmentID = state?.attachmentId ?? UUID().uuidString
    }

    func terminalSurfaceDidRender() {
        guard let view, view.canDisplayOutput else { return }
        onRendered?()
        guard snapshot != nil, view.pendingOutputByteCount == 0 else { return }
        snapshot?.didRender()
        clock.request(visible: true)
    }

    func surfaceVisibilityChanged() {
        let visible = view?.canDisplayOutput == true
        if !visible { snapshot?.detached() }
        if !frame.isEmpty { clock.request(visible: visible) }
    }

    private func confirmSnapshot() {
        guard snapshot != nil else { return }
        flushFrame()
        snapshot?.confirmCatchUp()
        if view == nil {
            snapshot = nil
            cachedPreviewText = nil
        } else if view?.canDisplayOutput == true {
            clock.request(visible: true)
        }
    }

    private func displayFrame() {
        // An endless stream may already have another batch ready by the time
        // the last draw is reported. Present that drained draw before feeding
        // the next batch once the burst budget is exhausted.
        let now = ContinuousClock.now
        if let view, view.canDisplayOutput, snapshot != nil {
            let staged = !frame.isEmpty && snapshot?.isContinuous(at: now) != true
            let pending = staged || view.pendingOutputByteCount != 0
            switch snapshot?.action(at: now, pending: pending, atBottom: view.isAtBottom) {
            case .scrollToBottom: view.returnToLive()
            case .checkNextFrame: clock.request(visible: true)
            case .reveal:
                snapshot = nil
                cachedPreviewText = nil
                scheduleViewportCapture()
            case .waitForRender, nil: break
            }
        }
        flushFrame()
    }

    private func flushFrame() {
        guard !frame.isEmpty else { return }
        let text = frame.take()
        snapshot?.received()
        if !receivedLiveBytes { liveGridSurface = view?.surface }
        else if !canResumeGrid { liveGridSurface = nil }
        receivedLiveBytes = true
        view?.receiveOutput(text)
        echoPredictor.setAlternateScreen(view?.alternateScreenEnabled ?? false)
        if predictiveEchoEnabled || !predictedEchoText.isEmpty {
            let prediction = echoPredictor.observeServerOutput(text)
            if prediction.isActive || !predictedEchoText.isEmpty { updatePredictedEcho(prediction.text) }
        }
        TerminalFrameBuffer.appendHistory(text, to: &recentOutput)
        scheduleViewportCapture()
        outputObserver?()
    }

    /// Both transports pull the next response only after this returns. Apply
    /// backpressure to the source instead of growing Ghostty's serial queue.
    private func waitForParser(run: UUID) async throws {
        guard let view, view.surface != nil, view.pendingOutputByteCount >= 512 * 1024 else { return }
        if !frame.isEmpty { flushFrame() }
        while runID == run, self.view === view, view.surface != nil, view.pendingOutputByteCount > 128 * 1024 {
            try await Task.sleep(for: .milliseconds(4))
        }
    }

    private func scheduleViewportCapture() {
        guard viewportTask == nil, saveViewportPreview != nil else { return }
        let delay: Duration = view?.canDisplayOutput == true ? .milliseconds(250) : .seconds(1)
        viewportTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self else { return }
            defer { if !Task.isCancelled { viewportTask = nil } }
            guard let view, snapshot == nil || !view.canDisplayOutput,
                  let text = await view.previewText(), !Task.isCancelled, self.view === view,
                  text != lastViewportText else { return }
            lastViewportText = text
            saveViewportPreview?(text)
        }
    }

    /// Retry tmux open and read failures while the screen is open, with delays up to 30 seconds.
    /// An uncertain write requires user review. Queued input belongs to the connection that received it.
    func runRecovering(client: any LiveTerminalTransport, session: TerminalSession) async {
        let recovery = UUID()
        recoveryID = recovery
        prepareResume(for: session)
        var attempt = 0
        while !Task.isCancelled, recoveryID == recovery {
            let failure = await connect(client: client, session: session, retryAttempt: attempt)
            guard !Task.isCancelled, recoveryID == recovery, let failure else { return }
            if hadStableConnection { attempt = 0 }
            if case .retry = failure.action, session.kind == .tmux, attempt == 0, canResumeGrid {
                attempt += 1
                status = "正在连接"
                connectionState = .connecting
                lastFailureMessage = nil
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
                continue
            }

            lastFailureMessage = failure.message
            error = failure.message
            let delay: Int
            switch failure.action {
            case .stop(let userMessage):
                status = userMessage
                connectionState = .failed(userMessage)
                return
            case .waitForSnapshot:
                waitForWorkspaceSnapshot()
                return
            case .waitForSlot(let seconds), .retry(let seconds):
                guard session.kind == .tmux else {
                    status = "未连接"
                    connectionState = .failed(failure.message)
                    return
                }
                delay = seconds
            }
            attempt = min(attempt + 1, 5)
            status = "连接中断，\(delay) 秒后重连"
            connectionState = .reconnecting(delaySeconds: delay)
            let seconds = TerminalReconnectPolicy.jitteredDelay(baseSeconds: delay, seed: Double.random(in: 0...1))
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
        }
    }

    func waitForWorkspaceSnapshot() {
        waitingForWorkspaceSnapshot = true
        status = "等待会话同步…"
        connectionState = .failed("会话正在同步，请稍候")
    }

    func run(client: any LiveTerminalTransport, session: TerminalSession) async {
        recoveryID = UUID()
        prepareResume(for: session)
        _ = await connect(client: client, session: session)
    }

    private func prepareResume(for session: TerminalSession) {
        if let target = resumeTarget, target.id != session.id || target.hostID != session.hostID || target.kind != session.kind {
            flushTerminalResume()
            hydrateResumeState(nil)
            openRequestID = UUID().uuidString
            lastFailureMessage = nil
        }
        resumeTarget = session
    }

    private var canResumeGrid: Bool {
        liveGridSurface != nil && view?.surface === liveGridSurface
    }

    private var hadStableConnection: Bool {
        firstLiveReadAt.map { $0.duration(to: .now) >= .seconds(20) } ?? false
    }

    private func cancelPendingInput() {
        writes?.cancel()
        writes = nil
        pendingBatch = nil
        resizeTask?.cancel()
        resizeTask = nil
        resizeDeadline = nil
    }

    private func connect(client: any LiveTerminalTransport, session: TerminalSession,
                         retryAttempt: Int? = nil) async -> (action: TerminalReconnectAction, message: String)? {
        flushFrame()
        flushTerminalResume()
        resetPredictiveEcho()
        connectionState = .connecting
        waitingForWorkspaceSnapshot = false
        lastResyncedAt = nil
        let run = UUID(); runID = run
        viewportTask?.cancel()
        viewportTask = nil
        acceptsClipboardWrites = false
        self.client = client; error = nil; inputFailure = nil; firstLiveReadAt = nil; status = "正在连接"; connected = false; connectionID = nil
        cancelPendingInput()
        var openedID: String?
        var supportsResume = false
        var preserveAttachment = false
        var phase = "open"
        defer {
            if runID == run {
                flushFrame()
                flushTerminalResume()
                resetPredictiveEcho()
                connected = false; connectionID = nil
                acceptsClipboardWrites = false
                cancelPendingInput()
            }
            if let openedID, !preserveAttachment, !(Task.isCancelled && keepRemoteAttachmentOnCancel) {
                Task { await client.closeTerminal(openedID) }
            }
        }
        do {
            let openingColumns = columns, openingRows = rows
            func open(resume: SessionInstantCache.TerminalResumeState?) async throws -> TerminalOpened {
                let response = try await client.openTerminal(hostID: session.hostID, sessionID: session.id,
                    columns: openingColumns, rows: openingRows, requestID: openRequestID,
                    attachmentId: attachmentID, lastCursor: resume?.lastCursor, generation: resume?.generation)
                openedID = response.connectionId
                supportsResume = response.attachmentId != nil && response.generation != nil
                guard runID == run else { throw CancellationError() }
                openRequestID = UUID().uuidString
                attachmentID = response.attachmentId ?? attachmentID
                try Task.checkCancellation()
                return response
            }
            let resume = canResumeGrid ? resumeState : nil
            var opened = try await open(resume: resume)
            // The surface may have been replaced while the resume request was in flight.
            if opened.resumed, resume != nil, !canResumeGrid { opened = try await open(resume: nil) }
            connectionID = opened.connectionId; connected = true; status = "已连接 · \(opened.transport.uppercased())"
            // Layout may have changed while opening, or another client (such as desktop) may have
            // resized the PTY while this stream was suspended.
            if opened.resumed || columns != openingColumns || rows != openingRows { updateSize(columns: columns, rows: rows) }
            let initialTruncated = opened.initialOutput?.truncated == true
            let resumedGrid = opened.resumed && canResumeGrid && !(opened.initialOutput?.reset ?? false) && !initialTruncated
            if !resumedGrid, opened.initialOutput?.reset != true { resetGrid() }
            var cursor = resumedGrid ? resume?.lastCursor ?? 0 : 0
            if let initial = opened.initialOutput {
                applyOutput(initial)
                cursor = initial.cursor
            }
            if initialTruncated {
                hydrateResumeState(nil)
            } else {
                persistResume(generation: opened.generation, cursor: cursor)
            }
            if opened.initialOutput?.exitCode != nil { return nil }
            func confirmLive() {
                if firstLiveReadAt == nil { firstLiveReadAt = .now }
                if lastFailureMessage != nil { lastFailureMessage = nil }
                onLivePollSucceeded?()
            }
            func consume(_ output: TerminalOutput) {
                cursor = output.cursor
                applyOutput(output, confirmedTransport: opened.transport)
                if output.truncated {
                    hydrateResumeState(nil)
                } else {
                    persistResume(generation: opened.generation, cursor: cursor)
                }
            }
            if prefersBinaryStream, client.supportsBinaryTerminalStream {
                // The open reply confirms the PTY attachment. Stream frames
                // still gate output readiness and background prewarming.
                connectionState = .connected(transport: opened.transport)
                phase = "stream"
                var receivedFrame = false
                do {
                    let stream = try await client.openTerminalStream(opened.connectionId, cursor: cursor, resync: true)
                    try Task.checkCancellation()
                    guard runID == run, connectionID == opened.connectionId else { return nil }
                    for try await event in stream {
                        try Task.checkCancellation()
                        guard runID == run, connectionID == opened.connectionId else { return nil }
                        receivedFrame = true
                        switch event {
                        case .heartbeat:
                            acceptsClipboardWrites = true
                            confirmSnapshot()
                            confirmLive()
                        case let .data(cursor, text, truncated):
                            consume(TerminalOutput(cursor: cursor, data: text, truncated: truncated))
                            confirmLive()
                        case let .reset(cursor, text, truncated):
                            consume(TerminalOutput(cursor: cursor, data: text, reset: true, truncated: truncated))
                            confirmLive()
                        case let .exit(cursor, exitCode):
                            consume(TerminalOutput(cursor: cursor, data: "", exitCode: exitCode))
                            return nil
                        case .gapError:
                            throw MacError.http(statusCode: 409, code: "terminal_output_gap", message: "终端输出已更新，请重新连接")
                        }
                        try await waitForParser(run: run)
                    }
                    try Task.checkCancellation()
                    throw URLError(.networkConnectionLost)
                } catch {
                    try Task.checkCancellation()
                    guard !receivedFrame, TerminalReconnectPolicy.canFallBackToPolling(after: error) else { throw error }
                    guard runID == run, connectionID == opened.connectionId else { return nil }
                    onDiagnostic?(TerminalReconnectPolicy.diagnosticSummary(phase: phase, error: error))
                }
            }
            phase = "poll"
            func poll(immediate: Bool) async throws -> Bool {
                let output = try await client.pollTerminal(opened.connectionId, cursor: cursor, immediate: immediate)
                try Task.checkCancellation()
                guard runID == run, connectionID == opened.connectionId else { return false }
                consume(output)
                if output.data.isEmpty { confirmSnapshot() }
                confirmLive()
                try await waitForParser(run: run)
                return output.exitCode == nil
            }
            guard try await poll(immediate: true) else { return nil }
            while !Task.isCancelled {
                guard try await poll(immediate: false) else { break }
            }
        } catch {
            guard !Task.isCancelled, runID == run else { return nil }
            if phase == "open", TerminalReconnectPolicy.shouldReplaceOpenRequestID(after: error) {
                openRequestID = UUID().uuidString
            }
            let message: String
            if let inputFailure {
                message = inputFailure
            } else if let transport = error as? MacTransportError {
                message = "连接 Mac 时网络中断（\(transport.shortCause)），请稍后重试。"
            } else {
                message = "终端连接中断：\(error.localizedDescription)"
            }
            onDiagnostic?(TerminalReconnectPolicy.diagnosticSummary(phase: phase, error: error))
            if let retryAttempt, inputFailure == nil {
                let action = TerminalReconnectPolicy.classify(error, attempt: hadStableConnection ? 0 : retryAttempt)
                switch action {
                case .retry, .waitForSlot: preserveAttachment = session.kind == .tmux && supportsResume
                case .stop, .waitForSnapshot: break
                }
                return (action, message)
            }
            lastFailureMessage = message
            self.error = message
            connectionState = .failed(message)
            status = "未连接"
        }
        return nil
    }

    private func resetGrid() {
        flushFrame()
        viewportTask?.cancel()
        viewportTask = nil
        resetPredictiveEcho()
        let liveText = (view?.canDisplayOutput == true && cachedPreviewText == nil && (receivedLiveBytes || snapshot != nil))
            ? view?.assistantScreen().text : nil
        cachedPreviewText = liveText ?? lastViewportText ?? ""
        snapshot = TerminalSnapshotGate()
        receivedLiveBytes = false
        liveGridSurface = nil
        // CAN terminates a split escape string before RIS resets the engine.
        view?.resetOutput()
        if !recentOutput.isEmpty { recentOutput = "" }
    }

    private func applyOutput(_ output: TerminalOutput, confirmedTransport: String? = nil) {
        if output.reset || output.truncated {
            lastResyncedAt = Date()
            resetGrid()
            if output.data.isEmpty { snapshot?.received() }
        }
        if !output.data.isEmpty {
            let needsClock = frame.isEmpty
            if frame.append(output.data) || view == nil {
                flushFrame()
            } else if needsClock {
                clock.request(visible: view?.canDisplayOutput == true)
            }
        }
        acceptsClipboardWrites = true
        if let code = output.exitCode {
            flushFrame()
            confirmSnapshot()
            connectionState = .exited(code)
            status = "终端已退出（\(code)）"
        } else if let confirmedTransport, connectionState != .connected(transport: confirmedTransport) {
            connectionState = .connected(transport: confirmedTransport)
        }
    }

    private func persistResume(generation: String?, cursor: Int) {
        guard resumeState?.attachmentId != attachmentID || resumeState?.generation != generation ||
              resumeState?.lastCursor != cursor else { return }
        resumeState = .init(attachmentId: attachmentID, generation: generation, lastCursor: cursor,
                            savedAt: resumeState?.savedAt ?? .distantPast)
        guard resumeSaveTask == nil, saveTerminalResume != nil else { return }
        resumeSaveTask = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            self?.flushTerminalResume()
        }
    }

    func flushTerminalResume() {
        guard let task = resumeSaveTask, var state = resumeState else { return }
        task.cancel()
        resumeSaveTask = nil
        state.savedAt = Date()
        resumeState = state
        saveTerminalResume?(state)
    }

    private func updatePredictedEcho(_ text: String) {
        if text.isEmpty {
            echoExpiryTask?.cancel()
            echoExpiryTask = nil
        }
        guard text != predictedEchoText else { return }
        predictedEchoText = text
        view?.updatePredictedEcho(text)
    }

    private func resetPredictiveEcho() {
        echoPredictor.reset()
        updatePredictedEcho("")
    }
    /// Toolbar modifiers. A tap applies to the next key only; a second tap
    /// locks it until tapped again.
    var stickyModifiers: TerminalInputModifiers = []
    var lockedModifiers: TerminalInputModifiers = []
    var activeModifiers: TerminalInputModifiers { stickyModifiers.union(lockedModifiers) }
    func toggleModifier(_ modifier: TerminalInputModifiers) {
        if lockedModifiers.contains(modifier) { lockedModifiers.remove(modifier) }
        else if stickyModifiers.contains(modifier) { stickyModifiers.remove(modifier); lockedModifiers.insert(modifier) }
        else { stickyModifiers.insert(modifier) }
    }
    /// The modifiers for the key being sent now; one-shot ones are used up.
    func consumeModifiers() -> TerminalInputModifiers {
        defer { stickyModifiers = [] }
        return activeModifiers
    }

    func prepareForInput() {
        // Bracketed paste and sensitive prompts must be current before typing.
        flushFrame()
        view?.returnToLive()
    }
    func sendKey(_ key: TerminalKey, modifiers: TerminalInputModifiers = []) {
        guard connected else { return }
        prepareForInput()
        view?.sendKey(key, modifiers: modifiers)
    }
    @discardableResult
    func send(_ text: String, userInitiated: Bool = true) -> Task<Bool, Never>? {
        guard !text.isEmpty else { return nil }
        guard let write = enqueue(text) else {
            if userInitiated { inputNotice = "终端未连接，本次输入未发送。请在重连后重试。" }
            return nil
        }
        if userInitiated {
            inputNotice = nil
            prepareForInput()
        }
        if userInitiated, predictiveEchoEnabled, !(view?.alternateScreenEnabled ?? false) {
            echoPredictor.setAlternateScreen(false)
            _ = echoPredictor.expireStale()
            let prediction = echoPredictor.predictInput(text)
            updatePredictedEcho(prediction.text)
            if prediction.isActive {
                echoExpiryTask?.cancel()
                echoExpiryTask = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(2)) } catch { return }
                    guard let self else { return }
                    echoExpiryTask = nil
                    updatePredictedEcho(echoPredictor.expireStale().text)
                }
            }
        }
        return write
    }

    func submitDraft() async {
        guard !isSendingDraft, hasDraft else { return }
        prepareForInput()
        let original = draft, sentImages = images
        let text = (sentImages.map(\.path) + [original]).filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.joined(separator: " ")
        let payload: String
        do { payload = try TerminalSubmission.encode(text, bracketedPaste: view?.bracketedPasteEnabled == true) }
        catch { draftError = error.localizedDescription; return }
        guard let write = enqueue(payload) else {
            draftError = "终端未连接，草稿已保留。请在重连后手动发送。"
            return
        }
        inputNotice = nil
        let submitted = scratch
        let sendID = UUID(), version = submitted.version
        submitted.error = nil
        submitted.sendID = sendID
        let delivered = await write.value
        guard submitted.sendID == sendID else { return }
        submitted.sendID = nil
        guard delivered else {
            submitted.error = "输入未确认送达。请检查终端内容后再决定是否重发。"
            return
        }
        // The view may have gone away or the user may have retyped identical text.
        if submitted.version == version { submitted.text = "" }
        let sentIDs = Set(sentImages.map(\.id))
        submitted.images.removeAll { sentIDs.contains($0.id) }
    }
    /// Keystrokes waiting behind a request still in flight.
    var hasQueuedInput: Bool { pendingBatch.map { !$0.sealed } ?? false }
    var hasDraft: Bool { !images.isEmpty || !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    func openFilePath(_ path: String, line: Int? = nil) { onOpenDetectedFile?(path, line) }

    func openURL(_ url: URL) { onOpenDetectedURL?(url) }

    @discardableResult func openLink(_ target: TerminalLinkTarget) -> Bool {
        switch target {
        case .file(let path, let line):
            guard onOpenDetectedFile != nil else { return false }
            openFilePath(path, line: line)
        case .url(let url):
            guard onOpenDetectedURL != nil else { return false }
            openURL(url)
        }
        return true
    }

    private func enqueue(_ text: String) -> Task<Bool, Never>? {
        guard connected, let client, let connectionID, !text.isEmpty else { return nil }
        // While a request is in flight, collect subsequent keystrokes in one
        // ordered batch. An uncertain receipt must never trigger a retry.
        if let batch = pendingBatch, !batch.sealed, batch.text.utf8.count + text.utf8.count <= 32_768 {
            batch.text += text
            return writes
        }
        let batch = InputBatch(text); pendingBatch = batch
        let run = runID
        let previous = writes
        let write = Task { @MainActor in
            _ = await previous?.value
            guard !Task.isCancelled, runID == run, self.connectionID == connectionID, connected else { return false }
            do {
                // Let the latest grid size reach the PTY before typing.
                while let resizeTask {
                    await resizeTask.value
                    guard !Task.isCancelled, runID == run, self.connectionID == connectionID, connected else { return false }
                }
                batch.sealed = true
                try await client.writeTerminal(connectionID, data: batch.text)
                // A successful receipt belongs to this batch even if the view
                // changed sessions during the write. Stale queued writes still
                // fail the connection checks above before reaching the transport.
                return true
            } catch {
                guard !Task.isCancelled, runID == run, self.connectionID == connectionID else { return false }
                self.error = "输入未确认送达。请检查终端内容后再决定是否重发。\n\(error.localizedDescription)"
                inputFailure = self.error
                connectionState = .failed(self.error ?? error.localizedDescription)
                connected = false; status = "未连接"; self.connectionID = nil
                resizeTask?.cancel()
                flushTerminalResume()
                resetPredictiveEcho()
                await client.closeTerminal(connectionID)
                return false
            }
        }
        writes = write
        return write
    }
    func resize(columns: Int, rows: Int) {
        let columns = min(500, max(2, columns)), rows = min(500, max(2, rows))
        guard columns != self.columns || rows != self.rows else { return }
        updateSize(columns: columns, rows: rows)
    }

    /// Re-send the current grid size even when local dimensions have not changed, so the remote
    /// daemon/tmux session updates to the phone's width after desktop blurred or after prewarming.
    func syncSize() {
        guard connected else { return }
        updateSize(columns: columns, rows: rows)
    }

    private func updateSize(columns: Int, rows: Int) {
        let changed = self.columns != columns || self.rows != rows
        if changed {
            self.columns = columns
            self.rows = rows
        }
        guard let client, let connectionID, connected, changed || resizeTask == nil else { return }
        resizeDeadline = .now + .milliseconds(40)
        guard resizeTask == nil else { return }
        let run = runID
        resizeTask = Task {
            defer { if runID == run { resizeTask = nil } }
            // One worker per burst. Let an in-flight HTTP resize finish,
            // then send only the last grid, honoring time already debounced.
            while let deadline = resizeDeadline {
                do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                guard !Task.isCancelled, runID == run, self.connectionID == connectionID, connected else { return }
                guard resizeDeadline == deadline else { continue }
                resizeDeadline = nil
                do { try await client.resizeTerminal(connectionID, columns: self.columns, rows: self.rows) }
                catch {
                    if !Task.isCancelled, runID == run, self.connectionID == connectionID {
                        self.error = "终端尺寸同步失败：\(error.localizedDescription)"
                    }
                }
            }
        }
    }
}

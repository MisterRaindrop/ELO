import XCTest
import UIKit
@testable import MoshiCore
@testable import Moshi

private enum FixtureFailure: Error { case delayed, closed }

private actor BinaryTerminalFixture: LiveTerminalTransport {
    struct OpenRequest: Equatable {
        let attachmentId: String?
        let lastCursor: Int?
        let generation: String?
    }
    struct StreamRequest: Equatable {
        let connectionID: String
        let cursor: Int
        let resync: Bool
    }

    nonisolated let supportsBinaryTerminalStream = true
    private(set) var openRequests: [OpenRequest] = []
    private(set) var streamRequests: [StreamRequest] = []
    private(set) var pollCursors: [Int] = []
    private let initialOutput: TerminalOutput?
    private let streamOpenError: (any Error)?
    private var pollError: MacError?
    private var streams: [String: AsyncThrowingStream<TerminalStreamEvent, any Error>.Continuation] = [:]

    init(initialOutput: TerminalOutput? = nil, streamOpenError: (any Error)? = nil, pollError: MacError? = nil) {
        self.initialOutput = initialOutput
        self.streamOpenError = streamOpenError
        self.pollError = pollError
    }

    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int) async throws -> TerminalOpened {
        try await openTerminal(hostID: hostID, sessionID: sessionID, columns: columns, rows: rows,
                               requestID: "test", attachmentId: nil, lastCursor: nil, generation: nil)
    }

    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int, requestID: String,
                      attachmentId: String?, lastCursor: Int?, generation: String?) async throws -> TerminalOpened {
        openRequests.append(OpenRequest(attachmentId: attachmentId, lastCursor: lastCursor, generation: generation))
        return TerminalOpened(connectionId: "binary-\(openRequests.count)", transport: "relay",
                              initialOutput: lastCursor == nil ? initialOutput : nil,
                              attachmentId: "attachment", generation: "generation", resumed: lastCursor != nil)
    }

    func openTerminalStream(_ connectionID: String, cursor: Int, resync: Bool) async throws -> AsyncThrowingStream<TerminalStreamEvent, any Error> {
        streamRequests.append(StreamRequest(connectionID: connectionID, cursor: cursor, resync: resync))
        if let streamOpenError { throw streamOpenError }
        let pair = AsyncThrowingStream<TerminalStreamEvent, any Error>.makeStream()
        streams[connectionID] = pair.continuation
        return pair.stream
    }

    func pollTerminal(_ connectionID: String, cursor: Int) async throws -> TerminalOutput {
        pollCursors.append(cursor)
        if let pollError {
            self.pollError = nil
            throw pollError
        }
        return TerminalOutput(cursor: cursor + 1, data: "polled", exitCode: 0)
    }

    func writeTerminal(_ connectionID: String, data: String) async throws {}
    func resizeTerminal(_ connectionID: String, columns: Int, rows: Int) async throws {}
    func closeTerminal(_ connectionID: String) async { finish(connectionID) }

    func emit(_ event: TerminalStreamEvent, to connectionID: String = "binary-1") {
        streams[connectionID]?.yield(event)
    }

    func finish(_ connectionID: String) { streams.removeValue(forKey: connectionID)?.finish() }
}

/// Deliberately ignores task cancellation to expose late transport completions.
private actor TerminalFixture: LiveTerminalTransport {
    var opened: [String] = []
    var closed: Set<String> = []
    var sent: [(String, String)] = []
    var writes: [String: CheckedContinuation<Void, Error>] = [:]
    var polls: [String: CheckedContinuation<TerminalOutput, Error>] = [:]
    var delayedOpen: CheckedContinuation<Void, Never>?
    var delaysOpening = false
    var sizes: [(String, Int, Int)] = []
    var delaysResize = false
    var cancelledResizes = 0
    var resizeWaiters: [CheckedContinuation<Void, Never>] = []
    init(delaysOpening: Bool = false) { self.delaysOpening = delaysOpening }
    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int) async throws -> TerminalOpened {
        let id = "connection-\(opened.count + 1)"; opened.append(id)
        if delaysOpening { await withCheckedContinuation { delayedOpen = $0 } }
        return try JSONDecoder().decode(TerminalOpened.self, from: Data("{\"connectionId\":\"\(id)\",\"transport\":\"ssh\"}".utf8))
    }
    func pollTerminal(_ connectionID: String, cursor: Int) async throws -> TerminalOutput {
        if closed.contains(connectionID) { throw FixtureFailure.closed }
        return try await withCheckedThrowingContinuation { polls[connectionID] = $0 }
    }
    func writeTerminal(_ connectionID: String, data: String) async throws {
        sent.append((connectionID, data))
        try await withCheckedThrowingContinuation { writes[connectionID] = $0 }
    }
    func resizeTerminal(_ connectionID: String, columns: Int, rows: Int) async throws {
        sizes.append((connectionID, columns, rows))
        if delaysResize { await withCheckedContinuation { resizeWaiters.append($0) } }
        if Task.isCancelled { cancelledResizes += 1 }
        try Task.checkCancellation()
    }
    func cancelledResizeCount() -> Int { cancelledResizes }
    func holdResizes() { delaysResize = true }
    func completeResize() { if !resizeWaiters.isEmpty { resizeWaiters.removeFirst().resume() } }
    func sizeCount() -> Int { sizes.count }
    func closeTerminal(_ connectionID: String) async {
        closed.insert(connectionID); polls.removeValue(forKey: connectionID)?.resume(throwing: FixtureFailure.closed)
    }
    func completeWrite(_ id: String) { writes.removeValue(forKey: id)?.resume() }
    func sentText() -> [String] { sent.map(\.1) }
    func failWrite(_ id: String) { writes.removeValue(forKey: id)?.resume(throwing: FixtureFailure.delayed) }
    func failPoll(_ id: String) { polls.removeValue(forKey: id)?.resume(throwing: FixtureFailure.delayed) }
    func completePoll(_ id: String, data: String, reset: Bool = false) throws {
        let payload = try JSONEncoder().encode(["cursor": JSONValue.number(1), "data": .string(data), "reset": .bool(reset)])
        let output = try JSONDecoder().decode(TerminalOutput.self, from: payload)
        polls.removeValue(forKey: id)?.resume(returning: output)
    }
    func completeOpen() { delayedOpen?.resume(); delayedOpen = nil }
    func finishAll() {
        completeOpen()
        for waiter in resizeWaiters { waiter.resume() }; resizeWaiters.removeAll()
        for poll in polls.values { poll.resume(throwing: FixtureFailure.closed) }; polls.removeAll()
        for write in writes.values { write.resume(throwing: FixtureFailure.closed) }; writes.removeAll()
    }
    func writeCount() -> Int { sent.count }
    func openedCount() -> Int { opened.count }
    func hasActivePoll() -> Bool { !polls.isEmpty }
    func hasClosed(_ id: String) -> Bool { closed.contains(id) }
    func sentTo() -> [String] { sent.map(\.0) }
    func lastSize() -> [Int]? { sizes.last.map { [$0.1, $0.2] } }
}

@MainActor final class LiveTerminalModelTests: XCTestCase {
    func testBinaryHeartbeatDataResetAndExit() async throws {
        let model = LiveTerminalModel()
        let fixture = BinaryTerminalFixture(initialOutput: TerminalOutput(cursor: 7, data: "open snapshot"))
        let target = try session()
        var confirmations = 0
        var saved: [SessionInstantCache.TerminalResumeState] = []
        model.onLivePollSucceeded = { confirmations += 1 }
        model.saveTerminalResume = { saved.append($0) }
        let run = Task { await model.run(client: fixture, session: target) }
        defer { run.cancel() }

        await waitUntil { await fixture.streamRequests.count == 1 }
        let requests = await fixture.streamRequests
        XCTAssertEqual(requests, [.init(connectionID: "binary-1", cursor: 7, resync: true)])
        XCTAssertEqual(model.connectionState, .connected(transport: "relay"))
        XCTAssertEqual(confirmations, 0)
        await fixture.emit(.heartbeat(cursor: 7))
        await waitUntil { confirmations == 1 }
        XCTAssertEqual(model.connectionState, .connected(transport: "relay"))
        XCTAssertNil(model.lastFailureMessage)

        await fixture.emit(.data(cursor: 8, text: " and delta", truncated: false))
        await waitUntil { confirmations == 2 }
        XCTAssertEqual(model.recentOutput, "open snapshot and delta")
        await fixture.emit(.reset(cursor: 9, text: "fresh snapshot", truncated: true))
        await waitUntil { model.lastResyncedAt != nil && model.recentOutput == "fresh snapshot" }
        await fixture.emit(.exit(cursor: 10, exitCode: 12))
        await waitUntil { model.connectionState == .exited(12) }
        await run.value

        XCTAssertFalse(model.connected)
        XCTAssertNil(model.error)
        XCTAssertEqual(saved.last?.lastCursor, 10)
        let polls = await fixture.pollCursors
        XCTAssertTrue(polls.isEmpty)
    }

    func testTruncatedBytesWithoutResetDiscardHistoryAndCursorButKeepAttachment() async throws {
        let model = LiveTerminalModel()
        let fixture = BinaryTerminalFixture(initialOutput: TerminalOutput(cursor: 7, data: "old history"))
        let target = try session()
        var saved: [SessionInstantCache.TerminalResumeState] = []
        model.saveTerminalResume = { saved.append($0) }
        let run = Task { await model.run(client: fixture, session: target) }
        defer { run.cancel() }
        await waitUntil { await fixture.streamRequests.count == 1 }
        await fixture.emit(.bytes(cursor: 8, data: Data("new".utf8), reset: false, truncated: true))
        await waitUntil { model.lastResyncedAt != nil && model.recentOutput == "new" }
        model.flushTerminalResume()
        XCTAssertTrue(saved.isEmpty)
        await fixture.emit(.data(cursor: 9, text: " tail", truncated: false))
        await waitUntil { model.recentOutput == "new tail" }
        model.flushTerminalResume()
        XCTAssertEqual(saved.last?.lastCursor, 9)
        XCTAssertEqual(saved.last?.attachmentId, "attachment")
    }

    func testBinaryStream404FallsBackToPollingFromOpenCursor() async throws {
        let model = LiveTerminalModel()
        let fixture = BinaryTerminalFixture(initialOutput: TerminalOutput(cursor: 7, data: "open "),
                                            streamOpenError: MacError.http(statusCode: 404, code: nil, message: "Not Found"))
        await model.run(client: fixture, session: try session())

        let requests = await fixture.streamRequests
        let polls = await fixture.pollCursors
        XCTAssertEqual(requests, [.init(connectionID: "binary-1", cursor: 7, resync: true)])
        XCTAssertEqual(polls, [7])
        XCTAssertEqual(model.recentOutput, "open polled")
        XCTAssertEqual(model.connectionState, .exited(0))
        XCTAssertNil(model.error)
    }

    func testQuietTerminalIsConnectedAndClearsPreviewOnFirstHeartbeat() async throws {
        let model = LiveTerminalModel(), fixture = BinaryTerminalFixture(), target = try session()
        model.hydratePreview("cached screen")
        let run = Task { await model.run(client: fixture, session: target) }
        defer { run.cancel() }

        await waitUntil { await fixture.streamRequests.count == 1 }
        XCTAssertEqual(model.connectionState, .connected(transport: "relay"))
        XCTAssertEqual(model.cachedPreviewText, "cached screen")
        await fixture.emit(.heartbeat(cursor: 0))
        await waitUntil { model.cachedPreviewText == nil }
    }

    func testEmptyBinaryStreamFallsBackWithoutOpeningAnotherPTY() async throws {
        let model = LiveTerminalModel(), fixture = BinaryTerminalFixture(), target = try session()
        let run = Task { await model.runRecovering(client: fixture, session: target) }
        defer { run.cancel() }

        await waitUntil { await fixture.streamRequests.count == 1 }
        await fixture.finish("binary-1")
        await waitUntil { model.connectionState == .exited(0) }
        await run.value
        let opens = await fixture.openRequests
        let polls = await fixture.pollCursors
        XCTAssertEqual(opens.count, 1)
        XCTAssertEqual(polls, [0])
    }

    func testWrappedStream404FallsBackButAuthorizationFailureStops() async throws {
        for status in [404, 401] {
            let model = LiveTerminalModel()
            let error = MacTransportError(requestId: "stream", route: .direct, phase: .response,
                underlying: MacError.http(statusCode: status, code: nil, message: "stream request failed"))
            let fixture = BinaryTerminalFixture(streamOpenError: error)
            await model.runRecovering(client: fixture, session: try session())
            let polls = await fixture.pollCursors
            XCTAssertEqual(polls, status == 404 ? [0] : [])
            XCTAssertFalse(model.waitingForWorkspaceSnapshot)
        }
    }

    func testExpiredAttachmentBetweenOpenAndStreamReattachesWithoutWorkspaceSync() async throws {
        let model = LiveTerminalModel()
        let fixture = BinaryTerminalFixture(
            streamOpenError: MacError.http(statusCode: 404, code: nil, message: "Not Found"),
            pollError: .http(statusCode: 404, code: "terminal_attachment_expired", message: "Expired")
        )
        let target = try session()
        let run = Task { await model.runRecovering(client: fixture, session: target) }
        defer { run.cancel() }

        await waitUntil { model.connectionState == .reconnecting(delaySeconds: 1) }
        XCTAssertFalse(model.waitingForWorkspaceSnapshot)
        await waitUntil { model.connectionState == .exited(0) }
        await run.value
        let requests = await fixture.streamRequests
        XCTAssertEqual(requests.map(\.connectionID), ["binary-1", "binary-2"])
    }

    func testBinaryGapAndEOFRecoverWithTheLiveGridAndLastAppliedCursor() async throws {
        let model = LiveTerminalModel(), fixture = BinaryTerminalFixture(), target = try session()
        let surface = NativeTerminalSurface(frame: CGRect(x: 0, y: 0, width: 420, height: 300))
        surface.bind(to: model)
        model.view = surface
        surface.renderingVisible = false
        surface.applyAppearance(font: .menlo, size: 14, foreground: .black, background: .white)
        surface.prepareDetachedInMemorySurface()
        let grid = try XCTUnwrap(surface.surface)
        defer { surface.stop() }

        var diagnostics: [String] = []
        model.onDiagnostic = { diagnostics.append($0) }
        let run = Task { await model.runRecovering(client: fixture, session: target) }
        defer { run.cancel() }
        await waitUntil { await fixture.streamRequests.count == 1 }
        await fixture.emit(.data(cursor: 5, text: "before gap\r\n", truncated: false))
        await fixture.emit(.gapError(cursor: 5))
        await waitUntil { await fixture.streamRequests.count == 2 }
        XCTAssertTrue(diagnostics.first?.contains("httpStatus=409 code=terminal_output_gap") == true)
        XCTAssertTrue(surface.surface === grid)
        XCTAssertEqual(model.recentOutput, "before gap\r\n")

        await fixture.emit(.data(cursor: 8, text: "before EOF\r\n", truncated: false), to: "binary-2")
        await fixture.finish("binary-2")
        await waitUntil { model.connectionState == .reconnecting(delaySeconds: 2) }
        await waitUntil(timeout: .seconds(3)) { await fixture.streamRequests.count == 3 }
        let resumes = await fixture.openRequests.dropFirst()
        let streamCursors = await fixture.streamRequests.map(\.cursor)
        XCTAssertEqual(Array(resumes), [
            .init(attachmentId: "attachment", lastCursor: 5, generation: "generation"),
            .init(attachmentId: "attachment", lastCursor: 8, generation: "generation"),
        ])
        XCTAssertEqual(streamCursors, [0, 5, 8])
        XCTAssertEqual(model.recentOutput, "before gap\r\nbefore EOF\r\n")
        await fixture.emit(.exit(cursor: 8, exitCode: 0), to: "binary-3")
        await waitUntil { model.connectionState == .exited(0) }
        await run.value
    }

    func testResumeWritesCoalesceAndExitFlushesLatestCursor() async throws {
        let model = LiveTerminalModel(), fixture = BinaryTerminalFixture(), target = try session()
        var saved: [SessionInstantCache.TerminalResumeState] = []
        model.saveTerminalResume = { saved.append($0) }
        let run = Task { await model.run(client: fixture, session: target) }
        defer { run.cancel() }

        await waitUntil { await fixture.streamRequests.count == 1 }
        for cursor in 1...20 { await fixture.emit(.data(cursor: cursor, text: "x", truncated: false)) }
        await waitUntil { model.recentOutput.utf8.count == 20 }
        XCTAssertTrue(saved.isEmpty)
        await waitUntil { saved.count == 1 }
        XCTAssertEqual(saved.map(\.lastCursor), [20])
        XCTAssertEqual(saved.first?.generation, "generation")

        await fixture.emit(.data(cursor: 21, text: "y", truncated: false))
        await fixture.emit(.exit(cursor: 22, exitCode: 0))
        await waitUntil { model.connectionState == .exited(0) }
        await run.value
        XCTAssertEqual(saved.map(\.lastCursor), [20, 22])
    }

    func testRecentOutputTrimsByBytesWithoutSplittingUTF8Scalars() async throws {
        let model = LiveTerminalModel(), fixture = BinaryTerminalFixture(), target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        defer { run.cancel() }
        await waitUntil { await fixture.streamRequests.count == 1 }
        await fixture.emit(.data(cursor: 1, text: String(repeating: "🙂", count: 12_001) + "a", truncated: false))
        await fixture.emit(.exit(cursor: 1, exitCode: 0))
        await waitUntil { model.connectionState == .exited(0) }
        await run.value
        XCTAssertEqual(model.recentOutput, String(repeating: "🙂", count: 8_999) + "a")
    }

    func testPredictiveEchoConfirmsPartialTextAndClearsInAlternateScreen() async throws {
        let model = LiveTerminalModel(), fixture = BinaryTerminalFixture(), target = try session()
        let surface = NativeTerminalSurface(frame: .zero)
        surface.bind(to: model)
        model.view = surface
        let run = Task { await model.run(client: fixture, session: target) }
        defer { run.cancel(); surface.stop() }

        await waitUntil { await fixture.streamRequests.count == 1 }
        model.send("hidden input")
        XCTAssertTrue(model.predictedEchoText.isEmpty)
        model.predictiveEchoEnabled = true
        model.send("automatic", userInitiated: false)
        XCTAssertTrue(model.predictedEchoText.isEmpty)
        model.send("你好")
        XCTAssertEqual(model.predictedEchoText, "你好")
        XCTAssertTrue(model.recentOutput.isEmpty)
        await fixture.emit(.data(cursor: 1, text: "你", truncated: false))
        await waitUntil { model.predictedEchoText == "好" }
        await fixture.emit(.data(cursor: 2, text: "好", truncated: false))
        await waitUntil { model.predictedEchoText.isEmpty }

        model.send("pending")
        XCTAssertEqual(model.predictedEchoText, "pending")
        await fixture.emit(.data(cursor: 3, text: "\u{1b}[?1049h", truncated: false))
        await waitUntil { surface.alternateScreenEnabled }
        XCTAssertTrue(model.predictedEchoText.isEmpty)
        model.send("in TUI")
        XCTAssertTrue(model.predictedEchoText.isEmpty)
        await fixture.emit(.data(cursor: 4, text: "\u{1b}[?1049l", truncated: false))
        await waitUntil { !surface.alternateScreenEnabled }
        model.send("shell")
        XCTAssertEqual(model.predictedEchoText, "shell")
        await fixture.emit(.exit(cursor: 4, exitCode: 0))
        await waitUntil { model.connectionState == .exited(0) }
        await run.value
        XCTAssertTrue(model.predictedEchoText.isEmpty)
    }

    func testUnconfirmedPredictiveEchoExpires() async throws {
        let model = LiveTerminalModel(), fixture = BinaryTerminalFixture(), target = try session()
        model.predictiveEchoEnabled = true
        let run = Task { await model.run(client: fixture, session: target) }
        defer { run.cancel() }
        await waitUntil { await fixture.streamRequests.count == 1 }
        model.send("pending")
        XCTAssertEqual(model.predictedEchoText, "pending")
        await waitUntil(timeout: .seconds(3)) { model.predictedEchoText.isEmpty }
        XCTAssertTrue(model.connected)
        run.cancel()
        await run.value
    }

    func testCopyableOutputFollowsResyncAndReconnect() async throws {
        let model = LiveTerminalModel(), fixture = TerminalFixture(), target = try session()
        let firstRun = Task { await model.run(client: fixture, session: target) }
        await waitUntil { await fixture.hasActivePoll() }
        try await fixture.completePoll("connection-1", data: "old output")
        await waitUntil { await fixture.hasActivePoll() && model.recentOutput == "old output" }

        try await fixture.completePoll("connection-1", data: "fresh snapshot", reset: true)
        await waitUntil { await fixture.hasActivePoll() && model.lastResyncedAt != nil }
        XCTAssertEqual(model.recentOutput, "fresh snapshot")
        await fixture.failPoll("connection-1")
        await firstRun.value

        let reconnect = Task { await model.run(client: fixture, session: target) }
        await waitUntil { await fixture.hasActivePoll() }
        XCTAssertTrue(model.recentOutput.isEmpty)
        reconnect.cancel(); await fixture.finishAll(); await reconnect.value
    }

    func testAutomaticRecoveryReattachesWithoutReplayingInput() async throws {
        let model = LiveTerminalModel(), fixture = TerminalFixture(), target = try session()
        let run = Task { await model.runRecovering(client: fixture, session: target) }
        await waitUntil { await fixture.hasActivePoll() && model.connected }
        await fixture.failPoll("connection-1")
        try await Task.sleep(for: .milliseconds(1300))
        await waitUntil { await fixture.openedCount() == 2 && model.connected }
        let sent = await fixture.sentText(); XCTAssertEqual(sent, [])
        run.cancel(); await fixture.finishAll(); await run.value
    }
    func testUncertainWriteStopsAutomaticRecovery() async throws {
        let model = LiveTerminalModel(), fixture = TerminalFixture(), target = try session()
        let run = Task { await model.runRecovering(client: fixture, session: target) }
        await waitUntil { model.connected }
        model.send("只发送一次")
        await waitUntil { await fixture.writeCount() == 1 }
        await fixture.failWrite("connection-1")
        await run.value
        let opens = await fixture.openedCount(), sent = await fixture.sentText()
        XCTAssertEqual(opens, 1); XCTAssertEqual(sent, ["只发送一次"])
    }
    private func session() throws -> TerminalSession {
        try JSONDecoder().decode(TerminalSession.self, from: Data(#"{"id":"synthetic-session","hostID":"synthetic-host","name":"Synthetic terminal","kind":"tmux","directory":"/tmp"}"#.utf8))
    }
    private func waitUntil(timeout: Duration = .seconds(2), _ condition: @escaping @MainActor () async -> Bool,
                           file: StaticString = #filePath, line: UInt = #line) async {
        let deadline = ContinuousClock.now + timeout
        while ContinuousClock.now < deadline {
            if await condition() { return }
            try? await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("Timed out waiting for controlled fixture state", file: file, line: line)
    }
    func testComposerSendsChineseOnceAndKeepsDraftUntilAcknowledged() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(); let target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        model.draft = "按你说的做 STDDEV 吧"
        let submit = Task { await model.submitDraft() }
        await waitUntil { await fixture.writeCount() == 1 }
        XCTAssertTrue(model.isSendingDraft); XCTAssertEqual(model.draft, "按你说的做 STDDEV 吧")
        await model.submitDraft()
        let sent = await fixture.sentText(); XCTAssertEqual(sent, ["按你说的做 STDDEV 吧\r"])
        await fixture.completeWrite("connection-1"); await submit.value
        XCTAssertEqual(model.draft, ""); XCTAssertFalse(model.isSendingDraft)
        run.cancel(); await fixture.finishAll(); await run.value
    }
    func testReplacingAgentCancelsDraftBehindInFlightWrite() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(); let target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        model.send("first")
        await waitUntil { await fixture.writeCount() == 1 }
        let previous = model.scratch
        previous.text = "original"
        let submit = Task { await model.submitDraft() }
        await waitUntil { model.isSendingDraft }
        model.scratch = SessionScratch()
        await fixture.completeWrite("connection-1")
        await submit.value
        let text = await fixture.sentText()
        XCTAssertEqual(text, ["first"])
        XCTAssertEqual(previous.text, "original")
        XCTAssertEqual(model.draft, "")
        run.cancel(); await fixture.finishAll(); await run.value
    }

    func testFastInputCoalescesQueuedKeystrokesInOrder() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(); let target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        model.send("第")
        await waitUntil { await fixture.writeCount() == 1 }
        for text in ["二", "三", "\u{7f}", "四"] { model.send(text) }
        let before = await fixture.sentText(); XCTAssertEqual(before, ["第"])
        await fixture.completeWrite("connection-1")
        await waitUntil { await fixture.writeCount() == 2 }
        let after = await fixture.sentText(); XCTAssertEqual(after, ["第", "二三\u{7f}四"])
        await fixture.completeWrite("connection-1")
        run.cancel(); await fixture.finishAll(); await run.value
    }
    func testComposerKeepsUncertainDraftAcrossReconnectWithoutResending() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(); let target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }; model.draft = "中文草稿"
        let submit = Task { await model.submitDraft() }
        await waitUntil { await fixture.writeCount() == 1 }
        await fixture.failWrite("connection-1"); await submit.value; await run.value
        XCTAssertEqual(model.draft, "中文草稿"); XCTAssertFalse(model.isSendingDraft)
        let next = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        let count = await fixture.writeCount(); XCTAssertEqual(count, 1); XCTAssertEqual(model.draft, "中文草稿")
        next.cancel(); await fixture.finishAll(); await next.value
    }
    func testDraftDeletionUsesSelectionAndEmptyDeleteCanReachTerminal() {
        let editor = TerminalDraftTextView()
        editor.text = "中文abc"
        editor.selectedRange = NSRange(location: (editor.text as NSString).length, length: 0)
        editor.deleteBackward()
        XCTAssertEqual(editor.text, "中文ab")
        editor.text = ""
        var remoteDeletes = 0
        editor.onEmptyDelete = { remoteDeletes += 1 }
        editor.deleteBackward()
        XCTAssertEqual(remoteDeletes, 1)
    }
    func testTerminalSubmissionPreservesMultilinePasteAndRejectsControlSequences() throws {
        XCTAssertEqual(try TerminalSubmission.encode("你好👋\r\nsecond", bracketedPaste: true), "\u{1b}[200~你好👋\nsecond\u{1b}[201~\r")
        XCTAssertEqual(try TerminalSubmission.encode("echo '你好'", bracketedPaste: false), "echo '你好'\r")
        XCTAssertThrowsError(try TerminalSubmission.encode("one\ntwo", bracketedPaste: false))
        XCTAssertThrowsError(try TerminalSubmission.encode("\u{1b}[201~danger", bracketedPaste: true))
        XCTAssertThrowsError(try TerminalSubmission.encode("bad\u{0}", bracketedPaste: true))
        XCTAssertThrowsError(try TerminalSubmission.encode(String(repeating: "字", count: 11_000), bracketedPaste: true))
    }
    func testLateFailureFromPreviousQueuedWriteCannotDisconnectReplacement() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(); let target = try session()
        let first = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        model.send("old-first")
        await waitUntil { await fixture.writeCount() == 1 }
        model.send("old-queued")
        first.cancel()
        let second = Task { await model.run(client: fixture, session: target) }
        await waitUntil { await fixture.openedCount() == 2 && model.connected }
        await fixture.failWrite("connection-1")
        // Allow both the failed write and its queued successor to finish.
        for _ in 0..<10 { await Task.yield() }
        XCTAssertTrue(model.connected, "A late failure must not disconnect the new run")
        XCTAssertNil(model.error)
        XCTAssertEqual(model.status, "已连接 · SSH")
        let writes = await fixture.writeCount(); XCTAssertEqual(writes, 1, "Do not replay the queued old input")
        second.cancel(); await fixture.finishAll(); await first.value; await second.value
        await waitUntil {
            let firstClosed = await fixture.hasClosed("connection-1"); let secondClosed = await fixture.hasClosed("connection-2")
            return firstClosed && secondClosed
        }
    }
    func testFailedInputClosesOnlyItsConnectionAndDoesNotReplayQueuedInput() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(); let target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }; model.send("uncertain")
        await waitUntil { await fixture.writeCount() == 1 }; model.send("queued")
        await fixture.failWrite("connection-1")
        await waitUntil { await fixture.hasClosed("connection-1") }
        await run.value
        XCTAssertFalse(model.connected); XCTAssertEqual(model.status, "未连接")
        XCTAssertTrue(model.error?.contains("输入未确认送达") == true, "Closing the failed stream must preserve the uncertain delivery warning")
        model.send("disabled")
        let count = await fixture.writeCount(); XCTAssertEqual(count, 1)
        let next = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }; XCTAssertNil(model.error)
        let afterReconnect = await fixture.writeCount(); XCTAssertEqual(afterReconnect, 1)
        model.send("new input"); await waitUntil { await fixture.writeCount() == 2 }
        let destinations = await fixture.sentTo(); XCTAssertEqual(destinations, ["connection-1", "connection-2"])
        next.cancel(); await fixture.finishAll(); await next.value
    }
    func testKeyboardOrRotationDuringOpenSynchronizesTheLatestDimensions() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(delaysOpening: true); let target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { await fixture.openedCount() == 1 }
        model.resize(columns: 132, rows: 37)
        await fixture.completeOpen()
        await waitUntil { await fixture.lastSize() == [132, 37] }
        XCTAssertTrue(model.connected)
        run.cancel(); await fixture.finishAll(); await run.value
    }
    func testBlockedResizeAllowsTypingAndCollapsesDragToLatestGrid() async throws {
        let model = LiveTerminalModel(), fixture = TerminalFixture(), target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        await fixture.holdResizes()
        model.resize(columns: 90, rows: 35)
        model.send("文")
        await waitUntil { await fixture.sizeCount() == 1 }
        await waitUntil { await fixture.writeCount() == 1 }
        await fixture.completeWrite("connection-1")
        for col in 91...140 { model.resize(columns: col, rows: 35) }
        model.send("字")
        await waitUntil { await fixture.writeCount() == 2 }
        let text = await fixture.sentText()
        XCTAssertEqual(text, ["文", "字"])
        let before = await fixture.sizeCount()
        XCTAssertEqual(before, 1, "Do not overlap two HTTP resizes")
        await fixture.completeWrite("connection-1")
        await fixture.completeResize()
        await waitUntil { await fixture.lastSize() == [140, 35] }
        let total = await fixture.sizeCount()
        XCTAssertEqual(total, 2)
        await fixture.completeResize()
        let cancelled = await fixture.cancelledResizeCount()
        XCTAssertEqual(cancelled, 0)
        run.cancel()
        await fixture.finishAll()
        await run.value
    }

    func testOnlyMouseCoordinatesWaitForTheirGridAndStaleGridIsDropped() async throws {
        let model = LiveTerminalModel(), fixture = TerminalFixture(), target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        await fixture.holdResizes()
        model.resize(columns: 100, rows: 40)
        let stale = Task { await model.sendMouseReport("\u{1b}[<0;3;4M") }
        await waitUntil { await fixture.sizeCount() == 1 }
        model.resize(columns: 80, rows: 20)
        let current = Task { await model.sendMouseReport("\u{1b}[<0;2;5M") }
        model.send("a")
        await waitUntil { await fixture.writeCount() == 1 }
        let during = await fixture.sentText()
        XCTAssertEqual(during, ["a"])
        await fixture.completeWrite("connection-1")
        await fixture.completeResize()
        await waitUntil { await fixture.lastSize() == [80, 20] }
        await stale.value
        let stillWaiting = await fixture.writeCount()
        XCTAssertEqual(stillWaiting, 1)
        await fixture.completeResize()
        await current.value
        await waitUntil { await fixture.writeCount() == 2 }
        let final = await fixture.sentText()
        XCTAssertEqual(final, ["a", "\u{1b}[<0;2;5M"])
        await fixture.completeWrite("connection-1")
        run.cancel()
        await fixture.finishAll()
        await run.value
    }

    func testDetachedSurfaceParsesLiveBytesAndKeepsItsGridWhenRebound() async throws {
        let model = LiveTerminalModel(), fixture = TerminalFixture(), target = try session()
        let surface = NativeTerminalSurface(frame: CGRect(x: 0, y: 0, width: 420, height: 300))
        surface.bind(to: model)
        model.view = surface
        model.hydratePreview("disk preview")
        surface.renderingVisible = false
        surface.applyAppearance(font: .menlo, size: 14, foreground: .black, background: .white)
        surface.prepareDetachedInMemorySurface()
        let grid = try XCTUnwrap(surface.surfaceGridDimensions)
        XCTAssertGreaterThan(grid.columns, 0)

        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { await fixture.hasActivePoll() }
        try await fixture.completePoll("connection-1", data: "prewarmed text\r\n")
        await waitUntil { surface.assistantScreen().text.contains("prewarmed text") }
        XCTAssertNotNil(model.cachedPreviewText)
        let original = surface.surface
        surface.bind(to: model)
        XCTAssertTrue(surface.surface === original)

        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let root = UIViewController(); window.rootViewController = root
        root.view.addSubview(surface)
        window.makeKeyAndVisible()
        surface.renderingVisible = true
        await waitUntil { model.cachedPreviewText == nil }
        XCTAssertTrue(surface.assistantScreen().text.contains("prewarmed text"))
        surface.stop()
        window.isHidden = true
        run.cancel()
        await fixture.finishAll()
        await run.value
    }
    func testDirectChineseCompositionSendsCommittedTextOnceWithoutSpaces() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(); let target = try session()
        model.predictiveEchoEnabled = true
        let surface = NativeTerminalSurface(frame: CGRect(x: 0, y: 0, width: 430, height: 300))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let root = UIViewController(); window.rootViewController = root
        surface.bind(to: model)
        surface.applyAppearance(font: .menlo, size: 14, foreground: .black, background: .white)
        root.view.addSubview(surface); window.makeKeyAndVisible()
        model.view = surface; surface.directInput = true
        await waitUntil { surface.surface != nil }
        defer { surface.stop(); window.isHidden = true }
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        surface.setMarkedText("dangqian", selectedRange: NSRange(location: 8, length: 0))
        let composing = await fixture.sentText(); XCTAssertTrue(composing.isEmpty)
        surface.insertText("当前")
        await waitUntil { await fixture.writeCount() == 1 }
        let committed = await fixture.sentText(); XCTAssertEqual(committed, ["当前"])
        XCTAssertEqual(model.predictedEchoText, "当前")
        let badge = try XCTUnwrap(surface.subviews.compactMap { $0 as? UILabel }.first { $0.text == "当前" })
        XCTAssertFalse(badge.isHidden)
        XCTAssertEqual(badge.attributedText?.attribute(.underlineStyle, at: 0, effectiveRange: nil) as? Int,
                       NSUnderlineStyle.single.rawValue)
        surface.unmarkText()
        await fixture.completeWrite("connection-1")
        for _ in 0..<10 { await Task.yield() }
        let once = await fixture.sentText(); XCTAssertEqual(once, ["当前"])
        await waitUntil { await fixture.hasActivePoll() }
        try await fixture.completePoll("connection-1", data: "当前")
        await waitUntil { model.predictedEchoText.isEmpty }
        XCTAssertTrue(badge.isHidden)
        run.cancel(); await fixture.finishAll(); await run.value
    }
    func testToolbarKeysFollowTheEngineCursorMode() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(); let target = try session()
        let surface = NativeTerminalSurface(frame: CGRect(x: 0, y: 0, width: 430, height: 300))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let root = UIViewController(); window.rootViewController = root
        surface.bind(to: model)
        surface.applyAppearance(font: .menlo, size: 14, foreground: .black, background: .white)
        root.view.addSubview(surface); window.makeKeyAndVisible()
        model.view = surface
        await waitUntil { surface.surface != nil }
        defer { surface.stop(); window.isHidden = true }
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        surface.receiveOutput("\u{1b}[?1h")
        try await Task.sleep(for: .milliseconds(80))
        model.sendKey(.arrowUp)
        await waitUntil { await fixture.writeCount() == 1 }
        let application = await fixture.sentText()
        XCTAssertEqual(application.joined(), "\u{1b}OA")
        await fixture.completeWrite("connection-1")
        surface.receiveOutput("\u{1b}[?1l")
        try await Task.sleep(for: .milliseconds(80))
        model.sendKey(.arrowUp)
        await waitUntil { await fixture.writeCount() == 2 }
        await fixture.completeWrite("connection-1")
        model.sendKey(.c, modifiers: .ctrl)
        await waitUntil { await fixture.writeCount() == 3 }
        await fixture.completeWrite("connection-1")
        model.sendKey(.backspace)
        await waitUntil { await fixture.writeCount() == 4 }
        let regular = await fixture.sentText()
        XCTAssertEqual(regular.joined(), "\u{1b}OA\u{1b}[A\u{3}\u{7f}")
        await fixture.completeWrite("connection-1")
        run.cancel(); await fixture.finishAll(); await run.value
    }
    func testCancelledOpeningClosesLateConnectionWithoutPresentingIt() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(delaysOpening: true); let target = try session()
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { await fixture.openedCount() == 1 }; run.cancel(); await fixture.completeOpen(); await run.value
        await waitUntil { await fixture.hasClosed("connection-1") }
        XCTAssertFalse(model.connected); XCTAssertNil(model.error)
        let count = await fixture.writeCount(); XCTAssertEqual(count, 0)
    }

    func testSyncSizeResendsCurrentGridEvenWhenLocalDimensionsAreUnchanged() async throws {
        let model = LiveTerminalModel(); let fixture = TerminalFixture(); let target = try session()
        model.resize(columns: 56, rows: 32)
        let run = Task { await model.run(client: fixture, session: target) }
        await waitUntil { model.connected }
        // resize() with identical dimensions is a no-op; syncSize() must still notify the Mac.
        model.resize(columns: 56, rows: 32)
        try await Task.sleep(for: .milliseconds(80))
        let countAfterNoOp = await fixture.sizeCount()
        XCTAssertEqual(countAfterNoOp, 0)

        model.syncSize()
        await waitUntil { await fixture.sizeCount() == 1 }
        let lastSize = await fixture.lastSize()
        XCTAssertEqual(lastSize, [56, 32])
        run.cancel(); await fixture.finishAll(); await run.value
    }

    func testBotAccessSheetResolvesDirectConversationByBotIDOrName() {
        let snapshot: JSONValue = [
            "bots": [
                ["id": "bot-1", "name": "定期执行 github 代码审查"],
            ],
            "conversations": [
                ["id": "conv-group", "kind": "group", "name": "群聊", "memberIds": ["bot-1"]],
                ["id": "conv-direct", "kind": "direct", "name": "定期执行 github 代码审查", "memberIds": ["bot-1"]],
            ],
        ]
        XCTAssertEqual(
            BotAccessRequestSheet.findDirectConversationID(in: snapshot, botID: "bot-1", botName: nil),
            "conv-direct"
        )
        XCTAssertEqual(
            BotAccessRequestSheet.findDirectConversationID(in: snapshot, botID: nil, botName: "定期执行 github 代码审查"),
            "conv-direct"
        )
        XCTAssertNil(
            BotAccessRequestSheet.findDirectConversationID(in: snapshot, botID: "missing", botName: "other")
        )
    }
}

import XCTest
import UIKit
@testable import MoshiCore
@testable import Moshi

@MainActor final class W01TerminalOptTests: XCTestCase {
    func testFrameCombinesFragmentsAndBoundsHistoryAtScalarBoundary() {
        var batch = TerminalFrameBuffer()
        let packets = (0..<1_000).map { "第\($0)行🙂\r\n" }
        for packet in packets {
            var bytes = Data(packet.utf8)
            XCTAssertFalse(batch.fill(from: &bytes))
            XCTAssertTrue(bytes.isEmpty)
        }
        XCTAssertEqual(batch.take(), Data(packets.joined().utf8))
        XCTAssertTrue(batch.isEmpty)
        XCTAssertEqual(batch.take(), Data())
        let large = String(repeating: "🙂", count: TerminalFrameBuffer.byteLimit / 4) + "z"
        var bytes = Data(large.utf8)
        XCTAssertTrue(batch.fill(from: &bytes))
        XCTAssertEqual(batch.take().count, TerminalFrameBuffer.byteLimit)
        XCTAssertEqual(bytes, Data("z".utf8))
        var history = "history"
        TerminalFrameBuffer.appendHistory(large, to: &history)
        XCTAssertEqual(history, String(repeating: "🙂", count: 8_999) + "z")
        TerminalFrameBuffer.appendHistory(String(repeating: "x", count: 14_000), to: &history)
        XCTAssertFalse(history.contains("�"))
        XCTAssertLessThanOrEqual(history.utf8.count, 36_000)
    }

    func testTinyPacketsShareBothFrameBudgets() {
        var bytes = TerminalFrameBudget()
        for _ in 0..<128 { bytes.charge(bytes: 1024, time: .nanoseconds(1)) }
        XCTAssertTrue(bytes.exhausted)
        XCTAssertEqual(bytes.remaining, 0)
        var cpu = TerminalFrameBudget()
        for _ in 0..<20 { cpu.charge(bytes: 1, time: .microseconds(100)) }
        XCTAssertTrue(cpu.exhausted)
        XCTAssertGreaterThan(cpu.remaining, 0)
    }

    func testBinaryResetNeedsMultipleDisplayIntervalsAndOnlyCommitsFinalCursor() async throws {
        let model = LiveTerminalModel()
        let stream = W01OutputStream()
        let target = try XCTUnwrap(WorkspaceStore().snapshot.sessions.first)
        var deliveries = 0, cursors: [Int] = []
        model.outputObserver = { deliveries += 1 }
        model.saveTerminalResume = { cursors.append($0.lastCursor) }
        let run = Task { await model.run(client: stream, session: target) }
        defer { run.cancel(); stream.finish() }
        try await waitFor { stream.opened }
        let reset = Data((String(repeating: "界🙂", count: 260_000) + "end").utf8)
        let started = ContinuousClock.now
        stream.emit(.bytes(cursor: 42, data: reset, reset: true, truncated: true))
        stream.emit(.exit(cursor: 42, exitCode: 0))
        await run.value
        XCTAssertGreaterThanOrEqual(deliveries, (reset.count + TerminalFrameBuffer.byteLimit - 1) / TerminalFrameBuffer.byteLimit)
        XCTAssertGreaterThan(started.duration(to: .now), .milliseconds(100))
        XCTAssertEqual(cursors.last, 42)
        XCTAssertTrue(model.recentOutput.hasSuffix("end"))
        XCTAssertFalse(model.recentOutput.contains("�"))
    }

    func testLargeResetIsBoundedAndPreservesUTF8AndModeState() async throws {
        let text = String(repeating: "中文🙂", count: 199_990) + "\u{1b}[?2004hPassword:"
        let worker = TerminalOutputProcessor()
        var batch = TerminalFrameBuffer()
        var output = await worker.prepare(text, modes: TerminalModeTracker(), history: "old",
                                          echo: TerminalEchoPredictor(), predict: false)
        var rebuilt = Data()
        while !output.bytes.isEmpty {
            let more = batch.fill(from: &output.bytes)
            let piece = batch.take()
            XCTAssertLessThanOrEqual(piece.count, TerminalFrameBuffer.byteLimit)
            XCTAssertNotNil(String(data: piece, encoding: .utf8))
            rebuilt.append(piece)
            if !more { XCTAssertTrue(output.bytes.isEmpty) }
        }
        XCTAssertEqual(rebuilt, Data(text.utf8))
        XCTAssertTrue(output.modes.bracketedPaste)
        XCTAssertLessThanOrEqual(output.history.utf8.count, 36_000)
        var echo = output.echo
        XCTAssertFalse(echo.predictInput("secret").isActive)
    }

    func testClockCoalescesAndDoesNotRetainIdleOwner() async throws {
        var deliveries = 0
        var clock: TerminalFrameClock? = TerminalFrameClock { deliveries += 1 }
        let isReleased = { [weak clock] in clock == nil }
        for _ in 0..<1_000 { clock?.request(visible: true) }
        try await waitFor { deliveries == 1 }
        for _ in 0..<1_000 { clock?.request(visible: false) }
        try await waitFor { deliveries == 2 }
        clock?.request(visible: true)
        clock = nil
        XCTAssertTrue(isReleased())
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(deliveries, 2)
    }

    func testSnapshotNeedsDrainedBottomDrawAfterLastFragment() {
        let start = ContinuousClock.now
        var gate = TerminalSnapshotGate()
        gate.didRender()
        XCTAssertEqual(gate.action(at: start, pending: false, atBottom: true), .waitForRender)
        gate.received(at: start)
        gate.didRender()
        XCTAssertEqual(gate.action(at: start + .milliseconds(10), pending: false, atBottom: true), .checkNextFrame)
        gate.received(at: start + .milliseconds(20))
        let end = start + .milliseconds(100)
        XCTAssertEqual(gate.action(at: end, pending: false, atBottom: true), .waitForRender)
        gate.didRender()
        XCTAssertEqual(gate.action(at: end, pending: true, atBottom: true), .waitForRender)
        XCTAssertEqual(gate.action(at: end, pending: false, atBottom: false), .scrollToBottom)
        XCTAssertEqual(gate.action(at: end, pending: false, atBottom: true), .waitForRender)
        gate.didRender()
        XCTAssertEqual(gate.action(at: end, pending: false, atBottom: true), .reveal)
    }

    func testContinuousOutputAndBlankHeartbeatStillRequireADraw() {
        var gate = TerminalSnapshotGate()
        let start = ContinuousClock.now
        gate.confirmCatchUp()
        XCTAssertEqual(gate.action(at: start, pending: false, atBottom: true), .waitForRender)
        gate.didRender()
        XCTAssertEqual(gate.action(at: start, pending: false, atBottom: true), .reveal)
        gate.detached()
        XCTAssertEqual(gate.action(at: start, pending: false, atBottom: true), .waitForRender)
        gate.received(at: start)
        let end = start + .milliseconds(310)
        gate.received(at: end)
        XCTAssertEqual(gate.action(at: end, pending: false, atBottom: true), .waitForRender)
        gate.didRender()
        XCTAssertEqual(gate.action(at: end, pending: false, atBottom: true), .reveal)
    }

    func testPrewarmKeepsAnOlderSelectedGridWhenAnotherCandidateIsNew() throws {
        let store = WorkspaceStore()
        let ids = store.snapshot.sessions.map(\.id)
        let pool = WarmSessionPool(capacity: 3)
        defer { pool.reset() }
        let selected = pool.peekModels(for: ids[0], store: store)
        let grid = pool.terminalSurface(for: selected.terminal)
        let victim = pool.peekModels(for: ids[1], store: store)
        let active = pool.activate(sessionID: ids[2], store: store)
        pool.prewarm(sessionIDs: [ids[0], ids[0], ids[3]], store: store)
        XCTAssertTrue(pool.peekModels(for: ids[0], store: store).terminal === selected.terminal)
        XCTAssertTrue(pool.retainsTerminalSurface(grid, for: selected.terminal))
        XCTAssertTrue(pool.peekModels(for: ids[2], store: store).agent === active.agent)
        XCTAssertFalse(pool.peekModels(for: ids[1], store: store).terminal === victim.terminal)
    }

    func testPagerPrioritizesReturnTargetAndWrapsToFirstSibling() {
        let store = WorkspaceStore()
        let siblings = Array(store.topology.sessions.filter { $0.isOpenable && $0.session.kind == .tmux }.prefix(3))
        let switcher = SessionSwitcher(subtitle: "", groups: [.init(id: "near", title: nil, sessions: siblings)], select: { _ in })
        let ids = siblings.map(\.id)
        XCTAssertEqual(switcher.nextSibling(after: ids[0]), ids[1])
        XCTAssertEqual(switcher.nextSibling(after: ids[2]), ids[0])
        XCTAssertNil(switcher.nextSibling(after: "missing"))
        let pool = WarmSessionPool(capacity: 2)
        defer { pool.reset() }
        let first = pool.activate(sessionID: ids[0], store: store, nextSessionID: ids[1]).terminal
        let surface = pool.terminalSurface(for: first)
        let second = pool.peekModels(for: ids[1], store: store)
        let activated = pool.activate(sessionID: ids[1], store: store, nextSessionID: ids[2])
        XCTAssertTrue(activated.terminal === second.terminal)
        pool.prewarm(sessionIDs: [ids[2]], store: store)
        XCTAssertTrue(pool.retainsTerminalSurface(surface, for: first))
        XCTAssertTrue(pool.activate(sessionID: ids[0], store: store).terminal === first)
    }

    func testMemoryPressureRecyclesOnlyInactiveGridsAndSuppressesRewarming() {
        let store = WorkspaceStore()
        let ids = store.snapshot.sessions.map(\.id)
        let pool = WarmSessionPool(capacity: 3)
        defer { pool.reset() }
        let active = pool.activate(sessionID: ids[0], store: store).terminal
        let activeView = pool.terminalSurface(for: active)
        let warm = pool.peekModels(for: ids[1], store: store).terminal
        let warmView = pool.terminalSurface(for: warm)
        pool.handleMemoryWarning()
        XCTAssertNil(warm.view)
        XCTAssertFalse(pool.retainsTerminalSurface(warmView, for: warm))
        XCTAssertTrue(pool.terminalSurface(for: active) === activeView)
        pool.prewarm(sessionIDs: ids, store: store)
        pool.deactivate(terminal: active)
        let next = pool.activate(sessionID: ids[1], store: store).terminal
        XCTAssertFalse(warm === next)
        XCTAssertNil(active.view)
        pool.suspendAll()
        pool.resumeAll()
        let retained = pool.peekModels(for: ids[0], store: store).terminal
        _ = pool.peekModels(for: ids[2], store: store)
        XCTAssertTrue(pool.peekModels(for: ids[0], store: store).terminal === retained)
    }

    func testSupersededHolderCannotResizeReparentedSurface() {
        let view = NativeTerminalSurface(frame: .zero)
        let old = TerminalHolder(terminal: view)
        old.frame = CGRect(x: 0, y: 0, width: 340, height: 450)
        old.layoutIfNeeded()
        let current = TerminalHolder(terminal: view)
        current.frame = CGRect(x: 0, y: 0, width: 420, height: 380)
        current.layoutIfNeeded()
        let frame = view.frame
        XCTAssertEqual(frame.size, CGSize(width: 404, height: 380))
        old.place(height: 600, lift: 30, animated: false)
        old.layoutIfNeeded()
        XCTAssertEqual(view.frame, frame)
    }

    func testColdAndResetReplayRevealOnlyBottomAndKeepWarmScrollPosition() async throws {
        let model = LiveTerminalModel()
        let stream = W01OutputStream()
        let (window, view) = try mount(model)
        let grid = try XCTUnwrap(view.surface)
        var captures: [String] = []
        model.saveViewportPreview = { captures.append($0) }
        let target = try XCTUnwrap(WorkspaceStore().snapshot.sessions.first)
        let run = Task { await model.run(client: stream, session: target) }
        defer { run.cancel(); stream.finish(); view.stop(); window.isHidden = true }
        try await waitFor { stream.opened }
        XCTAssertEqual(model.cachedPreviewText, "")
        let lines = (1...160).map { "history-\($0)\r\n" }.joined()
        stream.emit(.data(cursor: 1, text: lines, truncated: false))
        stream.emit(.data(cursor: 2, text: "first-tail", truncated: false))
        try await waitFor { model.cachedPreviewText == nil }
        XCTAssertTrue(view.isAtBottom)
        XCTAssertTrue(view.assistantScreen().text.contains("first-tail"))
        try await waitFor { captures.last?.contains("first-tail") == true }
        XCTAssertEqual(captures.count, 1)

        XCTAssertTrue(grid.scrollToRow(10))
        try await waitFor { !view.isAtBottom }
        let reading = view.assistantScreen().text
        XCTAssertFalse(reading.contains("first-tail"))
        view.renderingVisible = false
        view.removeFromSuperview()
        stream.emit(.data(cursor: 3, text: "\r\noffscreen", truncated: false))
        try await waitFor { model.recentOutput.hasSuffix("offscreen") && view.pendingOutputByteCount == 0 }
        window.rootViewController?.view.addSubview(view)
        view.renderingVisible = true
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertTrue(view.surface === grid)
        XCTAssertEqual(view.assistantScreen().text, reading)
        XCTAssertEqual(captures.count, 1)
        XCTAssertNil(model.cachedPreviewText)

        model.hydratePreview("cached bottom")
        stream.emit(.reset(cursor: 4, text: lines, truncated: true))
        stream.emit(.data(cursor: 5, text: "reset-tail", truncated: false))
        try await waitFor { model.lastResyncedAt != nil && model.cachedPreviewText == nil }
        XCTAssertTrue(view.isAtBottom)
        XCTAssertTrue(view.assistantScreen().text.contains("reset-tail"))
        XCTAssertEqual(model.recentOutput, lines + "reset-tail")
    }

    func testBurstAndExitDeliverEveryByteAndFlushTheLastCursor() async throws {
        let model = LiveTerminalModel()
        let stream = W01OutputStream()
        let (window, view) = try mount(model)
        let target = try XCTUnwrap(WorkspaceStore().snapshot.sessions.first)
        var deliveries = 0
        var cursor: Int?
        model.outputObserver = { deliveries += 1 }
        model.saveTerminalResume = { cursor = $0.lastCursor }
        let run = Task { await model.run(client: stream, session: target) }
        defer { run.cancel(); stream.finish(); view.stop(); window.isHidden = true }
        try await waitFor { stream.opened }
        for n in 1...1_000 { stream.emit(.data(cursor: n, text: "x", truncated: false)) }
        stream.emit(.exit(cursor: 1_001, exitCode: 0))
        await run.value
        try await waitFor { model.cachedPreviewText == nil }
        XCTAssertEqual(model.connectionState, .exited(0))
        XCTAssertEqual(model.recentOutput, String(repeating: "x", count: 1_000))
        XCTAssertEqual(cursor, 1_001)
        XCTAssertTrue((1..<1_000).contains(deliveries))
        print("W01: 1000 stream packets, \(deliveries) host deliveries")
    }

    func testSensitivePromptAndModeTrackingSurviveFrameBoundaries() async throws {
        let model = LiveTerminalModel()
        let stream = W01OutputStream()
        let view = NativeTerminalSurface(frame: .zero)
        view.bind(to: model)
        model.view = view
        model.predictiveEchoEnabled = true
        let target = try XCTUnwrap(WorkspaceStore().snapshot.sessions.first)
        let run = Task { await model.run(client: stream, session: target) }
        defer { run.cancel(); stream.finish(); view.stop() }
        var confirmations = 0
        model.onLivePollSucceeded = { confirmations += 1 }
        try await waitFor { stream.opened }
        stream.emit(.data(cursor: 1, text: "\u{1b}[?20", truncated: false))
        try await waitFor { model.recentOutput.hasSuffix("20") }
        stream.emit(.data(cursor: 2, text: "04hPassword:", truncated: false))
        try await waitFor { confirmations == 2 }
        model.send("hidden")
        XCTAssertTrue(view.bracketedPasteEnabled)
        XCTAssertTrue(model.predictedEchoText.isEmpty)
        stream.emit(.reset(cursor: 3, text: "\r\n$", truncated: false))
        try await waitFor { model.recentOutput == "\r\n$" }
        XCTAssertFalse(view.bracketedPasteEnabled)
        model.send("visible")
        XCTAssertEqual(model.predictedEchoText, "visible")
    }

    private func mount(_ model: LiveTerminalModel) throws -> (UIWindow, NativeTerminalSurface) {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        let root = UIViewController()
        window.rootViewController = root
        let view = NativeTerminalSurface(frame: CGRect(x: 0, y: 0, width: 420, height: 320))
        view.bind(to: model)
        model.view = view
        view.applyAppearance(font: .menlo, size: 14, foreground: .black, background: .white)
        root.view.addSubview(view)
        window.makeKeyAndVisible()
        root.view.layoutIfNeeded()
        return (window, view)
    }

    private func waitFor(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = ContinuousClock.now + .seconds(3)
        while !condition() {
            guard ContinuousClock.now < deadline else {
                XCTFail("Timed out waiting for terminal state", file: file, line: line)
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(5))
        }
    }
}

@MainActor private final class W01OutputStream: LiveTerminalTransport {
    nonisolated let supportsBinaryTerminalStream = true
    private let channel = AsyncThrowingStream<TerminalStreamEvent, any Error>.makeStream()
    private(set) var opened = false

    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int) async throws -> TerminalOpened {
        TerminalOpened(connectionId: "w01", transport: "tmux", attachmentId: "attach", generation: "1")
    }
    func openTerminalStream(_ connectionID: String, cursor: Int, resync: Bool) async throws -> AsyncThrowingStream<TerminalStreamEvent, any Error> {
        opened = true
        return channel.stream
    }
    func emit(_ event: TerminalStreamEvent) { channel.continuation.yield(event) }
    func finish() { channel.continuation.finish() }
    func pollTerminal(_ connectionID: String, cursor: Int) async throws -> TerminalOutput { throw MacError.invalidResponse }
    func writeTerminal(_ connectionID: String, data: String) async throws {}
    func resizeTerminal(_ connectionID: String, columns: Int, rows: Int) async throws {}
    func closeTerminal(_ connectionID: String) async { finish() }
}

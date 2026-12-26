import Foundation
import Synchronization
import XCTest
@testable import Moshi
@testable import MoshiCore

private actor SafetyTerminalTransport: LiveTerminalTransport {
    let firstWrite = AsyncStream<Void>.makeStream()
    private(set) var sent: [String] = []
    private(set) var sizes: [[Int]] = []
    private var failures: Int

    init(failures: Int = 0) { self.failures = failures }

    func openTerminal(hostID: String, sessionID: String, columns: Int, rows: Int) async throws -> TerminalOpened {
        TerminalOpened(connectionId: "controlled", transport: "ssh")
    }
    func pollTerminal(_ connectionID: String, cursor: Int) async throws -> TerminalOutput {
        try await Task.sleep(for: .seconds(30))
        throw CancellationError()
    }
    func writeTerminal(_ connectionID: String, data: String) async throws {
        sent.append(data)
        if data == "blocking" { for await _ in firstWrite.stream { break } }
    }
    func resizeTerminal(_ connectionID: String, columns: Int, rows: Int) async throws {
        sizes.append([columns, rows])
        if failures > 0 { failures -= 1; throw URLError(.timedOut) }
    }
    func closeTerminal(_ connectionID: String) async { firstWrite.continuation.finish() }
}

/// Replace the socket, keeping the real PCM writer, completion deadline and release path.
@MainActor private final class ControlledVolcano: SpeechRecognizing {
    let recognizer: VolcanoRecognizer
    let send: @Sendable (Data, Bool) async throws -> Void
    var onText: ((VolcanoFrame.Response) -> Void)? {
        get { recognizer.onText }
        set { recognizer.onText = newValue }
    }
    var onFailure: ((Error) -> Void)? {
        get { recognizer.onFailure }
        set { recognizer.onFailure = newValue }
    }
    var heardBack: Bool { recognizer.heardBack }
    var audioSink: VoiceSampleSink { recognizer.audioSink }
    var incompleteReason: String? { recognizer.incompleteReason }

    init(_ recognizer: VolcanoRecognizer, send: @escaping @Sendable (Data, Bool) async throws -> Void) {
        self.recognizer = recognizer
        self.send = send
    }
    func start(plan: HotwordPlan) async throws { recognizer.beginAudio(send: send) }
    func finish() async -> String { await recognizer.finish() }
    func cancel() { recognizer.cancel() }
}

@MainActor final class TerminalAndVoiceSafetyTests: XCTestCase {
    private func waitFor(_ condition: @MainActor () async -> Bool,
                         file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = ContinuousClock.now + .seconds(4)
        while ContinuousClock.now < deadline {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("Timed out waiting for transport", file: file, line: line)
        throw URLError(.timedOut)
    }

    private func connect(_ model: LiveTerminalModel, _ transport: SafetyTerminalTransport) async throws -> Task<Void, Never> {
        let session = try JSONDecoder().decode(TerminalSession.self, from: Data(
            #"{"id":"session","hostID":"host","name":"test","kind":"tmux","directory":"/tmp"}"#.utf8))
        let run = Task { await model.run(client: transport, session: session) }
        try await waitFor { model.connected }
        return run
    }

    func testLateVoiceAndScriptDoNotReplaceAnotherAgentOrLoseTheOriginalTranscript() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let pool = SessionScratch.Pool(drafts: DraftPersistenceHelper(fileURL: directory.appending(path: "drafts.json")))
        let a = ConversationScope(pairingKey: "pair", hostID: "host", sessionID: "session", transcriptIdentity: "a")
        let b = ConversationScope(pairingKey: "pair", hostID: "host", sessionID: "session", transcriptIdentity: "b")
        let model = LiveTerminalModel(), connection = UUID()
        model.scratch = pool.session(a)
        model.draft = "A"
        let target = model.draftTarget(scope: a, connection: connection)
        target.scratch.recordingVoice = true
        model.scratch = pool.session(b)
        model.draft = "B"
        model.images = [TerminalImage(path: "B.png", thumbnail: nil)]
        await pool.trim(memoryWarning: true)?.value
        XCTAssertTrue(pool.session(a) === target.scratch)
        XCTAssertNil(model.acceptVoice("late", target: target, scope: b, connection: connection))
        target.scratch.recordingVoice = false
        XCTAssertFalse(model.replaceDraft(with: "script", target: target, scope: b, connection: connection))
        XCTAssertEqual(model.draft, "B")
        XCTAssertEqual(model.images.map(\.path), ["B.png"])
        XCTAssertTrue(model.scratch.pendingVoice.isEmpty)
        await pool.trim(memoryWarning: true)?.value
        model.scratch = pool.session(a)
        XCTAssertEqual(model.draft, "A")
        XCTAssertEqual(model.scratch.pendingVoice, "late")
        XCTAssertFalse(target.matches(model, scope: a, connection: connection))
        await pool.drafts.flushAndWait()
    }

    func testVoiceAndReplacementRecheckTextImageAndConnectionRevisions() throws {
        let model = LiveTerminalModel(), connection = UUID()
        model.draft = "draft"
        let beforeEdit = model.draftTarget(scope: nil, connection: connection)
        model.draft = "edited"
        model.draft = "draft"
        XCTAssertNil(model.acceptVoice("stale", target: beforeEdit, scope: nil, connection: connection))
        let beforeImage = model.draftTarget(scope: nil, connection: connection)
        model.images = [TerminalImage(path: "image", thumbnail: nil)]
        XCTAssertFalse(model.replaceDraft(with: "script", target: beforeImage, scope: nil, connection: connection))
        let target = model.draftTarget(scope: nil, connection: connection)
        XCTAssertNil(model.acceptVoice("other", target: target, scope: nil, connection: UUID()))
        XCTAssertEqual(model.draft, "draft")
        XCTAssertEqual(model.images.map(\.path), ["image"])
        let updated = try XCTUnwrap(model.acceptVoice("fresh", target: target, scope: nil, connection: connection))
        XCTAssertTrue(updated.matches(model, scope: nil, connection: connection))
        XCTAssertTrue(model.replaceDraft(with: "script", target: updated, scope: nil, connection: connection))
        XCTAssertEqual(model.draft, "script")
        XCTAssertTrue(model.images.isEmpty)
    }

    func testFirstKeystrokeAfterABAReturnReachesTransport() async throws {
        for returnWhileBlocked in [false, true] {
            let model = LiveTerminalModel(), transport = SafetyTerminalTransport()
            let run = try await connect(model, transport)
            defer { run.cancel(); transport.firstWrite.continuation.finish() }
            let original = model.scratch
            model.send("blocking")
            try await waitFor { await transport.sent.count == 1 }
            let stale = try XCTUnwrap(model.send("stale"))
            model.scratch = SessionScratch()
            if returnWhileBlocked { model.scratch = original }
            transport.firstWrite.continuation.finish()
            let delivered = await stale.value
            XCTAssertFalse(delivered)
            XCTAssertFalse(model.hasQueuedInput)
            model.scratch = original
            let current = try XCTUnwrap(model.send("new"))
            let success = await current.value
            XCTAssertTrue(success)
            let sent = await transport.sent
            XCTAssertEqual(sent, ["blocking", "new"])
        }
    }

    func testVoiceDraftChangedWhileWaitingBehindWriteDoesNotSubmit() async throws {
        let model = LiveTerminalModel(), transport = SafetyTerminalTransport(), connection = UUID()
        let run = try await connect(model, transport)
        defer { run.cancel(); transport.firstWrite.continuation.finish() }
        model.send("blocking")
        try await waitFor { await transport.sent.count == 1 }
        let target = model.draftTarget(scope: nil, connection: connection)
        let updated = try XCTUnwrap(model.acceptVoice("spoken", target: target, scope: nil, connection: connection))
        let submit = Task {
            await model.submitDraft { updated.matches(model, scope: nil, connection: connection) }
        }
        try await waitFor { model.hasQueuedInput }
        model.draft = "edited"
        transport.firstWrite.continuation.finish()
        await submit.value
        let sent = await transport.sent
        XCTAssertEqual(sent, ["blocking"])
        XCTAssertEqual(model.draft, "edited")
    }

    func testFailedResizeRecoversWithoutLayoutChangeAndDropsStaleMouse() async throws {
        let model = LiveTerminalModel(), transport = SafetyTerminalTransport(failures: 1)
        let run = try await connect(model, transport)
        defer { run.cancel(); transport.firstWrite.continuation.finish() }
        model.resize(columns: 90, rows: 42)
        await model.sendMouseReport("lost")
        try await waitFor { await transport.sizes.count == 2 && model.error == nil }
        model.send("blocking")
        try await waitFor { await transport.sent.count == 1 }
        await model.sendMouseReport("stale")
        model.resize(columns: 90, rows: 44)
        transport.firstWrite.continuation.finish()
        await model.sendMouseReport("new")
        try await waitFor { await transport.sent.count >= 2 }
        let sent = await transport.sent, sizes = await transport.sizes
        XCTAssertEqual(sent, ["blocking", "new"])
        XCTAssertEqual(sizes, [[90, 42], [90, 42], [90, 44]])
    }

    func testMouseCanRestartSynchronizationAfterBoundedRetries() async throws {
        let model = LiveTerminalModel(), transport = SafetyTerminalTransport(failures: 4)
        let run = try await connect(model, transport)
        defer { run.cancel() }
        model.resize(columns: 90, rows: 42)
        try await waitFor { await transport.sizes.count == 4 }
        try await Task.sleep(for: .milliseconds(100))
        let count = await transport.sizes.count
        XCTAssertEqual(count, 4)
        await model.sendMouseReport("click")
        try await waitFor { await transport.sent == ["click"] }
        XCTAssertNil(model.error)
    }

    private func beginVoice(_ recognizer: VolcanoRecognizer,
                            send: @escaping @Sendable (Data, Bool) async throws -> Void) async -> VoiceInput {
        let input = VoiceInput()
        input.use(ControlledVolcano(recognizer, send: send), engine: .volcano,
                  plan: HotwordPlan(preferences: .init(), context: .init()), fallback: false)
        await input.waitForStartup()
        recognizer.accept(.init(text: "partial", settled: "", isFinal: false))
        return input
    }

    func testTimedOutDrainNeverSubmitsAndOnlyCountsAcknowledgedPackets() async throws {
        var usage = 0.0
        let packets = Mutex(0)
        let recognizer = VolcanoRecognizer(key: "", preferences: .init(), finishTimeout: .milliseconds(100)) { usage += $0 }
        let input = await beginVoice(recognizer) { _, last in
            XCTAssertFalse(last)
            let count = packets.withLock { $0 += 1; return $0 }
            if count > 1 { try await Task.sleep(for: .seconds(5)) }
        }
        input.take(Array(repeating: 0, count: 6_400), level: 0)
        try await waitFor { packets.withLock { $0 == 2 } }
        let result = await input.releaseResult(as: .send)
        XCTAssertEqual(result?.text, "partial")
        XCTAssertEqual(result?.zone, .edit)
        XCTAssertEqual(recognizer.incompleteReason, "录音未完整上传")
        try await waitFor { usage > 0 }
        XCTAssertEqual(usage, 0.2, accuracy: 0.00001)
    }

    func testFailedPacketFinalSendOrMissingResultOnlyReturnEditableDraft() async throws {
        for failure in ["录音未完整上传", "录音结束包未确认送达", "未收到最终识别结果"] {
            let recognizer = VolcanoRecognizer(key: "", preferences: .init(), finishTimeout: .milliseconds(200)) { _ in }
            let input = await beginVoice(recognizer) { _, last in
                if failure == (last ? "录音结束包未确认送达" : "录音未完整上传") { throw URLError(.networkConnectionLost) }
            }
            input.take(Array(repeating: 0, count: 3_201), level: 0)
            let result = await input.releaseResult(as: .send)
            XCTAssertEqual(result?.text, "partial")
            XCTAssertEqual(result?.zone, .edit)
            XCTAssertEqual(recognizer.incompleteReason, failure)
            XCTAssertTrue(input.lastError?.contains(failure) == true)
        }
    }

    func testFinalResultDuringLastSendRequiresSuccessfulWrite() async throws {
        for shouldFail in [false, true] {
            var usage = 0.0
            let recognizer = VolcanoRecognizer(key: "", preferences: .init()) { usage += $0 }
            let input = await beginVoice(recognizer) { [weak recognizer] _, last in
                guard last else { return }
                await recognizer?.accept(.init(text: "complete", settled: "", isFinal: true))
                if shouldFail { throw URLError(.timedOut) }
            }
            input.take(Array(repeating: 0, count: 4_000), level: 0)
            let result = await input.releaseResult(as: .send)
            XCTAssertEqual(result?.zone, shouldFail ? .edit : .send)
            XCTAssertEqual(result?.text, "complete")
            try await waitFor { usage > 0 }
            XCTAssertEqual(usage, shouldFail ? 0.2 : 0.25, accuracy: 0.00001)
        }
    }
}

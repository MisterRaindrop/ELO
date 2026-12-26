import MoshiCore
import XCTest
import Synchronization
@testable import Moshi

@MainActor final class VoiceInputTests: XCTestCase {
    private let plan = HotwordPlan(preferences: VoicePreferences(), context: VoiceContext())

    func testOneHundredPressesReleaseRecognizerAndReplay() async {
        let input = VoiceInput()
        for index in 0 ..< 100 {
            weak var released: TestSpeechRecognizer?
            do {
                let recognizer = TestSpeechRecognizer()
                released = recognizer
                input.use(recognizer, engine: .volcano, plan: plan, fallback: true, quickSwitch: true)
                await input.waitForStartup()
                input.take([1, 2], level: 1)
                XCTAssertEqual(input.bufferedSampleCount, 2)
                recognizer.onFinish = { XCTAssertEqual(input.bufferedSampleCount, 0) }
                let cancelled = index.isMultiple(of: 2)
                let text = await input.release(as: cancelled ? .cancel : .send)
                XCTAssertEqual(text, cancelled ? nil : "done")
                XCTAssertTrue(recognizer.cancelled)
                XCTAssertNil(recognizer.onFailure)
                XCTAssertNil(recognizer.onText)
                XCTAssertEqual(input.phase, .idle)
                XCTAssertEqual(input.bufferedSampleCount, 0)
            }
            XCTAssertNil(released, "Press \(index) retained its recognizer")
        }
    }

    func testOnlyStartupAudioIsBufferedWithoutFallback() async {
        for engine in [VoiceInput.Engine.apple, .volcano] {
            let input = VoiceInput(), recognizer = TestSpeechRecognizer()
            input.use(recognizer, engine: engine, plan: plan, fallback: false)
            input.take([1, 2], level: 1)
            XCTAssertEqual(input.bufferedSampleCount, 2)
            await input.waitForStartup()
            XCTAssertEqual(input.bufferedSampleCount, 0)
            input.take([3], level: 1)
            XCTAssertEqual(input.bufferedSampleCount, 0)
            XCTAssertEqual(recognizer.samples, [1, 2, 3])
            recognizer.onFailure?(VoiceFailure.unavailable)
            XCTAssertTrue(recognizer.cancelled)
            XCTAssertEqual(input.phase, .idle)
            XCTAssertNotNil(input.lastError)
        }
    }

    func testAutomaticHandoffReplaysOnceAndIgnoresStaleCallbacks() async {
        let offline = TestSpeechRecognizer(), online = TestSpeechRecognizer()
        let input = VoiceInput { offline }
        input.use(online, engine: .volcano, plan: plan, fallback: true)
        input.take([1], level: 1)
        await input.waitForStartup()
        input.take([2], level: 1)
        let lateText = online.onText, lateFailure = online.onFailure
        online.onFailure?(VoiceFailure.unavailable)
        XCTAssertTrue(online.cancelled)
        XCTAssertNil(online.onText)
        XCTAssertNil(online.onFailure)
        input.take([3], level: 1)
        await input.waitForStartup()
        XCTAssertEqual(input.engine, .apple)
        XCTAssertEqual(input.bufferedSampleCount, 0)
        input.take([4], level: 1)
        XCTAssertEqual(offline.samples, [1, 2, 3, 4])
        offline.onText?(.init(text: "current", settled: "", isFinal: false))
        lateText?(.init(text: "stale", settled: "", isFinal: false))
        lateFailure?(VoiceFailure.unavailable)
        XCTAssertEqual(input.text, "current")
        XCTAssertEqual(input.phase, .listening)
        await input.release(as: .cancel)
        XCTAssertTrue(offline.cancelled)
    }

    func testReplayLimitDoesNotCutOffLiveRecognitionOrSendPartialFallback() async {
        let online = TestSpeechRecognizer()
        let input = VoiceInput { XCTFail("Cannot replay an incomplete press"); return nil }
        input.use(online, engine: .volcano, plan: plan, fallback: true)
        await input.waitForStartup()
        input.take(Array(repeating: 1, count: VoiceInput.replaySampleLimit), level: 1)
        XCTAssertEqual(input.bufferedSampleCount, 160_000)
        input.take([2], level: 1)
        input.take([3], level: 1)
        XCTAssertEqual(input.bufferedSampleCount, 0)
        XCTAssertEqual(online.samples.count, 160_002)
        online.onFailure?(VoiceFailure.unavailable)
        XCTAssertTrue(online.cancelled)
        XCTAssertEqual(input.phase, .idle)
        XCTAssertNotNil(input.lastError)
        let result = await input.release(as: .send)
        XCTAssertNil(result)
    }

    func testStartupFailureOverflowAndEarlyReleaseAllDropPCM() async {
        let input = VoiceInput(), failed = TestSpeechRecognizer()
        failed.failStart = true
        input.use(failed, engine: .apple, plan: plan, fallback: false)
        input.take([1], level: 1)
        await input.waitForStartup()
        XCTAssertEqual(input.phase, .idle)
        XCTAssertEqual(input.bufferedSampleCount, 0)
        XCTAssertTrue(failed.cancelled)

        let slow = TestSpeechRecognizer()
        input.use(slow, engine: .apple, plan: plan, fallback: false)
        input.take(Array(repeating: 0, count: VoiceInput.replaySampleLimit + 1), level: 0)
        XCTAssertEqual(input.phase, .idle)
        XCTAssertEqual(input.bufferedSampleCount, 0)
        XCTAssertTrue(slow.cancelled)

        let short = TestSpeechRecognizer()
        input.use(short, engine: .apple, plan: plan, fallback: false)
        input.take([1, 2], level: 1)
        let result = await input.release(as: .send)
        XCTAssertEqual(result, "done")
        XCTAssertEqual(short.samples, [1, 2])
        XCTAssertEqual(input.bufferedSampleCount, 0)
    }
}

@MainActor private final class TestSpeechRecognizer: SpeechRecognizing {
    var onText: ((VolcanoFrame.Response) -> Void)?
    var onFailure: ((Error) -> Void)?
    var onFinish: (() -> Void)?
    var heardBack = false
    var cancelled = false
    var failStart = false
    private final class Recording: Sendable { let samples = Mutex<[Float]>([]) }
    private let recording = Recording()
    var samples: [Float] { recording.samples.withLock { $0 } }
    var audioSink: VoiceSampleSink {
        { [recording] samples in
            recording.samples.withLock { $0 += samples }
            return true
        }
    }
    func start(plan: HotwordPlan) async throws {
        if failStart { throw VoiceFailure.unavailable }
    }
    func finish() async -> String { onFinish?(); return " done " }
    func cancel() { cancelled = true }
}

extension VoiceInputTests {
    func testPCMClipsAndPreservesRemainderAcrossBuffers() {
        var packets = VoicePCMPackets()
        XCTAssertTrue(packets.append([2, -2, 0.5, -0.5]).isEmpty)
        let output = packets.append(Array(repeating: 0, count: 3_196) + [1])
        XCTAssertEqual(output.count, 1)
        XCTAssertEqual(output.first?.count, 6_400)
        XCTAssertEqual(output.first?.prefix(8), Data([255, 127, 1, 128, 255, 63, 1, 192]))
        XCTAssertEqual(packets.finish(), Data([255, 127]))
        XCTAssertEqual(packets.sentBytes, 6_402)
        XCTAssertTrue(packets.finish().isEmpty)
    }

    func testAudioSinkDrainsInOrderOnBackgroundWorker() async {
        let recording = Mutex<[Float]>([])
        let writer = VoiceSampleWriter { samples in
            XCTAssertFalse(Thread.isMainThread)
            recording.withLock { $0 += samples }
        }
        let feed = VoiceSampleBuffer()
        feed.push([1], level: 0.1)
        XCTAssertTrue(feed.activate(writer.enqueue, keepReplay: true))
        feed.push([2, 3], level: 0.7)
        feed.push([4], level: 1)
        XCTAssertEqual(feed.takeLevel(), 1)
        XCTAssertNil(feed.takeLevel())
        feed.close()
        await writer.drain()
        XCTAssertEqual(recording.withLock { $0 }, [1, 2, 3, 4])
        XCTAssertFalse(writer.enqueue([5]))
        XCTAssertFalse(feed.push([6], level: 0))
        XCTAssertEqual(feed.count, 0)
    }

    func testSaturatedAudioSinkFailsClosed() async {
        let gate = AsyncStream<Void>.makeStream()
        let writer = VoiceSampleWriter(capacity: 1) { _ in
            for await _ in gate.stream { break }
        }
        let feed = VoiceSampleBuffer()
        XCTAssertTrue(feed.activate(writer.enqueue, keepReplay: false))
        for _ in 0..<8 { feed.push([1], level: 0) }
        XCTAssertTrue(feed.failed)
        XCTAssertFalse(feed.push([2], level: 1))
        gate.continuation.finish()
        await writer.drain()
    }
}

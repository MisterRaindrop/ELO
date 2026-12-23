import XCTest
@testable import Moshi

final class ContinuousVoiceStateTests: XCTestCase {
    func testChangedPartialsResetDeadlineAndDuplicatesLeaveItInPlace() {
        var turn = ContinuousVoiceTurnAccumulator(silenceTimeoutSeconds: 2)
        turn.updatePartial("查", at: 0)
        XCTAssertEqual(turn.silenceCountdownProgress(at: 1), 0.5)

        turn.updatePartial("查看日志", at: 1)
        XCTAssertEqual(turn.transcript, "查看日志")
        XCTAssertEqual(turn.silenceCountdownProgress(at: 1), 0)

        turn.updatePartial(" 查看日志\n", at: 2)
        XCTAssertEqual(turn.silenceCountdownProgress(at: 2), 0.5)
        XCTAssertNil(turn.commitIfSilent(at: 2.99))
        XCTAssertEqual(turn.commitIfSilent(at: 3), "查看日志")
    }

    func testSilenceCommitsEachUtteranceOnceAndResetsTheBuffer() {
        var turn = ContinuousVoiceTurnAccumulator()
        turn.updatePartial("  first\n", at: 0)
        XCTAssertNil(turn.commitIfSilent(at: 1.59))
        XCTAssertEqual(turn.commitIfSilent(at: 1.6), "first")
        XCTAssertEqual(turn.transcript, "")
        XCTAssertEqual(turn.silenceCountdownProgress(at: 2), 0)
        XCTAssertNil(turn.commitIfSilent(at: 3))

        turn.updatePartial("second", at: 4)
        XCTAssertEqual(turn.commitIfSilent(at: 6), "second")
    }

    func testManualCommitTrimsTextAndResetsTheDeadline() {
        var turn = ContinuousVoiceTurnAccumulator()
        turn.updatePartial("\n  run the tests  \t", at: 0)
        XCTAssertEqual(turn.commitNow(), "run the tests")
        XCTAssertEqual(turn.transcript, "")
        XCTAssertEqual(turn.silenceCountdownProgress(at: 1), 0)
        XCTAssertNil(turn.commitNow())
        XCTAssertNil(turn.commitIfSilent(at: 3))
    }

    func testBlankPartialsNeverProduceAnUtterance() {
        var turn = ContinuousVoiceTurnAccumulator()
        turn.updatePartial("\u{3000}\n\t ", at: 1)
        XCTAssertEqual(turn.transcript, "")
        XCTAssertNil(turn.commitIfSilent(at: 3))
        XCTAssertNil(turn.commitNow())

        turn.updatePartial("discarded", at: 4)
        turn.updatePartial(" ", at: 5)
        XCTAssertEqual(turn.silenceCountdownProgress(at: 7), 0)
        XCTAssertNil(turn.commitIfSilent(at: 7))
    }

    func testPauseFreezesTheDeadlineAndIgnoresLatePartials() {
        var turn = ContinuousVoiceTurnAccumulator(silenceTimeoutSeconds: 2)
        turn.updatePartial("keep this", at: 0)
        turn.pause(at: 1)
        turn.updatePartial("late callback", at: 3)
        XCTAssertEqual(turn.transcript, "keep this")
        XCTAssertEqual(turn.silenceCountdownProgress(at: 10), 0.5)
        XCTAssertNil(turn.commitIfSilent(at: 10))

        turn.resume(at: 10)
        XCTAssertNil(turn.commitIfSilent(at: 10.99))
        XCTAssertEqual(turn.commitIfSilent(at: 11), "keep this")
    }

    func testResumedRecognitionAppendsToThePendingTranscript() {
        var turn = ContinuousVoiceTurnAccumulator(silenceTimeoutSeconds: 2)
        turn.updatePartial("save these", at: 0)
        turn.pause(at: 1)
        turn.resume(at: 10)
        turn.updatePartial("local", at: 10.5)
        turn.updatePartial("local drafts", at: 11)
        XCTAssertEqual(turn.transcript, "save these local drafts")
        XCTAssertNil(turn.commitIfSilent(at: 12.99))
        XCTAssertEqual(turn.commitIfSilent(at: 13), "save these local drafts")
    }

    func testManualCommitWhilePausedLeavesTheCountdownPaused() {
        var turn = ContinuousVoiceTurnAccumulator()
        turn.updatePartial("pending", at: 0)
        turn.pause(at: 1)
        XCTAssertEqual(turn.commitNow(), "pending")
        turn.updatePartial("ignored", at: 2)
        XCTAssertNil(turn.commitNow())

        turn.resume(at: 3)
        turn.updatePartial("new turn", at: 4)
        XCTAssertEqual(turn.commitNow(), "new turn")
    }

    func testRecognitionCanRotateDuringAnUtteranceWithoutCommittingIt() {
        var turn = ContinuousVoiceTurnAccumulator(silenceTimeoutSeconds: 2)
        turn.updatePartial("keep", at: 53)
        turn.beginRecognitionSegment()
        turn.updatePartial("going", at: 55)
        XCTAssertEqual(turn.transcript, "keep going")
        XCTAssertNil(turn.commitIfSilent(at: 56))
        XCTAssertEqual(turn.commitIfSilent(at: 57), "keep going")
    }
}

@MainActor
final class ContinuousVoicePlaybackTests: XCTestCase {
    func testPlaybackPausesCaptureAndResumesExactlyOnce() async {
        var captures = 0
        let controller = ContinuousVoiceController(authorizeCapture: {}, startCapture: { _ in captures += 1 })
        defer { controller.stop() }
        controller.start { _ in XCTFail("Playback should not commit an utterance") }
        await waitForListening(controller)

        postSpeaking(true)
        XCTAssertTrue(controller.isActive)
        XCTAssertEqual(controller.state, .paused)
        XCTAssertTrue(controller.pausedForPlayback)
        XCTAssertEqual(controller.audioLevel, 0)
        XCTAssertEqual(captures, 1)

        postSpeaking(false)
        XCTAssertFalse(controller.pausedForPlayback)
        await waitForListening(controller)
        XCTAssertEqual(captures, 2)
    }

    func testManualPauseTakesOwnershipOfPlaybackPause() async {
        let controller = ContinuousVoiceController(authorizeCapture: {}, startCapture: { _ in })
        defer { controller.stop() }
        controller.start { _ in }
        await waitForListening(controller)

        controller.handlePlaybackSpeakingChanged(true)
        XCTAssertTrue(controller.pausedForPlayback)
        controller.pause()
        XCTAssertFalse(controller.pausedForPlayback)

        await assertPlaybackEndKeepsPaused(controller)

        controller.resume()
        await waitForListening(controller)
    }

    func testResumeKeepsCapturePausedUntilPlaybackEnds() async {
        let controller = ContinuousVoiceController(authorizeCapture: {}, startCapture: { _ in })
        defer { controller.stop() }
        controller.start { _ in }
        await waitForListening(controller)

        controller.handlePlaybackSpeakingChanged(true)
        controller.resume()
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(controller.state, .paused)
        XCTAssertTrue(controller.pausedForPlayback)

        controller.handlePlaybackSpeakingChanged(false)
        await waitForListening(controller)
    }

    func testManualPauseCancelsAQueuedPlaybackResume() async {
        let controller = ContinuousVoiceController(authorizeCapture: {}, startCapture: { _ in })
        defer { controller.stop() }
        controller.start { _ in }
        await waitForListening(controller)

        controller.handlePlaybackSpeakingChanged(true)
        controller.handlePlaybackSpeakingChanged(false)
        controller.pause()

        await assertPlaybackEndKeepsPaused(controller)
    }

    func testPlaybackDoesNotResumeAnExistingManualPause() async {
        let controller = ContinuousVoiceController(authorizeCapture: {}, startCapture: { _ in })
        defer { controller.stop() }
        controller.start { _ in }
        await waitForListening(controller)

        controller.pause()
        postSpeaking(true)
        XCTAssertFalse(controller.pausedForPlayback)
        await assertPlaybackEndKeepsPaused(controller)
    }

    func testStoppingDuringPlaybackClearsThePauseAndRouteState() async {
        let controller = ContinuousVoiceController(authorizeCapture: {}, startCapture: { _ in })
        controller.start { _ in }
        await waitForListening(controller)

        controller.handlePlaybackSpeakingChanged(true)
        XCTAssertTrue(controller.pausedForPlayback)
        controller.stop()
        controller.handlePlaybackSpeakingChanged(false)

        XCTAssertEqual(controller.state, .idle)
        XCTAssertFalse(controller.isActive)
        XCTAssertFalse(controller.pausedForPlayback)
        XCTAssertFalse(controller.isBluetoothRoute)
        XCTAssertEqual(controller.inputRouteLabel, "")
    }

    func testPlaybackDoesNotPauseIdleOrPendingAuthorization() {
        let controller = ContinuousVoiceController(authorizeCapture: {}, startCapture: { _ in })
        defer { controller.stop() }
        controller.handlePlaybackSpeakingChanged(true)
        XCTAssertEqual(controller.state, .idle)
        XCTAssertFalse(controller.isActive)
        XCTAssertFalse(controller.pausedForPlayback)

        controller.start { _ in }
        controller.handlePlaybackSpeakingChanged(true)
        controller.handlePlaybackSpeakingChanged(false)
        XCTAssertTrue(controller.isActive)
        XCTAssertEqual(controller.state, .idle)
        XCTAssertFalse(controller.pausedForPlayback)
    }

    private func postSpeaking(_ speaking: Bool) {
        NotificationCenter.default.post(name: .moshiVoiceSummarySpeakingChanged,
                                        object: VoiceSummarySpeaker.shared, userInfo: ["speaking": speaking])
    }

    private func waitForListening(
        _ controller: ContinuousVoiceController, file: StaticString = #filePath, line: UInt = #line
    ) async {
        let deadline = ContinuousClock.now + .seconds(1)
        while controller.state != .listening, ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(controller.state, .listening, file: file, line: line)
    }

    private func assertPlaybackEndKeepsPaused(
        _ controller: ContinuousVoiceController, file: StaticString = #filePath, line: UInt = #line
    ) async {
        controller.handlePlaybackSpeakingChanged(false)
        // Allow a capture request queued by the notification handler to run.
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(controller.state, .paused, file: file, line: line)
        XCTAssertTrue(controller.isActive, file: file, line: line)
        XCTAssertFalse(controller.pausedForPlayback, file: file, line: line)
    }
}

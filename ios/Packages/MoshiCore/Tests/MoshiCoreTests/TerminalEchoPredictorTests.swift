import Foundation
import Testing
@testable import MoshiCore

struct TerminalEchoPredictorTests {
    @Test func confirmsEchoInOrderAndShowsOnlyPendingText() {
        var predictor = TerminalEchoPredictor()
        let first = predictor.predictInput("hello")
        #expect(first.text == "hello")
        #expect(first.isActive)
        let partial = predictor.observeServerOutput("he")
        #expect(partial.text == "llo")
        #expect(partial.epoch == first.epoch)
        #expect(predictor.predictInput("!").text == "llo!")
        let confirmed = predictor.observeServerOutput("llo!")
        #expect(confirmed.text.isEmpty)
        #expect(!confirmed.isActive)
        #expect(confirmed.epoch == first.epoch)
    }

    @Test func confirmsUnicodeGraphemesSplitAcrossOutput() {
        var predictor = TerminalEchoPredictor()
        let first = predictor.predictInput("e\u{301}👩‍💻")
        #expect(first.text == "e\u{301}👩‍💻")
        #expect(predictor.observeServerOutput("e").text == "\u{301}👩‍💻")
        #expect(predictor.observeServerOutput("\u{301}👩").text == "\u{200d}💻")
        let confirmed = predictor.observeServerOutput("\u{200d}💻")
        #expect(!confirmed.isActive)
        #expect(confirmed.epoch == first.epoch)
    }

    @Test(arguments: ["\u{7f}", "\u{08}"])
    func predictsBackspaceAndConfirmsASplitErase(backspace: String) {
        var predictor = TerminalEchoPredictor()
        let first = predictor.predictInput("ab")
        #expect(predictor.predictInput(backspace).text == "a")
        #expect(predictor.predictInput("c").text == "ac")
        #expect(predictor.observeServerOutput("ab\u{08}").text == "c")
        #expect(predictor.observeServerOutput(" ").text == "c")
        let confirmed = predictor.observeServerOutput("\u{08}c")
        #expect(!confirmed.isActive)
        #expect(confirmed.epoch == first.epoch)
    }

    @Test func rollsBackUnexpectedOutputAndStartsANewEpoch() {
        var predictor = TerminalEchoPredictor()
        let first = predictor.predictInput("git stat")
        let rollback = predictor.observeServerOutput("git branch\r\n$ ")
        #expect(!rollback.isActive)
        #expect(rollback.text.isEmpty)
        #expect(rollback.epoch > first.epoch)
        #expect(predictor.predictInput("ls").text == "ls")
    }

    @Test func stripsSplitCSIAndOSCBeforeConfirmingEcho() {
        var predictor = TerminalEchoPredictor()
        let first = predictor.predictInput("abc")
        #expect(predictor.observeServerOutput("\u{1b}[").text == "abc")
        #expect(predictor.observeServerOutput("32ma\u{1b}]0;Password:").text == "bc")
        #expect(predictor.observeServerOutput("\u{1b}").text == "bc")
        let confirmed = predictor.observeServerOutput("\\b\u{1b}]0;window title\u{7}c\u{1b}[0m")
        #expect(!confirmed.isActive)
        #expect(confirmed.epoch == first.epoch)
        #expect(predictor.predictInput("d").text == "d")
    }

    @Test func alternateScreenClearsTheOverlayAndSuppressesNewInput() {
        var predictor = TerminalEchoPredictor()
        let first = predictor.predictInput("vim")
        predictor.setAlternateScreen(true)
        let suppressed = predictor.predictInput("edit")
        #expect(suppressed.text.isEmpty)
        #expect(!suppressed.isActive)
        #expect(suppressed.epoch > first.epoch)
        #expect(!predictor.observeServerOutput("redrawn screen").isActive)
        predictor.reset()
        #expect(!predictor.predictInput("still in vim").isActive)
        predictor.setAlternateScreen(false)
        #expect(predictor.predictInput("ls").text == "ls")
    }

    @Test(arguments: ["PASSWORD:", "Enter passphrase for key:", "PIN:", "请输入密码："])
    func suppressesInputUntilTheServerLeavesAPasswordPrompt(prompt: String) {
        var predictor = TerminalEchoPredictor()
        let first = predictor.predictInput("ssh host")
        let split = prompt.index(prompt.startIndex, offsetBy: prompt.count / 2)
        _ = predictor.observeServerOutput(String(prompt[..<split]))
        let suppressed = predictor.observeServerOutput("\u{1b}[1m" + prompt[split...] + "\u{1b}[0m ")
        #expect(suppressed.epoch > first.epoch)
        #expect(!predictor.predictInput("secret").isActive)
        #expect(!predictor.predictInput("\r").isActive)
        #expect(!predictor.predictInput("another secret").isActive)
        _ = predictor.observeServerOutput("\r\nuser@host:~$ ")
        #expect(predictor.predictInput("pwd").text == "pwd")
    }

    @Test func resumesAfterTheShellRedrawsItsPrompt() {
        var predictor = TerminalEchoPredictor()
        _ = predictor.observeServerOutput("Password: ")
        _ = predictor.observeServerOutput("\r")
        #expect(!predictor.predictInput("secret").isActive)
        _ = predictor.observeServerOutput("\u{1b}[2Kuser@host:~$ ")
        #expect(predictor.predictInput("pwd").text == "pwd")
    }

    @Test func expiresUnconfirmedPredictions() {
        var predictor = TerminalEchoPredictor()
        let before = Date.now
        let first = predictor.predictInput("hidden input")
        #expect(predictor.expireStale(now: before.addingTimeInterval(0.5)) == first)
        let expired = predictor.expireStale(now: Date.now.addingTimeInterval(3))
        #expect(expired.text.isEmpty)
        #expect(!expired.isActive)
        #expect(expired.epoch > first.epoch)
        #expect(predictor.expireStale(now: Date.now.addingTimeInterval(4)) == expired)
    }

    @Test(arguments: ["\r", "\n", "\t", "\u{1b}[A", "\u{03}", "\u{04}", "\u{1a}", "mixed\ninput"])
    func controlInputImmediatelyResetsThePrediction(control: String) {
        var predictor = TerminalEchoPredictor()
        let first = predictor.predictInput("hello")
        let cleared = predictor.predictInput(control)
        #expect(cleared.text.isEmpty)
        #expect(!cleared.isActive)
        #expect(cleared.epoch > first.epoch)
    }

    @Test func boundsShortPastesAndPendingInput() {
        var predictor = TerminalEchoPredictor()
        let shortPaste = String(repeating: "x", count: 64)
        #expect(predictor.predictInput(shortPaste).text.count == 64)
        #expect(predictor.predictInput(shortPaste).text.count == 128)
        #expect(predictor.predictInput("\u{7f}").text.count == 127)
        #expect(!predictor.predictInput("overflow").isActive)
        #expect(!predictor.predictInput(shortPaste + "y").isActive)
        #expect(!predictor.predictInput("\u{7f}").isActive)
    }

    @Test func predictiveEchoDefaultsOffAndPersistsAnExplicitOptIn() throws {
        let legacy = try JSONEncoder().encode(Preferences())
        var decoded = try JSONDecoder().decode(Preferences.self, from: legacy)
        #expect(decoded.terminalPredictiveEcho == nil)
        #expect(!decoded.resolvedTerminalPredictiveEcho)
        decoded.terminalPredictiveEcho = true
        let stored = try JSONEncoder().encode(decoded)
        #expect(try JSONDecoder().decode(Preferences.self, from: stored).resolvedTerminalPredictiveEcho)
    }
}

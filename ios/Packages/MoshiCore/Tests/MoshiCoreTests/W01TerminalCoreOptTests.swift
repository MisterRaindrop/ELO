import Foundation
import Testing
@testable import MoshiCore

struct W01TerminalCoreOptTests {
    @Test func slicedStreamMatchesAtEveryTransportBoundary() throws {
        let snapshot = Data("你好🙂\u{1b}[?2004h".utf8)
        let wire = terminalStreamFrame(2, flags: 1, cursor: 8, payload: snapshot)
            + terminalStreamFrame(1, cursor: 9, payload: Data("tail".utf8))
            + terminalStreamFrame(4, cursor: 9)
            + terminalStreamFrame(3, cursor: 10, payload: Data([0, 0, 0, 7]))
        let expected: [TerminalStreamEvent] = [
            .reset(cursor: 8, text: "你好🙂\u{1b}[?2004h", truncated: true),
            .data(cursor: 9, text: "tail", truncated: false), .heartbeat(cursor: 9), .exit(cursor: 10, exitCode: 7),
        ]
        let slice = (Data(repeating: 0xab, count: 37) + wire).dropFirst(37)
        for split in 0...slice.count {
            var decoder = TerminalStreamDecoder()
            let first = try decoder.append(slice.prefix(split))
            let second = try decoder.append(slice.dropFirst(split))
            #expect(first + second == expected)
            #expect(!decoder.hasIncompleteFrame)
        }
    }

    @Test func fragmentedLargePayloadAndFollowingHeaderUseSeparateStorage() throws {
        let text = String(repeating: "中文💡", count: 18_000)
        let frame = terminalStreamFrame(1, cursor: 42, payload: Data(text.utf8))
        var decoder = TerminalStreamDecoder()
        #expect(try decoder.append(frame.prefix(14)).isEmpty)
        #expect(decoder.hasIncompleteFrame)
        #expect(try decoder.append(frame.dropFirst(14).dropLast(3)).isEmpty)
        let last = frame.suffix(3) + terminalStreamFrame(4, cursor: 42)
        #expect(try decoder.append(last) == [.data(cursor: 42, text: text, truncated: false), .heartbeat(cursor: 42)])
        #expect(!decoder.hasIncompleteFrame)
    }

    @Test func validatesPartialUTF8AndClearsCarryWhenTruncated() throws {
        for bad in [[0xe0, 0x80], [0xed, 0xa0], [0xf0, 0x80], [0xf4, 0x90], [0xbf]] as [[UInt8]] {
            var decoder = TerminalStreamDecoder()
            let bytes = terminalStreamFrame(1, cursor: 1, payload: Data(bad))
            #expect(try decoder.append(bytes) == [.data(cursor: 1, text: String(decoding: bad, as: UTF8.self), truncated: false)])
        }
        var decoder = TerminalStreamDecoder()
        let bytes = terminalStreamFrame(1, cursor: 1, payload: Data([0xf0, 0x9f, 0x92]))
            + terminalStreamFrame(1, flags: 1, cursor: 2, payload: Data("new".utf8))
        #expect(try decoder.append(bytes) == [
            .data(cursor: 1, text: "", truncated: false), .data(cursor: 2, text: "new", truncated: true),
        ])
        #expect(throws: MacError.invalidResponse) { try decoder.append(terminalStreamFrame(2, flags: 2, cursor: 3)) }
    }

    @Test func streamFallbackAndRetryReceiptsDistinguishTransportAndServerErrors() {
        let missing = MacError.http(statusCode: 404, code: "terminal_session_missing", message: "")
        let wrapped = MacTransportError(requestId: "stream", route: .direct, phase: .response, underlying: missing)
        #expect(TerminalReconnectPolicy.canFallBackToPolling(after: wrapped))
        #expect(TerminalReconnectPolicy.classify(wrapped, attempt: 4) == .waitForSnapshot)
        #expect(TerminalReconnectPolicy.canFallBackToPolling(after: URLError(.networkConnectionLost)))
        let hardErrors: [any Error] = [MacError.disconnected, MacError.protocolMismatch, CancellationError(),
                                       RelaySessionError.revoked, MacError.http(statusCode: 403, code: nil, message: "")]
        for error in hardErrors {
            #expect(!TerminalReconnectPolicy.canFallBackToPolling(after: error))
            #expect(!TerminalReconnectPolicy.shouldReplaceOpenRequestID(after: error))
        }
        let busy = MacError.http(statusCode: 429, code: nil, message: "busy")
        #expect(TerminalReconnectPolicy.shouldReplaceOpenRequestID(after: busy))
        #expect(TerminalReconnectPolicy.classify(busy, attempt: .max) == .waitForSlot(delaySeconds: 16))
        #expect(TerminalReconnectPolicy.jitteredDelay(baseSeconds: -1, seed: .nan) == 0)
        let diagnostic = TerminalReconnectPolicy.diagnosticSummary(phase: "open", error: URLError(.timedOut))
        #expect(diagnostic.contains("errorCode=-1001"))
    }

    @Test func detectsWrappedRelativePathsWithoutLosingLeadingDots() {
        let text = "old.md Edit(../src/main.swift:42:8)\n\t[./文档/指南.MDX]. .hidden.md .md ./a/.md " +
            "mailto:name.md a@b.md https://example.com/a.md ./文档/指南.MDX"
        #expect(TerminalFilePathDetector.extractPaths(from: text) == ["./文档/指南.MDX", "../src/main.swift", "old.md"])
        #expect(TerminalFilePathDetector.extractPaths(from: text, limit: 1) == ["./文档/指南.MDX"])
        #expect(TerminalFilePathDetector.extractPaths(from: text, limit: 0).isEmpty)
        #expect(TerminalFilePathDetector.extractPaths(from: "").isEmpty)
        #expect(TerminalFilePathDetector.extractPaths(from: "key=(a.py,b.swift),c.js") == ["a.py", "b.swift", "c.js"])
        #expect(!TerminalFilePathDetector.isSupportedFile(String(repeating: "a", count: 261) + ".md"))
        #expect(!TerminalFilePathDetector.isSupportedFile("  "))
        #expect(!TerminalFilePathDetector.isMarkdown("README"))
        #expect(TerminalFilePathDetector.isSupportedFile(" source.mm:11:9 "))
    }

    @Test func normalizesParentsWithoutCrossingRemoteRootOrHome() {
        for (path, base, expected) in [(" ", "/repo", "/repo"), ("~/../../", "/tmp", "~"),
                                       ("/../../../a.ts", "/tmp", "/a.ts"), ("../a.md:3", " ", "../a.md"),
                                       ("../..", "dir", ".."), ("a/../", "", "."), ("./a.md", "/repo/", "/repo/a.md")] {
            #expect(TerminalFilePathDetector.resolvePath(path, workingDirectory: base) == expected)
        }
    }

    @Test(arguments: ["PaSsWoRd:", "pAsSpHrAsE", "PiN:", "密码"])
    func promptSuppressionSurvivesRingWrapAndANSI(prompt: String) {
        var predictor = TerminalEchoPredictor()
        _ = predictor.observeServerOutput("prefix" + String(repeating: "z", count: 73))
        for scalar in prompt.unicodeScalars {
            _ = predictor.observeServerOutput("\u{1b}[0m" + String(scalar))
        }
        #expect(!predictor.predictInput("secret").isActive)
        predictor.reset()
        #expect(!predictor.predictInput("still secret").isActive)
        _ = predictor.observeServerOutput("\ruser@host# ")
        #expect(predictor.predictInput("safe").text == "safe")
    }

    @Test func confirmsEchoAfterC1ControlsAndSplitErase() {
        var predictor = TerminalEchoPredictor()
        let first = predictor.predictInput("ab")
        _ = predictor.predictInput("\u{7f}")
        _ = predictor.predictInput(" c")
        _ = predictor.observeServerOutput("\u{9d}Password:\u{9c}\u{9b}32m\u{1b}(B\u{1b}\u{1b}[mab\u{8} ")
        let final = predictor.observeServerOutput("c")
        #expect(!final.isActive)
        #expect(final.epoch == first.epoch)
        _ = predictor.predictInput("z")
        _ = predictor.predictInput("\u{08}")
        #expect(predictor.observeServerOutput("z!").epoch > final.epoch)
        #expect(!predictor.predictInput("x\u{202e}").isActive)
        #expect(predictor.predictInput("👩‍💻").isActive)
    }

    @Test func indexedToolbarKeepsBuiltinPriorityAndValidatesChords() throws {
        let collision = TerminalShortcut(id: "tab", title: "custom", sequence: "alt+t")
        let builtin = try #require(TerminalToolbarKey.key("tab"))
        #expect(TerminalToolbarItem.row(ids: ["tab", "missing", "tab"], shortcuts: [collision]) == [.builtin(builtin)])
        #expect(try TerminalShortcut(title: "组合", sequence: "cmd+shift+f12,ctrl+[,0").chords().map(\.key) == ["f12", "[", "0"])
        #expect(throws: MacError.self) { try TerminalShortcut(title: "bad", sequence: "ctrl+ctrl+c").chords() }
        #expect(throws: MacError.self) { try TerminalShortcut(title: "", sequence: "tab").chords() }
        #expect(throws: MacError.self) { try TerminalShortcut.quotedPath("/tmp/\u{85}") }
        #expect(TerminalLineSplitter.extractCopyableLines(from: "line", maxLines: 0).isEmpty)
    }
}

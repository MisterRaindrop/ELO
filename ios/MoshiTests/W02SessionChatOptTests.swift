@testable import MoshiCore
import Synchronization
import SwiftUI
import XCTest
@testable import Moshi

@MainActor final class W02SessionChatOptTests: XCTestCase {
    private func page(_ ids: [String], mode: String = "tail", before: Int = 40,
                      identity: String = "log", cursor: String = "live") -> JSONValue {
        ["available": true, "identity": .string(identity), "cursor": .string(cursor),
         "mode": .string(mode), "beforeOffset": .number(Double(before)), "state": "idle",
         "events": .array(ids.map { ["id": .string($0), "text": .string($0), "kind": "user"] })]
    }

    func testContextCardAndSlashCommandsFollowMetadataOnlyPolls() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "a", "mode": "tail", "state": "idle",
            "agent": "antigravity", "model": "claude-opus-5-5",
            "availableCommands": [["name": "kb-tool"]], "contextUsage": ["usedTokens": 130000]
        ])
        func config() -> MinimalComposerContextConfig {
            MinimalComposerContextConfig(agent: model.transcriptAgent, usage: model.contextUsage,
                inferredMaxTokens: inferModelContextWindow(agent: model.transcriptAgent, model: model.transcriptModel),
                isCompacting: model.isCompacting, canCompact: model.canCompact, onCompact: {})
        }
        XCTAssertEqual(config().agent, "antigravity")
        XCTAssertEqual(config().percentLabel, "65%")
        XCTAssertTrue(config().canCompact)
        XCTAssertEqual(config().tint(dark: true), Color(hex: 0xff9f0a))
        let revision = model.transcriptEntriesRevision
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "b", "state": "working", "agent": "antigravity",
            "contextUsage": ["usedTokens": 170000, "maxTokens": 200000]
        ])
        XCTAssertEqual(model.transcriptEntriesRevision, revision)
        XCTAssertEqual(model.availableCommands.map(\.name), ["kb-tool"])
        XCTAssertEqual(config().percentLabel, "85%")
        XCTAssertEqual(config().tint(dark: false), Color(hex: 0xd23a30))
        XCTAssertFalse(config().canCompact)
        try await model.applyTranscriptPage(page([], identity: "other"))
        XCTAssertNil(model.contextUsage)
        XCTAssertTrue(model.availableCommands.isEmpty)
        for name in ["antigravity", "gemini", "claude", "codex", "opencode", "deepseek"] {
            XCTAssertNotNil(UIImage(named: "micro-" + name))
        }
    }

    func testCompactUsesTheCheckedSendRouteAndWaitsForUsageThenRecoversFromFailure() async throws {
        let store = WorkspaceStore()
        let workspace = PreviewData.workspace()
        let sessionID = try XCTUnwrap(workspace.sessions.first?.id)
        let requests = Mutex<[JSONValue]>([])
        let credentials = PairedMac(baseURL: try XCTUnwrap(URL(string: "https://127.0.0.1:1")),
                                    fingerprint: String(repeating: "a", count: 64), token: "fixture", name: "Mac", deviceID: "test")
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let json = String(decoding: try encoder.encode(workspace), as: UTF8.self)
        let transport = PinnedHTTPTransport(origin: credentials.baseURL, fingerprint: credentials.fingerprint,
                                            pool: PinnedConnectionPool(), makeConnection: { _, _, _ in
            FixtureConnection { request in
                guard let split = request.range(of: Data("\r\n\r\n".utf8)),
                      let command = try? JSONDecoder().decode(JSONValue.self, from: request[split.upperBound...]),
                      command["command"].string == "mobile:session-chat-send" else { return Data() }
                let sent = requests.withLock { values in
                    values.append(command["input"])
                    return values.count == 1
                }
                let body = Data(#"{"result":{"sent":\#(sent)},"workspace":\#(json)}"#.utf8)
                return Data("HTTP/1.1 200 OK\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8) + body
            }
        })
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        try await store.connect(to: MacClient(credentials: credentials, requestTimeout: 1, transport: transport),
                                persistence: FileWorkspacePersistence(url: directory.appending(path: "workspace.json")))
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: workspace, name: "Mac", version: "test", protocol: 1, capabilities: ["mobile:session-chat-send"])
        })
        let model = AgentSessionModel()
        try await model.applyTranscriptPage(["available": true, "identity": "live", "cursor": "a", "state": "idle",
                                             "sequence": 3, "contextUsage": ["usedTokens": 50000]])
        let sent = await model.compact(focus: "  保留接口 ", store: store, sessionID: sessionID, transcriptIdentity: "live")
        XCTAssertTrue(sent)
        XCTAssertTrue(model.isCompacting)
        XCTAssertFalse(model.canCompact)
        let input = try XCTUnwrap(requests.withLock { $0.first })
        XCTAssertEqual(input["text"].string, "/compact 保留接口")
        XCTAssertEqual(input["identity"].string, "live")
        XCTAssertEqual(input["sequence"].number, 3)
        try await model.applyTranscriptPage(["available": true, "identity": "live", "cursor": "b", "state": "idle",
                                             "sequence": 3, "contextUsage": ["usedTokens": 3200]])
        XCTAssertFalse(model.isCompacting)
        let failed = await model.compact(store: store, sessionID: sessionID, transcriptIdentity: "live")
        XCTAssertFalse(failed)
        XCTAssertFalse(model.isCompacting)
        XCTAssertEqual(requests.withLock { $0.last?["text"].string }, "/compact")
    }

    func testColdRequestHistoryAndIncrementalCursorAreIndependent() async throws {
        let model = AgentSessionModel()
        func request() -> JSONValue { model.transcriptRequest(hostID: "mac", sessionID: "s") }
        XCTAssertEqual(request(), ["hostId": "mac", "sessionId": "s", "cursor": "", "tail": true])
        try await model.applyTranscriptPage(page(["new"]))
        XCTAssertTrue(model.hasOlder)
        XCTAssertEqual(request(), ["hostId": "mac", "sessionId": "s", "cursor": "live"])
        model.requestOlder()
        model.requestOlder()
        XCTAssertEqual(request(), ["hostId": "mac", "sessionId": "s", "identity": "log",
                                   "beforeOffset": 40, "cursor": "live"])
        try await model.applyTranscriptPage(page(["old"], mode: "older", before: 0, cursor: "older"))
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["old", "new"])
        XCTAssertEqual(model.cachedAnchorIndexByID["new"], 1)
        XCTAssertEqual(request()["cursor"].string, "live")
        XCTAssertFalse(model.hasOlder)
        try await model.applyTranscriptPage(page(["after"], mode: "forward", cursor: "next"))
        XCTAssertEqual(model.cachedJumpAnchors.map(\.index), [0, 1, 2])
        XCTAssertEqual(model.cachedBlockSignatures.count, 3)
        XCTAssertEqual(model.cachedBlockIndexByID["after"], 2)
        XCTAssertEqual(request()["cursor"].string, "next")
    }

    func testForwardPagesEditOnlyTheAffectedRunAndExtendTheTail() async throws {
        let model = AgentSessionModel()
        func apply(_ events: [JSONValue]) async throws {
            try await model.applyTranscriptPage(["available": true, "identity": "log", "cursor": "live",
                                                 "events": .array(events)])
        }
        try await apply([["id": "q", "kind": "user", "text": "q"], ["id": "t", "kind": "tool", "callID": "a"],
                         ["id": "reply", "kind": "assistant", "text": "reply"], ["id": "last", "kind": "tool", "callID": "b"]])
        try await apply([["id": "result", "kind": "result", "callID": "a", "text": "first"],
                         ["id": "more", "kind": "tool", "callID": "c"], ["id": "next", "kind": "user", "text": "next"]])
        XCTAssertEqual(model.appendedBlockStart, 4)
        XCTAssertEqual(model.changedBlockIndices, [1, 3])
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["q", "process:q", "reply", "process:reply", "next"])
        XCTAssertEqual(model.cachedJumpAnchors.map(\.index), [0, 5])
        XCTAssertEqual(model.cachedAnchorInsertionIndexByBlockID["next"], 1)
        XCTAssertEqual(model.chatTurns.map(\.anchorRowKey), ["q", "next"])
        XCTAssertEqual(model.chatTurns.map(\.ordinal), [1, 2])
        XCTAssertEqual(model.chatTurns.first?.assistantSummary, "reply")
        XCTAssertEqual(model.cachedBlockIndexByID["more"], 3)
        guard case .process(let first) = model.cachedBlocks[1], case .tool(let tool)? = first.items.first else {
            return XCTFail("missing process")
        }
        XCTAssertEqual(tool.result?.text, "first")
        XCTAssertEqual(model.cachedBlockIndexByID["result"], 1)
        // A result after the next user turn must remain an orphan.
        try await apply([["id": "r", "kind": "result", "callID": "c", "text": "complete"]])
        XCTAssertEqual(model.changedBlockIndices, [])
        XCTAssertEqual(model.cachedBlocks.last?.id, "r")
        XCTAssertEqual(model.appendedBlockStart, 5)
        let revision = model.transcriptEntriesRevision
        try await apply([["id": "r", "kind": "result", "callID": "c", "text": "complete"]])
        XCTAssertEqual(model.transcriptEntriesRevision, revision)
        try await apply([["id": "p", "kind": "tool", "name": "TodoWrite",
                          "text": #"{"todos":[{"content":"Inspect","status":"in_progress"}]}"#]])
        XCTAssertEqual(model.appendedBlockStart, 6)
        XCTAssertEqual(model.cachedBlocks.last?.id, "process:p")
        XCTAssertEqual(model.chatTurns.map(\.key), ["q", "next"])
        XCTAssertEqual(model.cachedBlocks.map(\.id), ChatBlock.group(model.transcript.entries).map(\.id))
        XCTAssertEqual(model.planSteps, [.init(title: "Inspect", status: "in_progress")])
    }

    func testLegacyCatchupPublishesOnlyTheLastPageAndWarmTailSupersedesPreview() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage(["available": true, "identity": "log", "cursor": "one", "hasMore": true,
                                             "events": [["id": "old", "kind": "user", "text": "old"]]])
        XCTAssertTrue(model.cachedBlocks.isEmpty)
        XCTAssertEqual(model.transcriptRequest(hostID: "mac", sessionID: "s")["cursor"].string, "one")
        try await model.applyTranscriptPage(["available": true, "identity": "log", "cursor": "two",
                                             "events": [["id": "last", "kind": "assistant", "text": "last"]]])
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["old", "last"])
        XCTAssertEqual(model.transcriptEntriesRevision, 1)
        let warm = AgentSessionModel()
        warm.hydratePreview(.init(identity: "log", entries: model.transcript.entries))
        XCTAssertTrue(warm.transcriptRequest(hostID: "mac", sessionID: "s")["tail"].bool)
        try await warm.applyTranscriptPage(page(["fresh"]))
        XCTAssertEqual(warm.cachedBlocks.map(\.id), ["fresh"])
        XCTAssertFalse(warm.showingCachedPreview)
    }

    func testSwitchABARejectsFirstAAndRotationDiscardsHistory() async throws {
        let model = AgentSessionModel()
        let first = model.beginPolling(pairingKey: "mac", sessionID: "a")
        try await model.applyTranscriptPage(page(["old"]))
        model.requestOlder()
        model.beginPolling(pairingKey: "mac", sessionID: "b")
        XCTAssertTrue(model.cachedBlocks.isEmpty)
        XCTAssertFalse(model.loadingOlder)
        let current = model.beginPolling(pairingKey: "mac", sessionID: "a")
        try await model.applyTranscriptPage(page(["latest"])) { model.isPolling(current) }
        do {
            try await model.applyTranscriptPage(page(["late"])) { model.isPolling(first) }
            XCTFail("accepted the stale A")
        } catch is CancellationError {}
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["latest"])
        model.requestOlder()
        try await model.applyTranscriptPage(page(["new-session"], identity: "rotated"))
        try await model.applyTranscriptPage(page(["stale"], mode: "older", before: 0))
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["new-session"])
        XCTAssertFalse(model.loadingOlder)
    }

    func testTurnClockPlaceholderAndPairedToolSurviveIncrementalUpdates() async throws {
        let model = AgentSessionModel()
        func apply(_ state: String, _ events: [JSONValue] = []) async throws {
            try await model.applyTranscriptPage([
                "available": true, "identity": "log", "cursor": "live", "state": .string(state), "events": .array(events)
            ])
        }
        try await apply("working", [["id": "u", "text": "Inspect", "kind": "user", "at": "2026-01-01T00:00:00Z"]])
        let placeholder = try XCTUnwrap(model.tailProcess(cwd: "/repo"))
        XCTAssertTrue(placeholder.placeholder)
        XCTAssertEqual(placeholder.id, "process:u")
        XCTAssertEqual(model.activeTurnStartedAt, 1_767_225_600_000)
        XCTAssertEqual(placeholder.startedAt, model.activeTurnStartedAt)

        try await apply("working", [
            ["id": "think", "kind": "thinking", "text": "Check paths"],
            ["id": "read", "kind": "tool", "callID": "c", "name": "Read", "text": #"{"file_path":"/repo/a.swift"}"#]
        ])
        let process = try XCTUnwrap(model.tailProcess(cwd: "/repo"))
        XCTAssertEqual(process.id, placeholder.id)
        XCTAssertFalse(process.placeholder)
        XCTAssertTrue(process.running)
        XCTAssertEqual(process.thinkingCount, 1)
        XCTAssertEqual(process.toolCount, 1)
        XCTAssertEqual(ChatProcessRowView.collapsedDetail(process, zh: false, cwd: "/repo"), "a.swift")
        try await apply("waiting_permission")
        let waiting = try XCTUnwrap(model.tailProcess(cwd: nil))
        XCTAssertTrue(waiting.waiting)
        XCTAssertNotNil(waiting.waitingSince)
        try await apply("waiting_permission")
        XCTAssertEqual(model.activeTurn?.waitingSince, waiting.waitingSince)
        try await apply("working", [
            ["id": "approved", "kind": "notice", "approvalReceipt": ["toolCallId": "c", "answer": "Allow", "title": "Read"]],
            ["id": "result", "kind": "result", "callID": "c", "text": "ok"]
        ])
        XCTAssertNil(model.activeTurn?.waitingSince)
        XCTAssertEqual(model.activeTurnStartedAt, placeholder.startedAt)
        XCTAssertEqual(model.cachedBlockIndexByID["think"], 1)
        XCTAssertEqual(model.cachedBlockIndexByID["approved"], 1)
        XCTAssertEqual(model.cachedBlockIndexByID["result"], 1)
        guard case .tool(let tool)? = model.tailProcess(cwd: nil)?.items.last else {
            return XCTFail("expected paired read")
        }
        XCTAssertFalse(tool.running)
        XCTAssertEqual(tool.approvalReceipt?.answer, "Allow")
        XCTAssertEqual(tool.result?.text, "ok")
        model.didRequestInterrupt()
        try await apply("idle")
        XCTAssertNil(model.activeTurnStartedAt)
        XCTAssertEqual(model.lastTurn?.status, "interrupted")
        XCTAssertEqual(model.tailProcess(cwd: nil)?.interrupted, true)
        try await apply("working", [["id": "next", "kind": "user", "text": "Continue", "startedAt": 42000]])
        XCTAssertEqual(model.activeTurnStartedAt, 42_000)
        XCTAssertNil(model.lastTurn)
        XCTAssertEqual(model.tailProcess(cwd: nil)?.id, "process:next")
    }

    func testPrependingUserReanchorsAnExpandedPartialProcess() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "tail", "beforeOffset": 40, "state": "working",
            "events": [["kind": "thinking", "id": "think", "text": "Review"]]
        ])
        let old = try XCTUnwrap(model.cachedBlocks.first?.id)
        let store = model.disclosures
        for key in [old, old + ":earlier", old + ":gap:think", "think"] { store.set(key, open: true) }
        try await model.applyTranscriptPage(page(["u"], mode: "older", before: 0))
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["u", "process:u"])
        XCTAssertTrue(store["process:u"])
        XCTAssertTrue(store["process:u:earlier"])
        XCTAssertTrue(store["process:u:gap:think"])
        XCTAssertTrue(store["think"])
        XCTAssertNil(store.entries[old])
    }

    func testDisclosureStoreBoundedByWritesAndScopedToTranscript() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage(page(["q"]))
        let store = model.disclosures
        for index in 0..<500 { store.set("tool\(index)", open: true) }
        store.set("tool0", open: false)
        store.set("process:q", open: true)
        XCTAssertEqual(store.entries.count, 500)
        XCTAssertEqual(store.entries["tool0"], false)
        XCTAssertNil(store.entries["tool1"])
        store.set("process:q:earlier", open: true)
        store.set("thought", open: true)
        store.set("process:q", open: false)
        try await model.applyTranscriptPage(page(["prev"], mode: "older", before: 0))
        XCTAssertTrue(model.disclosures === store)
        XCTAssertFalse(store["process:q"])
        XCTAssertTrue(store["thought"])
        XCTAssertTrue(store["process:q:earlier"])
        try await model.applyTranscriptPage(page(["q"], identity: "another"))
        XCTAssertFalse(model.disclosures === store)
        XCTAssertTrue(model.disclosures.entries.isEmpty)
    }

    func testHistoricalToolUsesProviderDateAndSingleTargetIsClipped() async throws {
        let model = AgentSessionModel()
        let name = String(repeating: "a", count: 60)
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "first", "state": "idle",
            "events": [["kind": "tool", "id": "run", "name": "exec", "callID": "cmd",
                        "text": .string(#"{"cmd":"\#(name)"}"#), "at": "2026-01-01T00:00:01.500Z"]]
        ])
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "next", "state": "idle",
            "events": [["kind": "result", "id": "output", "text": "ok", "callID": "cmd",
                       "at": "2026-01-01T00:00:13.500Z"]]
        ])
        let row = try XCTUnwrap(model.tailProcess(cwd: nil))
        XCTAssertEqual(ChatElapsedClockView.Timing(row).seconds(now: 0), 12)
        XCTAssertEqual(ChatProcessRowView.collapsedDetail(row, zh: false, cwd: nil), String(name.prefix(47)) + "…")
    }

    func testElapsedClockExcludesApprovalTimeAndFreezesWithoutEndEvent() {
        typealias Timing = ChatElapsedClockView.Timing
        func timing(_ status: String, waiting: Double? = nil, waited: Double = 0) -> Timing {
            let turn = ChatActiveTurnModel(id: "u", startedAt: 1_000, waitingSince: waiting, waitedMs: waited)
            return Timing(ChatRowsEngine.projectTurnProcess(
                id: "process:u", items: [], status: status, activeTurn: status == "idle" ? nil : turn
            ))
        }
        let paused = timing("waiting", waiting: 9_000, waited: 1_500)
        XCTAssertEqual(paused.seconds(now: 50_000), 6)
        let live = timing("working", waited: 11_500)
        XCTAssertNil(live.seconds(now: 5_000))
        XCTAssertEqual(live.seconds(now: 24_500), 12)
        let frozen = timing("idle").retaining(live, now: 24_500)
        XCTAssertEqual(frozen.seconds(now: 80_000), 12)
        XCTAssertNil(timing("idle").seconds(now: 80_000))
        XCTAssertEqual(timing("idle").retaining(paused, now: 60_000).seconds(now: 80_000), 6)
    }

    func testTwoRowComposerFitsModelStopAndQueueOnNarrowScreens() {
        let model = MinimalAgentOption(id: "live", brand: "codex", provider: "Codex", model: "Live",
                                       shortLabel: "A long Mac CLI model name", isClaude: false,
                                       agentCLI: "codex", dailyChatModelID: "live", supportedEfforts: [.high])
        for draft in ["", "Follow up"] {
            let composer = MinimalCapsuleComposer(
                text: .constant(draft), placeholder: "Message", context: .work, models: [model],
                selectedModelID: .constant(model.id), effort: .constant(.high),
                isLoadingModels: true, onRefreshModels: {}, isWorking: true,
                onStop: {}, callbacks: .init(onPhotos: {}), onSend: {}
            )
            let host = UIHostingController(rootView: composer)
            let size = host.sizeThatFits(in: CGSize(width: 288, height: 180))
            XCTAssertLessThanOrEqual(size.width, 288)
            XCTAssertGreaterThanOrEqual(size.height, 80)
            XCTAssertLessThanOrEqual(size.height, 108)
        }
    }

    func testComposerStopsAndQueuesIndependentlyAndGuardsAccidentalDoubleTap() {
        func controls(draft: Bool, sending: Bool = false, working: Bool = true, allowed: Bool = true) -> ComposerControls {
            ComposerControls(hasDraft: draft, canSend: allowed, sending: sending,
                             working: working, canStop: true, hasVoice: true)
        }
        let empty = controls(draft: false)
        XCTAssertTrue(empty.showStop)
        XCTAssertFalse(empty.showVoice || empty.showSend)
        let queue = controls(draft: true)
        XCTAssertTrue(queue.showStop && queue.showSend && queue.sendEnabled)
        XCTAssertFalse(controls(draft: true, sending: true).showSend)
        XCTAssertFalse(controls(draft: true, allowed: false).showSend)
        let voice = controls(draft: false, working: false)
        XCTAssertTrue(voice.showVoice)
        XCTAssertFalse(voice.showSend || voice.showStop)
        let send = controls(draft: true, working: false)
        XCTAssertTrue(send.showSend && send.sendEnabled)
        XCTAssertFalse(send.showVoice || send.showStop)

        let guardState = ComposerStopGuard()
        let start = ContinuousClock.now
        XCTAssertFalse(guardState.isGuarded(at: start))
        guardState.arm(at: start)
        XCTAssertTrue(guardState.isGuarded(at: start.advanced(by: .milliseconds(649))))
        XCTAssertFalse(guardState.isGuarded(at: start.advanced(by: .milliseconds(650))))
        guardState.arm(at: start.advanced(by: .milliseconds(400)))
        XCTAssertTrue(guardState.isGuarded(at: start.advanced(by: .milliseconds(650))))
    }

    func testDisclosureCanResumeOnlyItsOwnPause() {
        let hud = ChatScrollHUDState()
        hud.didResizeDisclosure(atBottom: false)
        XCTAssertFalse(hud.following)
        hud.didResizeDisclosure(atBottom: true)
        XCTAssertTrue(hud.following)
        hud.didResizeDisclosure(atBottom: false)
        hud.updateScrollPhase(isScrolling: true)
        hud.updateAtBottom(false)
        hud.updateScrollPhase(isScrolling: false)
        hud.didResizeDisclosure(atBottom: true)
        XCTAssertFalse(hud.following)
    }

    func testGeometryCannotReenableFollowingWhileReadingHistory() {
        let hud = ChatScrollHUDState()
        hud.updateScrollPhase(isScrolling: true)
        hud.updateAtBottom(false)
        hud.updateScrollPhase(isScrolling: false)
        hud.updateAtBottom(true)
        XCTAssertFalse(hud.following)
        hud.updateAtBottom(false)
        hud.updateScrollPhase(isScrolling: true)
        hud.updateAtBottom(true)
        XCTAssertTrue(hud.following)
    }

    func testViewportWarmsExactLayoutAndSeparatesDynamicType() async throws {
        let model = AgentSessionModel()
        let source = "A **mixed** language 段落 \(UUID().uuidString)"
        model.viewport = .init(width: 298, dark: true, category: .extraLarge)
        try await model.applyTranscriptPage([
            "available": true, "mode": "tail", "identity": "a", "cursor": "live", "beforeOffset": 0,
            "events": [["id": "u", "kind": "user", "text": "  question  "],
                       ["id": "a", "kind": "assistant", "text": .string(source)]]
        ])
        let engine = ChatTextLayoutEngine.shared
        let layout = try XCTUnwrap(engine.cachedProseLayout(for: source, width: 298, dark: true, category: .extraLarge))
        XCTAssertGreaterThan(layout.height, 0)
        XCTAssertNil(engine.cachedProseLayout(for: source, width: 298, dark: true, category: .medium))
        var key = ChatTextLayoutEngine.HeightKey(blockID: source, contentSignature: 1, widthBucket: 596, dark: true,
                                                 expanded: false, category: .extraLarge)
        engine.storeMeasuredHeight(55, forKey: key)
        XCTAssertEqual(engine.measuredHeight(forKey: key), 55)
        key.category = .large
        XCTAssertNil(engine.measuredHeight(forKey: key))
        let cache = ChatMarkdownCache.shared
        let code = String(repeating: "let longName = 0\n", count: 48)
        let sourceCode = "```swift\n\(code)```"
        await engine.prefetch(items: [("code", sourceCode)], width: 298, dark: true, category: .extraLarge)?.value
        XCTAssertNil(engine.prefetch(items: [("code", sourceCode)], width: 298, dark: true, category: .extraLarge))
        XCTAssertTrue(cache.codePreview(for: code).shouldCollapse)
        XCTAssertEqual(cache.userMessage(for: "  question  ").cleanText, "question")
    }

    func testLongFeedStartsAtBottomAndHoldsTheReaderAcrossAutomaticPrependAndStreaming() async throws {
        let host = UIViewController()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 340, height: 520))
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        var follow = true
        var approachCount = 0
        func items(_ range: Range<Int>) -> [ChatFeedRowItem] {
            range.map { .init(id: String($0), contentSignature: $0, stableHeight: true) }
        }
        func feed(_ rows: [ChatFeedRowItem], _ command: ChatFeedScrollCommand? = nil) -> ChatFeedCollectionView<AnyView> {
            ChatFeedCollectionView(
                items: rows, dark: false, spacing: 8, horizontalInset: 12, verticalInset: 8, bottomExtraInset: 36,
                leadingMargin: 0, trailingMargin: 0, startAtBottom: true, accessibilityID: "w02.feed",
                scrollCommand: command, onVisibleIDsChanged: nil, onAtBottomChanged: nil, onUserScrollingChanged: nil,
                followsBottom: { follow }, onApproachTop: { approachCount += 1 }, onTapBackground: nil,
                onOpenURL: nil, onOpenFile: nil, onCopyText: nil, onSpeakText: nil
            ) { id in
                AnyView(Color.clear.frame(height: CGFloat(40 + abs(Int(id) ?? 0) % 5 * 25)))
            }
        }
        let original = items(0..<1200)
        let initial = feed(original)
        let coordinator = initial.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        host.view.addSubview(view)
        view.delegate = coordinator
        coordinator.attach(to: view)
        coordinator.apply(parent: initial, to: view)
        view.layoutIfNeeded()
        func bottomDistance() -> CGFloat {
            view.contentSize.height + view.adjustedContentInset.bottom - view.bounds.height - view.contentOffset.y
        }
        XCTAssertEqual(bottomDistance(), 0, accuracy: 1)
        follow = false
        coordinator.apply(parent: feed(original, .item("1")), to: view)
        view.contentOffset.y += 14
        view.layoutIfNeeded()
        coordinator.scrollViewWillBeginDragging(view)
        coordinator.scrollViewDidScroll(view)
        coordinator.scrollViewDidEndDragging(view, willDecelerate: false)
        XCTAssertEqual(approachCount, 1)
        func y(_ index: Int) throws -> CGFloat {
            let frame = try XCTUnwrap(view.layoutAttributesForItem(at: IndexPath(item: index, section: 0))).frame
            return frame.minY - view.contentOffset.y
        }
        let oldY = try y(1)
        var rows = items(-180..<0) + original
        coordinator.apply(parent: feed(rows), to: view)
        view.layoutIfNeeded()
        XCTAssertEqual(try y(181), oldY, accuracy: 1)
        let visible = try XCTUnwrap(view.cellForItem(at: .init(item: 181, section: 0)))
        for tick in 1...8 {
            rows[rows.count - 1] = .init(id: "1199", contentSignature: tick,
                                        proseText: String(repeating: "streamed reply ", count: tick * 4))
            coordinator.apply(parent: feed(rows), to: view)
            view.layoutIfNeeded()
        }
        rows.append(.init(id: "1200", contentSignature: 1200))
        coordinator.apply(parent: feed(rows), to: view)
        view.layoutIfNeeded()
        await withCheckedContinuation { continuation in DispatchQueue.main.async { continuation.resume() } }
        XCTAssertEqual(try y(181), oldY, accuracy: 1)
        XCTAssertTrue(view.cellForItem(at: .init(item: 181, section: 0)) === visible)
        XCTAssertGreaterThan(bottomDistance(), 1000)
    }
}

extension W02SessionChatOptTests {
    func testHistoryLookupStopsOnRepeatedCursorTwoEmptyPagesAndPageLimit() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage(page(["current"]))
        var offsets: [Int] = []
        let stalled = try await model.locateMessage("missing") { offset in
            offsets.append(offset)
            return self.page([], mode: "older", before: offset)
        }
        XCTAssertFalse(stalled)
        XCTAssertEqual(offsets, [40])
        offsets.removeAll()
        let empty = try await model.locateMessage("missing") { offset in
            offsets.append(offset)
            return self.page(["current"], mode: "older", before: offset - 1)
        }
        XCTAssertFalse(empty)
        XCTAssertEqual(offsets, [40, 39])
        offsets.removeAll()
        let limited = try await HistorySearchOperation(targetID: "missing", maxPages: 3).find(in: model.transcript) { offset in
            offsets.append(offset)
            return self.page([String(offset)], mode: "older", before: offset - 1)
        }
        XCTAssertNil(limited)
        XCTAssertEqual(offsets, [40, 39, 38])
        XCTAssertFalse(model.showingHistoryWindow)
        XCTAssertFalse(model.searchingHistory)
        XCTAssertEqual(model.beforeOffset, 40)
    }

    func testHistoryLookupSurvivesLiveTrimAndReturnsToNewestCursor() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage(page(["current"], before: 10_000))
        var offsets: [Int] = []
        let found = try await model.locateMessage("wanted") { offset in
            offsets.append(offset)
            if offsets.count == 9 { return self.page(["wanted"], mode: "older", before: 1_000) }
            let ids = ((offset - 1_000)..<offset).map { String($0) }
            return self.page(ids, mode: "older", before: offset - 1_000)
        }
        XCTAssertTrue(found)
        XCTAssertEqual(offsets.count, 9)
        XCTAssertEqual(Set(offsets).count, 9)
        XCTAssertLessThanOrEqual(model.cachedBlocks.count, 2_000)
        XCTAssertTrue(model.showingHistoryWindow)
        XCTAssertEqual(model.beforeOffset, 1_000)
        try await model.applyTranscriptPage(page(["next"], mode: "forward", cursor: "new"))
        XCTAssertNotNil(model.cachedBlockIndexByID["wanted"])
        XCTAssertNil(model.cachedBlockIndexByID["next"])
        model.requestOlder()
        XCTAssertEqual(model.transcriptRequest(hostID: "m", sessionID: "s")["beforeOffset"].number, 1_000)
        try await model.applyTranscriptPage(page(["earlier"], mode: "older", before: 0))
        XCTAssertNotNil(model.cachedBlockIndexByID["earlier"])
        model.closeHistoryWindow()
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["current", "next"])
        XCTAssertEqual(model.transcript.cursor, "new")
        XCTAssertEqual(model.beforeOffset, 10_000)
    }

    func testRotatedHistoryReadCannotPublishIntoReplacementSession() async throws {
        let model = AgentSessionModel()
        try await model.applyTranscriptPage(page(["current"]))
        do {
            _ = try await model.locateMessage("old") { _ in
                try await model.applyTranscriptPage(self.page(["new"], identity: "replacement"))
                return self.page(["old"], mode: "older", before: 0)
            }
            XCTFail("A retired search must be cancelled")
        } catch is CancellationError {}
        XCTAssertEqual(model.cachedBlocks.map(\.id), ["new"])
        XCTAssertFalse(model.showingHistoryWindow)
        XCTAssertFalse(model.searchingHistory)
    }

    func testClaudeViewportOnlyWarmsMarkdown() async throws {
        let model = AgentSessionModel()
        let text = "A **Card** \(UUID().uuidString)"
        model.viewport = .init(width: 312, dark: true, category: .large, mode: .markdownOnly)
        try await model.applyTranscriptPage([
            "available": true, "identity": "agent", "mode": "tail", "cursor": "live", "beforeOffset": 0,
            "events": [["kind": "assistant", "text": .string(text), "id": "reply"]]
        ])
        XCTAssertNotNil(ChatMarkdownCache.shared.cachedDocument(for: text, dark: true))
        XCTAssertNil(ChatTextLayoutEngine.shared.cachedProseLayout(for: text, width: 312, dark: true, category: .large))
    }
}

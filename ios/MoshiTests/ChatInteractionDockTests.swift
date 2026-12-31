import MoshiCore
import SwiftUI
import XCTest
@testable import Moshi

@MainActor final class ChatInteractionDockTests: XCTestCase {
    private let source = ChatInteractionSource(agent: "claude", transport: "terminal")
    private let choices: [ChatOptionModel] = [.init(id: "a", label: "A"), .init(id: "b", label: "B")]
    private let command: JSONValue = [
        "open": true, "permissionSeq": 7, "tool": "Bash", "canAnswer": true,
        "input": #"{"command":"make test"}"#,
        "options": [["id":"1","label":"Yes","deny":false],["id":"2","label":"Always","deny":false],
                    ["id":"3","label":"No","deny":true]]
    ]

    private func encoded(_ interaction: ChatInteractionModel) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(interaction))
    }

    private func artifact(_ revision: String, state: String = "pending") -> ChatArtifactModel {
        .init(id: "plan", revision: revision, title: "Storage", path: "/plan.md", mimeType: "text/markdown",
              kind: "markdown", inlineContent: "## Scope", requestFeedback: true, reviewState: state)
    }

    func testWizardPaginatesValidatesOtherAndReturnsToIncompletePage() throws {
        let q = ChatQuestionModel(id: "one", header: "Pick", question: "Pick a color", options: choices,
                                  selection: "multiple", allowOther: true, minSelections: 2, maxSelections: 2)
        let next = ChatQuestionModel(id: "two", header: "API", question: "Token", options: [],
                                     selection: "text", isSecret: true, maxLength: 6)
        var draft = ChatQuestionDraft(.init(id: "test", source: source, title: "Test", detail: "Pick a color",
                                             questions: [q, next]))
        XCTAssertNil(draft.heading.tag)
        XCTAssertTrue(draft.heading.notes.isEmpty)
        draft.pick("a", zh: true)
        XCTAssertNil(draft.advance(zh: true))
        XCTAssertEqual(draft.warning, "请至少选择 2 项")
        draft.pick(nil, zh: false)
        draft.pick("b", zh: false)
        XCTAssertEqual(draft.warning, "Choose at most 2 options")
        XCTAssertEqual(draft.answer.optionIds, ["a"])
        draft.move(1)
        XCTAssertEqual(draft.heading.tag, "API")
        draft.revealed = true
        draft.write(" abc def ")
        XCTAssertNil(draft.advance(zh: false))
        XCTAssertFalse(draft.revealed)
        XCTAssertEqual(draft.page, 0)
        draft.write("Orange")
        XCTAssertNil(draft.advance(zh: false))
        XCTAssertEqual(draft.page, 1)
        XCTAssertEqual(draft.advance(zh: false), .question(answers: [
            .init(questionId: "one", optionIds: ["a"], otherText: "Orange"),
            .init(questionId: "two", otherText: " abc d")
        ], action: "accept"))
    }

    func testSingleSelectionReplacesOtherAndSupportsSkipAndDecline() throws {
        let q = ChatQuestionModel(id: "q", question: "Color", options: choices, selection: "single", allowOther: true)
        let prompt = ChatQuestionInteractionModel(id: "p", source: source, title: "Test", questions: [q],
                                                  canSkip: true, canDecline: true)
        var draft = ChatQuestionDraft(prompt)
        draft.pick(nil, zh: false)
        draft.write("red")
        draft.pick("a", zh: false)
        draft.pick("b", zh: false)
        XCTAssertNil(draft.answer.otherText)
        XCTAssertEqual(draft.answer.optionIds, ["b"])
        XCTAssertEqual(draft.advance(skip: true, zh: false),
                       .question(answers: [.init(questionId: "q", skipped: true)], action: "accept"))
        let interaction = ChatInteractionModel.question(prompt)
        let value: JSONValue = ["open": true, "id": "p", "canAnswer": true, "interaction": try encoded(interaction)]
        let decline = ChatInteractionSubmission(interaction: interaction, structured: .question(answers: [], action: "decline"))
        let request = try XCTUnwrap(decline.request(prompt: value, hostID: "h", sessionID: "s", rich: true))
        XCTAssertEqual(request.input["structured"]["action"], "decline")
        XCTAssertFalse(request.needsApproval)
    }

    func testPermissionOrderScopeCommentsAndDetailDeduplication() {
        let choices: [ChatDecisionModel] = [
            .init(id: "allow", label: "Allow", effect: .allow, scope: .once),
            .init(id: "session", label: "This session", effect: .allow, scope: .session),
            .init(id: "always", label: "Allow", effect: .allow, scope: .persistent),
            .init(id: "deny", label: "Deny", effect: .deny, comment: "required"),
            .init(id: "cancel", label: "Cancel", effect: .cancel)
        ]
        XCTAssertEqual(ChatDecisionOrder.ordered(choices).map(\.id), ["cancel", "deny", "always", "session", "allow"])
        XCTAssertEqual(ChatDecisionOrder.subtitle(choices[0], zh: true), "仅此次")
        XCTAssertNil(ChatDecisionOrder.subtitle(choices[1], zh: false))
        XCTAssertFalse(ChatDecisionOrder.accepts("  ", for: choices[3]))
        XCTAssertTrue(ChatDecisionOrder.accepts("Explain this", for: choices[3]))
        XCTAssertEqual(ChatDecisionOrder.unshown("Command\n\nls\n\nls -l", shown: ["Command", "ls"]), "ls -l")
        XCTAssertEqual(ChatDiffCodeView.patch(for: .init(path: "a", oldText: "one\n", newText: "two\nthree\n")),
                       "-one\n+two\n+three")
    }

    func testLegacyScopedGrantUsesBiometricsAndExactLabel() async throws {
        let model = AgentSessionModel()
        model.approval = command
        let interaction = try XCTUnwrap(model.displayInteraction(agent: model.transcriptAgent))
        guard case .permission(let p) = interaction else { return XCTFail() }
        XCTAssertEqual(p.command?.display, "make test")
        let submission = ChatInteractionSubmission(interaction: interaction, structured: .permission(decisionId: "2"))
        var log: [String] = []
        await model.submitInteraction(submission, hostID: "h", sessionID: "s", rich: false, isCurrent: { true }) {
            log.append("authenticate")
            return true
        } send: { command, input in
            log.append(command)
            XCTAssertEqual(input, ["hostId": "h", "sessionId": "s", "permissionSeq": 7,
                                   "approve": true, "option": "2", "label": "Always"])
            return ["sent": true]
        }
        XCTAssertEqual(log, ["authenticate", "mobile:session-approval-decide"])
        XCTAssertNil(model.approval)
        XCTAssertFalse(model.deciding)
    }

    func testV2ScopedDecisionKeepsTheExactDisplayedLabelAndLateReplyCannotClearNextPrompt() async throws {
        let model = AgentSessionModel()
        let id = "option:2:grant"
        let interaction = ChatInteractionModel.permission(.init(
            id: "p", revision: 2, source: source, title: "Request", category: "command",
            command: .init(display: "make test", cwd: "/repo"),
            decisions: [.init(id: id, label: "This session", effect: .allow, scope: .session)]))
        model.approval = ["open": true, "id": "p", "canAnswer": true, "interaction": try encoded(interaction),
                          "options": [["id":"2", "label":"This session","deny":false]]]
        let grant = ChatInteractionSubmission(interaction: interaction, structured: .permission(decisionId: id))
        var verified = false
        await model.submitInteraction(grant, hostID: "h", sessionID: "s", rich: true, isCurrent: { true }) {
            verified = true
            return true
        } send: { name, input in
            XCTAssertTrue(verified)
            XCTAssertEqual(name, "mobile:session-chat-answer")
            XCTAssertEqual(input["option"], "2")
            XCTAssertEqual(input["label"], "This session")
            XCTAssertEqual(input["structured"]["decisionId"], .string(id))
            XCTAssertEqual(input["approve"], true)
            model.approval = self.command
            return ["sent":true]
        }
        XCTAssertEqual(model.approval, command)
        XCTAssertNil(model.approvalError)
    }

    func testRichChoicePreservesWireIDsAndRejectsUnknownOptions() throws {
        let value: JSONValue = ["open": true, "canAnswer": true, "id": "choice:1", "kind": "choice",
                                "title": "Choose", "options": [["id":"7","label":"Blue"],["id":"9","label":"Green"]]]
        let interaction = try XCTUnwrap(SessionInteraction.display(value, agent: "codex"))
        func request(_ id: String) -> ChatInteractionSubmission.Request? {
            ChatInteractionSubmission(interaction: interaction, structured: .question(
                answers: [.init(questionId: "choice:1", optionIds: [id])], action: "accept"
            )).request(prompt: value, hostID: "h", sessionID: "s", rich: true)
        }
        XCTAssertEqual(request("9")?.input["optionIds"], ["9"])
        XCTAssertEqual(request("9")?.input["structured"]["kind"], "question")
        XCTAssertNil(request("1"))
    }

    func testNeverGrantsStaleOrUnauthenticatedRequests() async throws {
        let model = AgentSessionModel()
        model.approval = command
        let p = try XCTUnwrap(model.displayInteraction(agent: model.transcriptAgent))
        let allow = ChatInteractionSubmission(interaction: p, structured: .permission(decisionId: "approve"))
        for scenario in 0...2 {
            var current = true
            await model.submitInteraction(allow, hostID: "h", sessionID: "s", rich: false, isCurrent: { current }) {
                if scenario == 1 { current = false }
                if scenario == 2 { model.approval = ["open": true, "permissionSeq": 8, "canAnswer": true] }
                return scenario != 0
            } send: { _, _ in XCTFail("Stale grant"); return .null }
            XCTAssertFalse(model.deciding)
        }
        XCTAssertEqual(model.approval?["permissionSeq"], 8)
        await model.submitInteraction(allow, hostID: "h", sessionID: "s", rich: false, isCurrent: { true }) {
            XCTFail("Wrong prompt"); return true
        } send: { _, _ in XCTFail("Wrong prompt"); return .null }
    }

    func testRichDenyBypassesBiometricsAndNeverFallsBackOnFailure() async throws {
        let model = AgentSessionModel()
        let permission = ChatInteractionModel.permission(.init(
            id: "p", revision: 3, source: source, title: "Request",
            decisions: [.init(id: "deny", label: "Reject", effect: .deny, comment: "required")]))
        model.approval = ["open": true, "id": "p", "canAnswer": true, "permissionSeq": 7, "interaction": try encoded(permission)]
        let deny = ChatInteractionSubmission(interaction: permission, structured: .permission(decisionId: "deny", comment: "No"))
        var calls = 0
        await model.submitInteraction(deny, hostID: "h", sessionID: "s", rich: true, isCurrent: { true }) {
            XCTFail("Deny requires no biometric check"); return false
        } send: { command, input in
            calls += 1
            XCTAssertEqual(command, "mobile:session-chat-answer")
            XCTAssertEqual(input["structured"], deny.structured.toJSONValue())
            XCTAssertEqual(input["optionIds"], ["deny"])
            XCTAssertEqual(input["promptId"], "p")
            XCTAssertEqual(input["text"], "No")
            return ["sent": false]
        }
        XCTAssertEqual(calls, 1)
        XCTAssertNotNil(model.approvalError)
        XCTAssertNotNil(model.approval)
    }

    func testVerifiedLegacyQuestionsUseLabelsButPendingToolIsReadOnly() throws {
        let questions: JSONValue = [["question": "Pick", "multiSelect": true, "options": [["label": "A"], ["label": "B"]]]]
        let old: JSONValue = ["open": true, "tool": "AskUserQuestion", "permissionSeq": 9, "canAnswer": false, "questions": questions]
        let prompt = try XCTUnwrap(SessionInteraction.display(old, agent: "claude"))
        let answer = ChatInteractionAnswerModel.question(answers: [.init(questionId: "q-0", optionIds: ["option-1"])])
        let submission = ChatInteractionSubmission(interaction: prompt, structured: answer)
        let request = try XCTUnwrap(submission.request(prompt: old, hostID: "h", sessionID: "s", rich: false))
        XCTAssertEqual(request.input["answers"], [["B"]])
        XCTAssertFalse(request.needsApproval)
        let pending: JSONValue = ["open": true, "id": "pending-tool:x", "canAnswer": false, "questions": questions]
        XCTAssertEqual(SessionInteraction.display(pending, agent: "claude")?.kind, "handoff")
        XCTAssertNil(submission.request(prompt: pending, hostID: "h", sessionID: "s", rich: true))
    }

    func testSecretAnswerCannotAppearInFailure() async throws {
        let model = AgentSessionModel()
        let interaction = ChatInteractionModel.question(.init(
            id: "secret", source: source, title: "Input", questions: [
                .init(id: "q", question: "Token", options: [], selection: "text", isSecret: true)]))
        model.approval = ["open": true, "canAnswer": true, "id": "secret", "interaction": try encoded(interaction)]
        let submission = ChatInteractionSubmission(interaction: interaction, structured: .question(
            answers: [.init(questionId: "q", otherText: "test-private-value")]))
        await model.submitInteraction(submission, hostID: "h", sessionID: "s", rich: true, isCurrent: { true }) {
            XCTFail(); return false
        } send: { _, input in
            XCTAssertEqual(input["text"], "test-private-value")
            throw MacError.server("test-private-value")
        }
        let error = try XCTUnwrap(model.approvalError)
        XCTAssertFalse(error.contains("test-private-value"))
    }

    func testReviewRequiresCurrentArtifactAndListedExecutionMode() throws {
        let interaction = ChatInteractionModel.review(.init(
            id: "r", source: source, title: "Review", artifact: artifact("v2"),
            decisions: [.init(id: "go", label: "Continue", effect: .continue)], executionModes: ["safe"]))
        let prompt: JSONValue = ["open": true, "canAnswer": true, "id": "r", "interaction": try encoded(interaction)]
        func request(_ revision: String, _ mode: String) -> ChatInteractionSubmission.Request? {
            ChatInteractionSubmission(interaction: interaction, structured: .review(
                decisionId: "go", artifactRevision: revision, executionMode: mode
            )).request(prompt: prompt, hostID: "h", sessionID: "s", rich: true)
        }
        XCTAssertNil(request("v1", "safe"))
        XCTAssertNil(request("v2", "other"))
        XCTAssertEqual(request("v2", "safe")?.needsApproval, true)
        XCTAssertEqual(request("v2", "safe")?.input["structured"]["executionMode"], "safe")
    }

    func testProceedTracksRevisionsRetriesAndDeduplicates() async {
        let submissions = ChatArtifactSubmissions()
        let a = artifact("v1")
        XCTAssertEqual(ChatArtifactCardView.proceedMessage(a, zh: true), "请继续执行方案「Storage」。")
        await submissions.proceed(a) { _ in throw MacError.disconnected }
        XCTAssertEqual(submissions.status(for: a), .failed)
        await submissions.proceed(a) { value in
            XCTAssertEqual(submissions.status(for: value), .sending)
            await submissions.proceed(value) { _ in XCTFail("Double tap") }
        }
        XCTAssertEqual(submissions.status(for: a), .done)
        await submissions.proceed(a) { _ in XCTFail("Duplicate submission") }
        XCTAssertNil(submissions.status(for: artifact("v2")))
        await submissions.proceed(artifact("v2", state: "superseded")) { _ in XCTFail("Superseded") }
    }

    func testPlanAndTurnDiffRespectLiveMetadataAndNewTurns() async throws {
        let model = AgentSessionModel()
        let patch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c"
        try await model.applyTranscriptPage([
            "available": true, "identity": "log", "cursor": "a", "mode": "tail", "state": "working",
            "events": [["id":"q", "kind":"user", "text":"go"]],
            "plan": [["title":"Build","status":"completed"],["title":"Test","status":"in_progress"]],
            "turnDiff": ["turnId":"t","revision":1,"unifiedDiff":.string(patch),"updatedAt":"date"],
            "pendingPromptCount": 3
        ])
        XCTAssertEqual(model.pendingPromptCount, 3)
        let steps = ChatPlanDockView.summary(model.planSteps)
        XCTAssertEqual(steps.active, "Test")
        XCTAssertEqual(steps.done, 1)
        XCTAssertEqual(["completed","in_progress","failed","skipped","pending"].map(ChatPlanDockView.symbol),
                       ["✓","◉","✕","–","○"])
        let changes = try XCTUnwrap(ChatTurnDiffSummary.summarize(patch: model.turnDiff?.unifiedDiff ?? ""))
        XCTAssertEqual([changes.files, changes.added, changes.removed], [1, 2, 1])
        try await model.applyTranscriptPage(["available": true, "identity": "log", "cursor": "b", "events": []])
        XCTAssertEqual(model.turnDiff?.turnId, "t")
        try await model.applyTranscriptPage(["available": true, "identity": "log", "cursor": "c",
                                             "events": [["kind":"user","id":"q2","text":"next"]]])
        XCTAssertTrue(model.planSteps.isEmpty)
        XCTAssertNil(model.turnDiff)
        XCTAssertEqual(model.pendingPromptCount, 0)
    }

    func testWorkDiffFallbackWaitsForSuccessAndDropsFailedEditsAndOldTurns() async throws {
        let model = AgentSessionModel()
        let patch = "--- a/App.swift\n+++ b/App.swift\n@@ -1 +1 @@\n-old\n+new"
        func append(_ events: [JSONValue]) async throws {
            try await model.applyTranscriptPage(["available":true, "identity":"log", "cursor":"c", "events":.array(events)])
        }
        try await append([["kind":"user","id":"u","text":"change"],
                          ["kind":"tool","id":"e","name":"apply_patch","callID":"a","text":.string(patch)]])
        XCTAssertNil(model.turnDiff)
        try await append([["kind":"result","id":"r","callID":"a","text":"applied"]])
        XCTAssertEqual(model.turnDiff?.unifiedDiff, patch)
        XCTAssertEqual(model.turnDiff?.partial, true)
        try await append([["kind":"tool","id":"e2","name":"apply_patch","callID":"b","text":.string(patch)],
                          ["kind":"result","id":"r2","callID":"b","text":"denied","failed":true]])
        XCTAssertEqual(model.turnDiff?.unifiedDiff, patch)
        try await append([["kind":"user","id":"u2","text":"check"]])
        XCTAssertNil(model.turnDiff)
    }

    func testNewPlanInsideAnExistingProcessUpdatesDockWithoutExtraRows() async throws {
        let model = AgentSessionModel()
        func append(_ id: String, _ step: String) async throws {
            try await model.applyTranscriptPage([
                "available":true, "identity":"log", "cursor": .string(id), "state":"working",
                "events":[["id":.string(id), "kind":"tool", "name":"update_plan",
                           "text": .string(#"{"plan":[{"step":"\#(step)","status":"completed"}]}"#)]]
            ])
        }
        try await append("p1", "First")
        try await append("p2", "Last")
        XCTAssertEqual(model.planSteps, [.init(title: "Last", status: "completed")])
        XCTAssertEqual(model.cachedBlocks.count, 1)
        XCTAssertEqual(model.cachedBlockIndexByID["p2"], 0)
    }

    func testTurnEndActionsFollowStreamingAndAppendBoundaries() async throws {
        let model = AgentSessionModel()
        func append(_ state: String, _ events: [JSONValue]) async throws {
            try await model.applyTranscriptPage(["available":true, "identity":"log","cursor":"next",
                                                 "state":.string(state), "events":.array(events)])
        }
        try await append("working", [["id":"u1","kind":"user","text":"first"],
                                     ["id":"a1","kind":"assistant","text":"thinking aloud"],
                                     ["id":"a2","kind":"assistant","text":"done"]])
        XCTAssertFalse(model.isTurnEnd("a1"))
        XCTAssertFalse(model.isTurnEnd("a2"))
        try await append("waiting", [])
        XCTAssertFalse(model.isTurnEnd("a2"))
        try await append("working", [["id":"u2","kind":"user","text":"second"],
                                     ["id":"a3","kind":"assistant","text":"partial"]])
        XCTAssertTrue(model.isTurnEnd("a2"))
        XCTAssertFalse(model.isTurnEnd("a3"))
        try await append("idle", [])
        XCTAssertTrue(model.isTurnEnd("a3"))
        try await append("idle", [["id":"a4","kind":"assistant","text":"final"]])
        XCTAssertFalse(model.isTurnEnd("a3"))
        XCTAssertTrue(model.isTurnEnd("a4"))
        XCTAssertTrue(model.isTurnEnd("a2"))
    }

    func testRelativeTimeBoundariesAndInvalidDates() throws {
        let date = "2026-01-01T00:00:00.000Z"
        let start = try Date("2026-01-01T00:00:00Z", strategy: .iso8601)
        let timestamps = [0, 180, 7200, 86400].map {
            ChatMessageActionsView.relativeTime(at: date, now: start.addingTimeInterval(Double($0)), zh: true)
        }
        XCTAssertEqual(timestamps, ["刚刚","3 分钟前","2 小时前","1 天前"])
        XCTAssertNil(ChatMessageActionsView.relativeTime(at: "bad", now: start, zh: false))
    }

    func testQueueMoveSteerRetryAndMergeRespectScopeAndInFlightHead() throws {
        let scope = ConversationScope(pairingKey: "mac", hostID: "host", sessionID: "s", transcriptIdentity: "log")
        var queue = AgentMessageQueue(macFingerprint: "mac")
        for message in ["A","B","C"] { queue.enqueue(message, in: scope) }
        let first = queue.messages[0].id
        let second = queue.messages[1].id
        let third = queue.messages[2].id
        XCTAssertThrowsError(try SessionQueueChange.move(second, by: -1).apply(to: &queue, scope: scope, delivering: first))
        XCTAssertThrowsError(try SessionQueueChange.remove(first).apply(to: &queue, scope: scope, delivering: first))
        try SessionQueueChange.steer(third).apply(to: &queue, scope: scope, delivering: first)
        XCTAssertEqual(queue.messages.map(\.text), ["A","C","B"])
        XCTAssertEqual(queue.messages[1].priority, .steer)
        queue.failed(first, reason: "retry")
        XCTAssertThrowsError(try SessionQueueChange.merge.apply(to: &queue, scope: scope, delivering: nil))
        try SessionQueueChange.retry(first).apply(to: &queue, scope: scope, delivering: nil)
        try SessionQueueChange.move(first, by: 1).apply(to: &queue, scope: scope, delivering: nil)
        XCTAssertThrowsError(try SessionQueueChange.merge.apply(to: &queue, scope: nil, delivering: nil))
        try SessionQueueChange.merge.apply(to: &queue, scope: scope, delivering: nil)
        XCTAssertEqual(queue.messages.map(\.text), ["C\n\nA\n\nB"])
        XCTAssertNil(queue.next(state: "working", sequence: 8, in: scope))
        XCTAssertEqual(queue.next(state: "idle", sequence: 9, in: scope)?.id, third)
    }

    #if os(iOS)
    func testDockAndPanelsFitNarrowAccessibilityLayouts() {
        let prompt = ChatInteractionModel.question(.init(
            id: "p", source: source, title: "Type", questions: [
                .init(id: "q", question: "Select colors to use", options: choices, selection: "multiple", allowOther: true)
            ]))
        let patch = ChatTurnDiffModel(turnId: "t", revision: 1, unifiedDiff: "--- a\n+++ b\n-old\n+new", updatedAt: "")
        for terminal in [false, true] {
            let views = VStack {
                ChatPlanDockView(plan: [.init(title: "Inspect", status: "in_progress")], compact: true)
                ChatTurnDiffPanelView(turnDiff: patch, compact: true)
                ChatInteractionDockView(interaction: prompt, pendingCount: 2, overTerminal: terminal, onSubmit: { _ in })
            }.environment(\.dynamicTypeSize, .accessibility1)
            let host = UIHostingController(rootView: views)
            let size = host.sizeThatFits(in: CGSize(width: 320, height: 800))
            XCTAssertLessThanOrEqual(size.width, 320)
            XCTAssertGreaterThan(size.height, 100)
        }
    }
    #endif
}

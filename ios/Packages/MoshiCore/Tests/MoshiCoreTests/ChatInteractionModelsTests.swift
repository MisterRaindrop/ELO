import Foundation
import Testing
@testable import MoshiCore

struct ChatInteractionModelsTests {
    private typealias Normalizer = ChatInteractionNormalizer

    private func decode<T: Decodable>(_ type: T.Type, _ text: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(text.utf8))
    }

    private func checkInteraction(_ json: String) throws -> ChatInteractionModel {
        let value = try decode(ChatInteractionModel.self, json)
        let encoded = try JSONEncoder().encode(value)
        let roundTrip = try JSONDecoder().decode(JSONValue.self, from: encoded)
        #expect(roundTrip == (try decode(JSONValue.self, json)))
        return value
    }

    @Test func questionAndPermissionDecodeFlatV2AndOverrideLegacyFields() throws {
        let json = #"""
        {
          "kind":"question","id":"p","revision":3,"title":"Choose","detail":"Check",
          "source":{"agent":"claude","transport":"terminal","turnId":"t","toolCallId":"c"},
          "submission":"batch","canSkip":false,"canDecline":true,
          "questions":[{"id":"q-0","header":"Priority","question":"What first?",
            "options":[{"id":"option-0","label":"Test","description":"Run tests","recommended":true,"preview":"swift test"}],
            "selection":"multiple","allowOther":false,"isSecret":false,"required":true,"minSelections":1,"maxSelections":2},
            {"id":"q-1","question":"Why?","options":[],"selection":"text","allowOther":true,"isSecret":true,
             "required":false,"maxLength":128,"placeholder":"Explain"}]
        }
        """#
        let value = try checkInteraction(json)
        guard case .question(let question) = value else { throw MacError.invalidResponse }
        #expect(question.questions.map(\.selection) == ["multiple", "text"])
        #expect(question.questions[0].options[0].preview == "swift test")
        #expect(question.questions[1].isSecret && question.questions[1].maxLength == 128)
        let session: JSONValue = ["open": true, "id": "old", "kind": "permission", "interaction": try decode(JSONValue.self, json)]
        #expect(Normalizer.normalize(legacySessionPrompt: session, agent: "codex") == value)
        let daily = DailyChatPrompt(id: "old", kind: "permission", title: "Fallback", interaction: value)
        #expect(Normalizer.normalize(dailyPrompt: daily, agent: "codex") == value)

        let permission = try checkInteraction(#"""
        {
          "kind":"permission","id":"permission:7","title":"Build","revision":1,
          "createdAt":"2026-12-10T08:00:00Z","expiresAt":"2026-12-10T08:05:00Z",
          "source":{"agent":"codex","transport":"codex"},"category":"command","requiresHuman":true,"allowApproveShortcut":false,
          "command":{"display":"swift test","executable":"swift","args":["test"],"cwd":"/repo","reason":"verify",
                     "kind":"shell","networkHost":"example.test","extraPermissions":["read"]},
          "diffs":[{"path":"a","newPath":"b","kind":"rename","oldText":"x","newText":"y","unifiedDiff":"+y","truncated":true}],
          "permissionsSummary":[{"scope":"write","entries":["a"]}],"mcpServer":"server","mcpTool":"edit","truncated":false,
          "decisions":[{"id":"yes","effect":"allow","scope":"session","label":"Allow","comment":"none","requiresConfirmation":true},
                       {"id":"no","effect":"deny","label":"Deny","comment":"optional","defaultFocus":true}]
        }
        """#)
        guard case .permission(let data) = permission else { throw MacError.invalidResponse }
        #expect(data.command?.display == "swift test" && data.diffs?.first?.newPath == "b")
        #expect(data.decisions.first?.scope == .session && data.decisions.last?.effect == .deny)
        #expect(data.decisions.last?.defaultFocus == true && data.decisions.first?.requiresConfirmation == true)
    }

    @Test func reviewAndHandoffRoundTripWithoutNestedEnumKeys() throws {
        let review = try checkInteraction(#"""
        {
          "kind":"review","id":"r","revision":2,"title":"Review","source":{"agent":"agy","transport":"acp"},
          "artifact":{"id":"a","title":"Plan","revision":"v2","mimeType":"text/markdown","kind":"markdown","path":"/p",
            "contentRef":"ref","summary":"Summary","fileName":"p.md","inlineContent":"# Plan","userFacing":true,
            "requestFeedback":true,"reviewState":"pending","toolCallId":"x","truncated":false},
          "files":[],"testPlan":[{"id":"test","title":"Build","status":"proposed"}],
          "decisions":[{"id":"change","label":"Revise","effect":"revise","comment":"required"}],
          "executionModes":["auto"],"defaultAction":"revise"
        }
        """#)
        guard case .review(let value) = review else { throw MacError.invalidResponse }
        #expect(value.artifact.revision == "v2" && value.testPlan?.first?.status == "proposed")
        let handoff = try checkInteraction(#"""
        {"kind":"handoff","id":"h","revision":1,"source":{"agent":"x","transport":"api"},
         "title":"Open","target":"full-chat","reason":"Go to full chat"}
        """#)
        #expect(handoff.kind == "handoff" && handoff.source.transport == "api")
        #expect(throws: DecodingError.self) { try decode(ChatInteractionModel.self, #"{"kind":"unknown"}"#) }
    }

    @Test func legacySessionMenusHookBatchesAndTerminalHandoff() throws {
        #expect(Normalizer.normalize(legacySessionPrompt: ["open": false], agent: "claude") == nil)
        let hook: JSONValue = ["open": true, "permissionSeq": 7, "tool": "Bash", "canAnswer": true, "options": [
            ["id": "1", "label": "Yes", "deny": false],
            ["id": "2", "label": "Allow for session", "deny": false],
            ["id": "3", "label": "No", "deny": true],
        ]]
        guard case .permission(let permission) = Normalizer.normalize(legacySessionPrompt: hook, agent: "claude")
        else { throw MacError.invalidResponse }
        #expect(permission.id == "permission:7")
        #expect(permission.decisions.map(\.id) == ["approve", "2", "deny"])
        #expect(permission.decisions.map(\.effect) == [.allow, .allow, .deny])
        #expect(permission.decisions[1].scope == .session)
        let menu: JSONValue = ["open": true, "kind": "question", "id": "choice:1", "title": "Pick",
                               "multiple": true, "options": [["id": "1", "label": "A"], ["id": "2", "label": "B"]]]
        guard case .question(let choice) = Normalizer.normalize(legacySessionPrompt: menu, agent: "codex")
        else { throw MacError.invalidResponse }
        #expect(choice.questions[0].selection == "multiple" && choice.questions[0].id == "choice:1")
        let dailyChoice = DailyChatPrompt(id: "choice:1", kind: "choice", title: "Pick",
                                          options: [.init(id: "1", label: "A"), .init(id: "2", label: "B")],
                                          multiSelect: true)
        #expect(Normalizer.normalize(dailyPrompt: dailyChoice, agent: "codex") == .question(choice))
        let questions: JSONValue = ["id": "permission:8", "kind": "question", "questions": [
            ["header": "Topic", "question": "Which?", "options": [["label": "First", "description": "Start"]]],
            ["question": "Tasks?", "is_multi_select": true, "options": ["Test", "Build"]],
        ]]
        guard case .question(let batch) = Normalizer.normalize(legacySessionPrompt: questions, agent: "claude")
        else { throw MacError.invalidResponse }
        #expect(batch.questions.map(\.id) == ["q-0", "q-1"])
        #expect(batch.questions[0].options.first?.description == "Start")
        #expect(batch.questions[1].selection == "multiple" && batch.questions[1].options.last?.id == "option-1")
        let fallback: JSONValue = ["open": true, "id": "pending-tool:1", "kind": "question", "canAnswer": false,
                                   "tool": "ask_question", "screen": "Use terminal"]
        guard case .handoff(let handoff) = Normalizer.normalize(legacySessionPrompt: fallback, agent: "agy")
        else { throw MacError.invalidResponse }
        #expect(handoff.target == "terminal" && handoff.reason == "Use terminal")
    }

    @Test func legacyDailyPromptMatchesDecisionPrecedenceAndTextRules() throws {
        let labels = ["Allow once", "Allow for session", "始终允许", "Deny", "修改", "Cancel", "继续规划", "Other"]
        let options = labels.enumerated().map { ChatOptionModel(id: String($0.offset), label: $0.element) }
        let prompt = DailyChatPrompt(id: "p", kind: "permission", title: "Review", options: options,
                                     allowsText: true, toolCallId: "x")
        guard case .permission(let data) = Normalizer.normalize(dailyPrompt: prompt, agent: "claude")
        else { throw MacError.invalidResponse }
        #expect(data.source.transport == "claude-sdk" && data.source.toolCallId == "x")
        #expect(data.decisions.map(\.effect) == [.allow, .allow, .allow, .deny, .revise, .cancel, .revise, .allow])
        #expect(data.decisions.map(\.scope) == [.once, .session, .persistent, nil, nil, nil, nil, nil])
        #expect(data.decisions.map(\.comment) == ["none", "none", "none", "optional", "optional", "none", "optional", "none"])
        #expect(data.allowApproveShortcut == false)
        let text = DailyChatPrompt(id: "t", kind: "question", title: "What?", detail: "Detail", allowsText: true)
        guard case .question(let question) = Normalizer.normalize(dailyPrompt: text, agent: "codex")
        else { throw MacError.invalidResponse }
        #expect(question.source.transport == "codex" && question.submission == "batch" && !question.canSkip)
        #expect(question.questions[0].selection == "text" && question.questions[0].allowOther)
        #expect(question.questions[0].header == "Detail" && question.questions[0].required)
        let empty = DailyChatPrompt(id: "e", kind: "permission", title: "Check")
        guard case .handoff(let handoff) = Normalizer.normalize(dailyPrompt: empty, agent: "antigravity")
        else { throw MacError.invalidResponse }
        #expect(handoff.source.transport == "acp" && handoff.reason == "Check")
    }

    @Test func structuredAnswersHaveExactTransportShape() throws {
        let examples: [(ChatInteractionAnswerModel, JSONValue)] = [
            (.question(answers: [.init(questionId: "q", optionIds: ["1", "2"]), .init(questionId: "x", otherText: "more")]),
             ["kind": "question", "answers": [["questionId": "q", "optionIds": ["1", "2"]],
                                               ["questionId": "x", "optionIds": [], "otherText": "more"]]]),
            (.question(answers: [.init(questionId: "q", skipped: true)], action: "decline"),
             ["kind": "question", "action": "decline", "answers": [["questionId": "q", "optionIds": [], "skipped": true]]]),
            (.permission(decisionId: "approve"), ["kind": "permission", "decisionId": "approve"]),
            (.permission(decisionId: "deny", comment: "Stop"), ["kind": "permission", "decisionId": "deny", "comment": "Stop"]),
            (.review(decisionId: "revise", artifactRevision: "3", comment: "Fix", executionMode: "auto"),
             ["kind": "review", "decisionId": "revise", "artifactRevision": "3", "comment": "Fix", "executionMode": "auto"]),
        ]
        for (value, json) in examples {
            #expect(value.toJSONValue() == json)
            #expect(try decodeMobileResult(ChatInteractionAnswerModel.self, from: json) == value)
            #expect(try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value)) == json)
        }
    }

    @Test func patchStatisticsDistinguishHeadersFromHunkContent() throws {
        #expect(ChatTurnDiffSummary.summarize(patch: " \n ") == nil)
        let plain = "--- a\n+++ b\n@@ -1 +1 @@\n--- old\n+++ new\n--- c\n+++ d\n@@ -0,0 +1,2 @@\n+one\n+two"
        let stats = try #require(ChatTurnDiffSummary.summarize(patch: plain))
        #expect(stats.files == 2 && stats.added == 3 && stats.removed == 1)
        let git = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +1 @@\n context\n-old\ndiff --git a/b b/b\n+new"
        let summary = try #require(ChatTurnDiffSummary.summarize(patch: git))
        #expect(summary.files == 2 && summary.added == 1 && summary.removed == 1)
        #expect(ChatTurnDiffSummary.summarize(patch: "+one")?.files == 1)
    }

    @Test func legacyCachesAndRichDailySnapshotsRoundTrip() throws {
        let legacy = try decode(AgentTranscriptEntry.self, #"{"id":"t","kind":"tool","text":"x","result":"done"}"#)
        #expect(legacy.at == nil && legacy.toolKind == nil && legacy.artifacts == nil)
        let old = try decode(DailyChatPage.self, #"""
        {"chatId":"old","snapshotVersion":1,"snapshot":{"agent":"codex","status":"idle",
          "events":[{"id":"a","kind":"assistant","text":"ok"}],
          "prompt":{"id":"p","kind":"permission","title":"Check","options":[]}}}
        """#)
        #expect(old.snapshot.plan == nil && old.snapshot.prompt?.interaction == nil)
        let page = try decode(DailyChatPage.self, #"""
        {
          "chatId":"d","snapshotVersion":5,"snapshot":{
            "agent":"codex","status":"waiting","pendingPromptCount":2,
            "activeTurn":{"id":"t","userEventId":"u","startedAt":12.5,"waitingSince":15,"waitedMs":1},
            "lastTurn":{"status":"done","endedAt":"2026-10-20T12:00:00Z"},
            "plan":[{"title":"Check","status":"in_progress"}],
            "turnDiff":{"turnId":"t","revision":2,"unifiedDiff":"+x","updatedAt":"now","partial":true},
            "recovery":{"kind":"failed","text":"Oops","action":"retry"},
            "queuedMessages":[{"id":"q","text":"Next","imageCount":0,"attachmentCount":1,"target":{"agent":"claude"},"createdAt":"now"}],
            "queuePaused":true,"queuePauseReason":"error","supportsSteer":true,
            "prompt":{"id":"p","kind":"permission","title":"Proceed?","toolCallId":"c","options":[],
              "interaction":{"kind":"handoff","id":"p","revision":1,"title":"Open","target":"terminal","reason":"Terminal",
                 "source":{"agent":"codex","transport":"terminal"}}},
            "events":[{"id":"t1","kind":"tool","text":"{}","name":"exec","callID":"c","turnId":"t","at":"now",
               "startedAt":13,"endedAt":14,"toolKind":"execute","toolStatus":"completed",
               "artifacts":[{"id":"a","revision":"2","title":"Text","mimeType":"text/plain","kind":"text","userFacing":true}],
               "approvalReceipt":{"title":"Go?","answer":"Yes","scope":"once","effect":"allow","toolCallId":"c"}}]
          }
        }
        """#)
        let snapshot = page.snapshot
        #expect(snapshot.pendingPromptCount == 2 && snapshot.activeTurn?.startedAt == 12.5)
        #expect(snapshot.lastTurn?.status == "done" && snapshot.recovery?.action == "retry")
        #expect(snapshot.plan?.first?.status == "in_progress" && snapshot.turnDiff?.partial == true)
        #expect(snapshot.queuedMessages?.first?.target?.agent == "claude")
        #expect(snapshot.queuePaused == true && snapshot.queuePauseReason == "error" && snapshot.supportsSteer == true)
        #expect(snapshot.prompt?.interaction?.kind == "handoff" && snapshot.prompt?.toolCallId == "c")
        let rows = ChatRowsEngine.projectChatRows(events: snapshot.events.map(ChatRowEvent.init), status: snapshot.status,
                                                  activeTurn: snapshot.activeTurn)
        #expect(rows.map(\.id) == ["process:t", "artifact:a"])
        guard case .process(let process) = rows[0], case .tool(let item) = process.items[0] else { throw MacError.invalidResponse }
        #expect(item.event.at == "now" && item.event.startedAt == 13 && item.event.endedAt == 14)
        #expect(item.approvalReceipt?.effect == .allow && item.event.toolStatus == "completed")
        #expect(try JSONDecoder().decode(DailyChatPage.self, from: JSONEncoder().encode(page)) == page)
    }

    private func page(_ events: [JSONValue], cursor: String = "a") -> JSONValue {
        ["available": true, "identity": "log", "cursor": .string(cursor), "events": .array(events)]
    }

    private let tool: JSONValue = [
        "id": "tool", "kind": "tool", "name": "view_file", "text": #"{"Path":"/repo/x.swift"}"#,
        "callID": "call", "turnId": "t", "toolStatus": "running", "toolKind": "read", "startedAt": 50,
        "artifacts": [["id": "a", "kind": "text", "revision": "1", "mimeType": "text/plain", "title": "Doc"]],
    ]
    private let receipt: JSONValue = [
        "id": "receipt", "kind": "notice", "turnId": "t",
        "approvalReceipt": ["toolCallId": "call", "title": "Read", "answer": "Yes", "scope": "session", "effect": "allow"],
    ]
    private let result: JSONValue = [
        "id": "out", "kind": "result", "text": "bad", "callID": "call", "failed": true, "endedAt": 70, "at": "now",
    ]

    @Test func transcriptCombinesForwardUpdatesAndKeepsOriginalRowAnchors() throws {
        var log = AgentTranscript()
        let thinking: JSONValue = ["id": "h", "kind": "thinking", "text": "Plan", "at": "then"]
        try log.apply(page([thinking, tool]))
        let forward = try #require(log.prepareForward(page([receipt, result], cursor: "b"), preservingHistory: false))
        #expect(forward.appended.isEmpty && forward.updates.count == 1)
        try log.applyForward(forward)
        #expect(log.entries.map(\.kind) == ["thinking", "tool"])
        let entry = log.entries[1]
        #expect(entry.approvalReceipt?.scope == .session && entry.receiptId == "receipt")
        #expect(entry.endedAt == 70 && entry.toolStatus == "failed" && entry.failed && entry.result == "bad")
        #expect(entry.previewFilePath == "/repo/x.swift" && entry.artifacts?.first?.title == "Doc")
        #expect(try JSONDecoder().decode(AgentTranscriptEntry.self, from: JSONEncoder().encode(entry)) == entry)
        let rows = ChatRowsEngine.projectChatRows(events: log.entries.map(ChatRowEvent.init))
        let keys = ChatRowsEngine.buildEventToRowKeyMap(rows: rows)
        #expect(keys["out"] == "process:h" && keys["receipt"] == "process:h")
        guard case .process(let process) = rows.first, case .tool(let call) = process.items.last else { throw MacError.invalidResponse }
        #expect(call.result?.text == "bad" && call.result?.at == "now" && call.approvalReceipt?.answer == "Yes")
        var samePage = AgentTranscript()
        try samePage.apply(page([thinking, tool, result, receipt]))
        #expect(samePage.entries == log.entries)
    }

    @Test func olderPagesPairAtTheSeamAndNeverAcrossUserOrTurnBoundaries() throws {
        var log = AgentTranscript()
        try log.apply(["available": true, "identity": "log", "mode": "tail", "beforeOffset": 50,
                       "cursor": "live", "events": [receipt, result]])
        try log.apply(["available": true, "identity": "log", "mode": "older", "beforeOffset": 0, "events": [tool]])
        #expect(log.entries.count == 1 && log.entries.first?.approvalReceipt?.answer == "Yes")
        #expect(log.entries.first?.toolStatus == "failed" && log.cursor == "live")
        try log.apply(page([["id": "u", "kind": "user", "text": "Next"]]))
        try log.apply(page([["id": "foreign", "kind": "result", "callID": "call"]]))
        #expect(log.entries.last?.id == "foreign")
        var separate = AgentTranscript()
        try separate.apply(page([tool, ["id": "r", "kind": "result", "turnId": "another", "callID": "call"]]))
        #expect(separate.entries.count == 2 && separate.entries.first?.result == nil)
        try separate.apply(page([["id": "done", "kind": "result", "callID": "call", "at": "1970-01-01T00:00:01Z"]]))
        #expect(separate.entries.first?.toolStatus == "completed" && separate.entries.first?.endedAt == 1000)
    }
}

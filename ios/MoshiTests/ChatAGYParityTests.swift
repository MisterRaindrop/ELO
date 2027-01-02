import MoshiCore
import SwiftUI
import XCTest
@testable import Moshi

@MainActor final class ChatAGYParityTests: XCTestCase {
    func testExpandedToolFitsItsContentsIndependentlyOfThePreviousCellHeight() {
        func measuredHeight(output: String, proposal: CGFloat?) -> CGFloat {
            let tool = ChatToolRow(event: .init(id: "shell", kind: "tool", text: "git status --short", name: "exec"),
                                   result: .init(id: "out", kind: "result", text: output))
            let row = ChatRowsEngine.projectTurnProcess(id: "process:user", items: [.tool(tool)])
            let disclosures = ChatDisclosureStore()
            disclosures.set(row.id, open: true)
            disclosures.set(tool.event.id, open: true)
            let renderer = ImageRenderer(content: ChatProcessRowView(row: row, disclosures: disclosures))
            renderer.proposedSize = .init(width: 374, height: proposal)
            var height: CGFloat = 0
            renderer.render { size, _ in height = size.height }
            return height
        }

        let short = measuredHeight(output: "ok", proposal: nil)
        XCTAssertGreaterThan(short, 100)
        XCTAssertLessThan(short, 280)
        XCTAssertEqual(measuredHeight(output: "ok", proposal: 60), short, accuracy: 1)
        XCTAssertEqual(measuredHeight(output: "ok", proposal: 520), short, accuracy: 1)
        let long = String(repeating: "line\n", count: 100)
        let capped = measuredHeight(output: long, proposal: 60)
        XCTAssertGreaterThan(capped, 280)
        XCTAssertLessThan(capped, short + 280)
        XCTAssertEqual(measuredHeight(output: long + long, proposal: 700), capped, accuracy: 1)
    }

    func testDailyProcessArtifactAndTurnMetadataStayInSync() throws {
        let cache = DailyChatPresentationCache()
        let artifact = ChatArtifactModel(id: "plan", revision: "1", title: "Plan", path: "/plan.md",
                                         mimeType: "text/markdown", kind: "markdown", requestFeedback: true)
        let history: [DailyChatEvent] = [
            .init(id: "one", kind: "user", text: "Inspect", at: "2026-04-30T14:05:00Z"),
            .init(id: "thought", kind: "thinking", text: "Search"),
            .init(id: "read", kind: "tool", text: #"{"path":"/work/a"}"#, name: "Read", callID: "tool"),
            .init(id: "out", kind: "result", text: "ok", callID: "tool"),
            .init(id: "partial", kind: "assistant", text: "Found a file"),
            .init(id: "done", kind: "assistant", text: "Complete", artifacts: [artifact]),
            .init(id: "two", kind: "user", text: "Continue")
        ]
        cache.update(events: history, status: "working", activeTurn: .init(id: "t2", userEventId: "two", startedAt: 10),
                     cwd: "/work", modelFallback: "model", language: .en)
        XCTAssertEqual(cache.rows.map(\.id), ["one", "process:one", "partial", "done", "artifact:plan", "two", "process:two"])
        guard case .process(let process) = cache.block(for: "process:one"),
              case .process(let placeholder) = cache.block(for: "process:two"),
              case .artifact(_, let eventID, let card) = cache.block(for: "artifact:plan") else { return XCTFail() }
        XCTAssertEqual(eventID, "done")
        XCTAssertEqual(card, artifact)
        XCTAssertEqual(process.thinkingCount, 1)
        XCTAssertEqual(process.toolCount, 1)
        XCTAssertEqual(cache.eventToRowKey["out"], process.id)
        XCTAssertEqual(cache.turnByRow[process.id], 0)
        XCTAssertEqual(cache.turnByRow[placeholder.id], 1)
        XCTAssertTrue(placeholder.placeholder && placeholder.running)
        XCTAssertEqual(placeholder.startedAt, 10)
        XCTAssertEqual(cache.turns.map(\.anchorRowKey), ["one", "two"])
        XCTAssertEqual(cache.turns.first?.assistantSummary, "Complete")
        XCTAssertEqual(cache.turns.last?.state, "working")
        XCTAssertEqual(cache.turnEndRowKeys, ["done"])
        XCTAssertNil(cache.rows[2].accessory)
        XCTAssertEqual(cache.rows[3].proseText, "Complete")
        XCTAssertEqual(cache.rows[3].accessory, .turnEnd(id: "done", at: nil, language: .en, model: "model"))
        cache.disclosures.set(process.id, open: true)
        let updated = history + [DailyChatEvent(id: "reply", kind: "assistant", text: "Finished")]
        cache.update(events: updated, status: "waiting")
        XCTAssertTrue(cache.disclosures[process.id])
        XCTAssertNil(cache.rows.last?.accessory)
        cache.update(events: updated, status: "idle")
        XCTAssertEqual(cache.turnEndRowKeys, ["done", "reply"])
        XCTAssertNotNil(cache.rows.last?.accessory)
        XCTAssertFalse(DailyChatPresentationCache().disclosures[process.id])
    }

    func testDailyHistoryRemapsDisclosuresAndRetainsImageOnlyAndActivityRows() {
        let cache = DailyChatPresentationCache()
        let tool = DailyChatEvent(id: "step", kind: "tool", text: "ls", name: "exec")
        cache.update(events: [tool], status: "working")
        cache.disclosures.set("process:step", open: true)
        let user = DailyChatEvent(id: "photo", kind: "user", text: "")
        let activity = DailyChatEvent(id: "activity", kind: "assistant", text: "", turnActivity: ["partial":true])
        cache.update(events: [user, tool, activity], status: "idle", images: [
            "photo": [.init(name: "a", mimeType: "image/png", data: "YQ==")]
        ], language: .en)
        XCTAssertEqual(cache.turns.first?.userSummary, "Image")
        XCTAssertTrue(cache.imageOnly.contains("photo"))
        XCTAssertEqual(cache.remapped["process:step"], "process:photo")
        XCTAssertTrue(cache.disclosures["process:photo"])
        guard case .notice(let event) = cache.block(for: "activity") else { return XCTFail() }
        XCTAssertEqual(event.turnActivity, activity.turnActivity)
    }

    func testDailyTypedAnswerUsesOuterPromptIDAndPreservesV1Fields() throws {
        let field = ChatQuestionModel(id: "q", question: "Choose", options: [.init(id: "a", label: "A")],
                                      selection: "multiple", allowOther: true)
        let rich = ChatInteractionModel.question(.init(id: "inner", source: .init(agent: "codex", transport: "sdk"),
                                                       title: "Choose", questions: [field]))
        let prompt = DailyChatPrompt(id: "outer", kind: "question", title: "Legacy", interaction: rich)
        XCTAssertEqual(ChatInteractionNormalizer.normalize(dailyPrompt: prompt, agent: "codex"), rich)
        let answer = ChatInteractionSubmission(interaction: rich, structured: .question(answers: [
            .init(questionId: "q", optionIds: ["a"], otherText: "Other")
        ]))
        let request = try XCTUnwrap(answer.dailyRequest(chatID: "chat", prompt: prompt, agent: "codex"))
        XCTAssertEqual(request.command, "daily-chat:answer")
        XCTAssertFalse(request.needsApproval)
        XCTAssertEqual(request.input["promptId"], "outer")
        XCTAssertEqual(request.input["chatId"], "chat")
        XCTAssertEqual(request.input["answer"]["optionIds"], ["a"])
        XCTAssertEqual(request.input["answer"]["text"], "Other")
        XCTAssertEqual(request.input["answer"]["structured"], answer.structured.toJSONValue())
        let unknown = ChatInteractionSubmission(interaction: rich, structured: .question(answers: [
            .init(questionId: "q", optionIds: ["expired"])
        ]))
        XCTAssertNil(unknown.dailyRequest(chatID: "chat", prompt: prompt, agent: "codex"))
        let legacy = DailyChatPrompt(id: "permission", kind: "permission", title: "Allow?",
                                     options: [.init(id: "allow", label: "Allow"), .init(id: "deny", label: "Deny")])
        XCTAssertNil(answer.dailyRequest(chatID: "chat", prompt: legacy, agent: "codex"))
        let permission = ChatInteractionNormalizer.normalize(dailyPrompt: legacy, agent: "codex")
        for decision in ["allow", "deny"] {
            let submission = ChatInteractionSubmission(interaction: permission, structured: .permission(decisionId: decision))
            let payload = try XCTUnwrap(submission.dailyRequest(chatID: "chat", prompt: legacy, agent: "codex"))
            XCTAssertEqual(payload.needsApproval, decision == "allow")
            XCTAssertEqual(payload.input["answer"]["optionIds"], .array([.string(decision)]))
            XCTAssertEqual(payload.input["answer"]["structured"]["decisionId"], .string(decision))
        }
    }

    func testTurnPreviewHugsItsContentAndClampsInAShortViewport() throws {
        let turns = ChatRowsEngine.deriveChatTurns(events: [
            .init(id: "user", kind: "user", text: "怎样让消息更易读？", at: "2026-04-30T14:05:00Z"),
            .init(id: "answer", kind: "assistant", text: "调整段落和列表的留白，让正文、标题和引用的层级更清晰。")
        ], eventToRowKey: ["user": "user"])
        let turn = try XCTUnwrap(turns.first)
        func measure(viewport: CGFloat, proposal: CGFloat?) -> CGFloat {
            let card = ChatTurnRailPreviewCard(turn: turn, turnCount: 4, viewportHeight: viewport)
                .frame(width: 268).dynamicTypeSize(.large)
            let renderer = ImageRenderer(content: card)
            renderer.proposedSize = .init(width: 268, height: proposal)
            var height: CGFloat = 0
            renderer.render { size, _ in height = size.height }
            return height
        }

        let natural = measure(viewport: 650, proposal: nil)
        XCTAssertGreaterThan(natural, 70)
        XCTAssertLessThan(natural, 150)
        XCTAssertEqual(measure(viewport: 650, proposal: 650), natural, accuracy: 0.5)
        XCTAssertEqual(measure(viewport: 60, proposal: 60), 44, accuracy: 0.5)
    }

    func testRailClampsAtBothEdgesAndBoundsItsPreview() {
        XCTAssertNil(ChatTurnRailGeometry(count: 0, viewport: 0, center: 0).index(at: 0))
        let head = ChatTurnRailGeometry(count: 1000, viewport: 304, center: -10)
        XCTAssertEqual(head.range, 0..<20)
        XCTAssertEqual(head.index(at: -40), 0)
        XCTAssertEqual(head.index(at: 12), 1)
        XCTAssertEqual(head.index(at: 500), 19)
        let end = ChatTurnRailGeometry(count: 1000, viewport: 304, center: 1010)
        XCTAssertEqual(end.range, 980..<1000)
        XCTAssertEqual(end.index(at: end.height), 999)
        XCTAssertEqual(end.previewY(index: 999, viewport: 304, cardHeight: 120), 238)
        XCTAssertEqual(head.previewY(index: 0, viewport: 60, cardHeight: 120), 30)
    }

    func testReserveShrinksAsReplyGrowsAndKeyboardOpens() {
        XCTAssertEqual(ChatLatestTurnLayout.reserve(viewport: 800, tail: 90), 460)
        XCTAssertEqual(ChatLatestTurnLayout.reserve(viewport: 800, tail: 490), 60)
        XCTAssertEqual(ChatLatestTurnLayout.reserve(viewport: 800, tail: 990), 0)
        XCTAssertEqual(ChatLatestTurnLayout.reserve(viewport: 160, tail: 90), 0)
        XCTAssertEqual(ChatLatestTurnLayout.reserve(viewport: -10, tail: 0), 0)
    }

    func testChatPaletteIsIndependentOfTerminalAppearance() {
        let dark = Palette(dark: true, terminalDark: false)
        let light = Palette(dark: false, terminalDark: true)
        XCTAssertEqual(dark.chatCanvas, Color(hex: 0x08080A))
        XCTAssertEqual(light.chatCanvas, Color(hex: 0xFFFFFF))
        XCTAssertEqual(dark.chatBubbleFill, Color(hex: 0x131317))
        XCTAssertEqual(light.chatBubbleFill, Color(hex: 0xF4F4F6))
        XCTAssertEqual(dark.chatFloatFill, Color(hex: 0x1D1D21))
        XCTAssertEqual(light.chatComposerFrame, Color(hex: 0xF7F7F9))
        XCTAssertEqual(dark.chatComposerFrame, Color(hex: 0x0D0D11))
        XCTAssertEqual(dark.chatComposerFill, Color(hex: 0x15151A))
        XCTAssertEqual(light.chatAccentBlue, Color(hex: 0x3E63D8))
        XCTAssertEqual(dark.chatBubbleRing, Color.white.opacity(0.075))
        XCTAssertEqual(light.chatComposerOuterRing, Color.black.opacity(0.045))
    }
}

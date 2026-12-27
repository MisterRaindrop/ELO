import MoshiCore
import Testing

struct ApprovalChoicesTests {
    @Test func preservesHostQuestionsAndFiltersAdditionalApprovalOptions() {
        let questions: [JSONValue] = [["question": "Which file?", "options": [["label": "App.swift"], ["label": "AppTests.swift"]]]]
        let options: [JSONValue] = [
            ["id": "1", "label": "Yes", "deny": false],
            ["id": "2", "label": "Always allow", "deny": false],
            ["id": "3", "label": "No", "deny": true],
        ]
        let approval: JSONValue = ["questions": .array(questions), "options": .array(options), "canAnswer": true]
        let parsed = ApprovalChoices(approval)
        #expect(parsed.questions == questions)
        #expect(parsed.options == options)
        #expect(parsed.extraOptions == [options[1]])
        #expect(ApprovalChoices.answerable(approval))
        #expect(ApprovalChoices(["questions": .array(questions), "canAnswer": false]).isAnswerable)
        #expect(ApprovalChoices(["options": .array(options), "canAnswer": false]).extraOptions.isEmpty)
    }

    @Test func normalizesStructuredTerminalQuestionWithoutChangingOptionIDs() {
        let parsed = ApprovalChoices([
            "open": true, "kind": "question", "title": "Which tasks?", "multiple": true,
            "options": [["id": "3", "label": "Build", "selected": true], ["id": "4", "label": "Test"]],
        ])
        #expect(parsed.questions.count == 1)
        #expect(parsed.questions.first?["question"].string == "Which tasks?")
        #expect(parsed.questions.first?["multiSelect"].bool == true)
        #expect(parsed.options.first?["id"].string == "3")
        #expect(parsed.options.first?["selected"].bool == true)
        #expect(parsed.isAnswerable)
        #expect(parsed.extraOptions.isEmpty)
    }

    @Test func parsesNumberedTerminalAndTranscriptPrompts() throws {
        let raw = "要处理哪些模块（可多选）？\r\n\u{001B}[36m❯ 1. [✔] 前端\u{001B}[0m\r\n  2. [ ] 后端\r\nEnter to select"
        let menu = try #require(ApprovalChoices.numberedPrompt(raw))
        #expect(menu.title == "要处理哪些模块（可多选）？")
        #expect(menu.multiSelect)
        #expect(menu.options.map(\.id) == ["1", "2"])
        #expect(menu.options.map(\.label) == ["前端", "后端"])
        #expect(menu.options.map(\.highlighted) == [true, false])
        #expect(menu.options.map(\.checked) == [true, false])

        let approval = try #require(ApprovalChoices.numberedPrompt("Do you want to proceed?\n❯ 1. Yes\n  2. No"))
        #expect(approval.options.map(\.label) == ["Yes", "No"])
        #expect(!approval.multiSelect)

        let assistant = AgentTranscriptEntry(["id": "a", "kind": "assistant", "text": "请选择：\n**1.** Swift\n2、Rust"])
        #expect(ApprovalChoices.questions(in: assistant).first?["options"].array.map { $0["label"].string } == ["Swift", "Rust"])
        let tool = AgentTranscriptEntry(["id": "t", "kind": "tool", "name": "AskUserQuestion",
                                         "text": #"{"questions":[{"question":"Which?","options":[{"label":"One"},{"label":"Two"}]}]}"#])
        #expect(ApprovalChoices.questions(in: tool).first?["question"].string == "Which?")

        let agyTool = AgentTranscriptEntry(["id": "t2", "kind": "tool", "name": "ask_question",
                                            "text": #"{"questions":[{"question":"哪个页面？","is_multi_select":true,"options":["Session Chat","Daily Chat"]}]}"#])
        let agyQuestions = ApprovalChoices.questions(in: agyTool)
        #expect(agyQuestions.count == 1)
        #expect(agyQuestions[0]["question"].string == "哪个页面？")
        #expect(agyQuestions[0]["multiSelect"].bool == true)
        #expect(agyQuestions[0]["options"].array.map { $0["label"].string } == ["Session Chat", "Daily Chat"])
        #expect(!ApprovalChoices.answerable(["open": true, "kind": "question", "id": "pending-tool:t2", "canAnswer": false, "questions": .array(agyQuestions)]))
    }

    @Test func ignoresNumberedListsAndKeepsHostAnswerabilityIndependentOfText() {
        #expect(ApprovalChoices.numberedPrompt("What changed?\n1. Source files\n2. Tests") == nil)
        #expect(ApprovalChoices.numberedPrompt("```text\nPlease choose:\n1. A\n2. B\n```\nDone.") == nil)
        #expect(ApprovalChoices.numberedPrompt("> Please choose:\n> 1. A\n> 2. B") == nil)
        #expect(ApprovalChoices.numberedPrompt("The `choose` helper accepts:\n1. A\n2. B") == nil)
        #expect(ApprovalChoices.numberedPrompt("Please choose:\n1. A\n3. C") == nil)
        #expect(ApprovalChoices.numberedPrompt("Please choose:\n1. A\n2. A") == nil)
        #expect(!ApprovalChoices.answerable(["prompt": "Please choose:\n1. A\n2. B", "canAnswer": false]))
        let user = AgentTranscriptEntry(["id": "u", "kind": "user", "text": "请选择：\n1. A\n2. B"])
        #expect(ApprovalChoices.questions(in: user).isEmpty)
    }

    @Test func singleChoiceReplacesSelectionAndMultipleChoiceTogglesLabels() {
        var picks = QuestionPicks(count: 2)
        picks.toggle(0, "A", multiple: false)
        picks.toggle(0, "B", multiple: false)
        picks.toggle(1, "C", multiple: true)
        picks.toggle(1, "D", multiple: true)
        #expect(picks.complete)
        #expect(picks.picks == [["B"], ["C", "D"]])
        picks.toggle(1, "C", multiple: true)
        picks.toggle(1, "D", multiple: true)
        picks.toggle(3, "E", multiple: false)
        #expect(picks.has(0, "B"))
        #expect(!picks.has(-1, "C"))
        #expect(!picks.complete)
        #expect(QuestionPicks.answersOnTap([["multiSelect": false]]))
        #expect(!QuestionPicks.answersOnTap([["multiSelect": true]]))
    }
}

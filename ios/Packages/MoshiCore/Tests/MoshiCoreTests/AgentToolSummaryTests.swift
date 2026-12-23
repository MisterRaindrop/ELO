import Foundation
import Testing
@testable import MoshiCore

struct AgentToolSummaryTests {
    @Test func commandsFromClaudeAndCodexShowTheScriptThatRan() {
        #expect(AgentToolSummary(name: "Bash", input: #"{"command":"swift test","description":"run"}"#).detail == "swift test")
        let codex = AgentToolSummary(name: "shell", input: #"{"command":["bash","-lc","git status --short"],"workdir":"/repo"}"#)
        #expect(codex.kind == .command); #expect(codex.detail == "git status --short")
        #expect(AgentToolSummary(name: "exec_command", input: #"{"cmd":"ls -la"}"#).detail == "ls -la")
        #expect(AgentToolSummary(name: "shell", input: #"{"command":["rg","-n","todo"]}"#).detail == "rg -n todo")
    }
    @Test func claudeChoiceQuestionsReadAsTheQuestionAndNumberedOptions() {
        let ask = AgentToolSummary(name: "AskUserQuestion", input: #"{"questions":[{"question":"先做哪个？","header":"顺序","options":[{"label":"先修登录"},{"label":"先补测试"}]},{"question":"要推送吗？","options":[{"label":"推"},{"label":"不推"}]}]}"#)
        #expect(ask.detail == "先做哪个？\n1. 先修登录\n2. 先补测试\n\n要推送吗？\n1. 推\n2. 不推")
        #expect(AgentToolSummary(name: "AskUserQuestion", input: "not json").detail == "not json")
    }
    @Test func editsBecomeCountedDiffLines() {
        let edit = AgentToolSummary(name: "Edit", input: #"{"file_path":"/a.swift","old_string":"let a = 1","new_string":"let a = 2\nlet b = 3"}"#)
        #expect(edit.kind == .edit); #expect(edit.detail == "/a.swift")
        #expect(edit.removed == 1); #expect(edit.added == 2)
        let write = AgentToolSummary(name: "Write", input: #"{"file_path":"/b.md","content":"x\ny"}"#)
        #expect(write.added == 2); #expect(write.removed == 0)
        let multi = AgentToolSummary(name: "MultiEdit", input: #"{"file_path":"/c","edits":[{"old_string":"a","new_string":"b"},{"old_string":"c","new_string":"d"}]}"#)
        #expect(multi.added == 2); #expect(multi.removed == 2)
    }
    @Test func codexPatchesListEveryFileAndSkipEnvelopeLines() {
        let patch = "*** Begin Patch\n*** Update File: a.txt\n@@\n context\n-old\n+new\n*** Add File: b.txt\n+hello\n*** End Patch"
        let summary = AgentToolSummary(name: "apply_patch", input: patch)
        #expect(summary.kind == .edit); #expect(summary.detail == "2 个文件")
        #expect(summary.added == 2); #expect(summary.removed == 1)
        #expect(summary.diff.filter { $0.kind == .file }.map(\.text) == ["a.txt", "b.txt"])
        #expect(AgentToolSummary(name: "apply_patch", input: #"{"input":"*** Begin Patch\n*** Update File: z\n+1\n*** End Patch"}"#).detail == "z")
    }
    @Test func largeDiffsAreBoundedAndUnknownToolsKeepRawInput() {
        let content = (0..<1_000).map(String.init).joined(separator: "\n")
        let big = AgentToolSummary(name: "Write", input: String(data: try! JSONEncoder().encode(["file_path": "/f", "content": content]), encoding: .utf8)!)
        #expect(big.diff.count == AgentToolSummary.diffLimit); #expect(big.diffTruncated); #expect(big.added == 1_000)
        #expect(AgentToolSummary(name: "Read", input: #"{"file_path":"/r"}"#).detail == "/r")
        #expect(AgentToolSummary(name: "Grep", input: #"{"pattern":"TODO"}"#).kind == .search)
        let unknown = AgentToolSummary(name: "mcp__x", input: "not json")
        #expect(unknown.kind == .other); #expect(unknown.detail == "not json")
    }

    @Test func toolPreviewPathUsesTheSameStructuredInputAsTheSummary() {
        let input = #"{"file_path":"/repo/数据 report.swift"}"#
        let read = AgentToolSummary(name: "Read", input: input)
        #expect(read.previewFilePath == "/repo/数据 report.swift")
        #expect(AgentToolSummary(name: "Read", input: input) == read)
        #expect(AgentToolSummary(name: "Grep", input: input).previewFilePath == nil)
        #expect(AgentToolSummary(name: "Read", input: #"{"file_path":"/repo/data.bin","path":"/repo/main.swift"}"#).previewFilePath == nil)
        #expect(AgentToolSummary(name: "Read", input: "Read /repo/main.swift").previewFilePath == "/repo/main.swift")
    }
    @Test func editToolsWithACommandFieldAndShellRunPatchesBecomeDiffs() {
        let edit = AgentToolSummary(name: "str_replace_based_edit_tool", input: #"{"command":"str_replace","path":"a.swift","old_str":"x","new_str":"y"}"#)
        #expect(edit.kind == .edit)
        #expect(edit.detail == "a.swift")
        #expect(edit.added == 1 && edit.removed == 1)
        let patch = AgentToolSummary(name: "shell", input: #"{"command":["apply_patch","*** Begin Patch\n*** Update File: b.swift\n-old\n+new\n*** End Patch"]}"#)
        #expect(patch.kind == .edit)
        #expect(patch.detail == "b.swift")
        #expect(patch.added == 1 && patch.removed == 1)
        #expect(AgentToolSummary(name: "custom", input: #"{"command":"make test"}"#).kind == .command)
    }
}

struct AgentPlanTests {
    @Test func claudeTodosAndCodexPlansBecomeOneChecklist() throws {
        let claude = try #require(AgentPlan(name: "TodoWrite", input: #"{"todos":[{"content":"定位失败用例","status":"completed","activeForm":"x"},{"content":"修正期望输出","status":"in_progress"},{"content":"推送","status":"pending"}]}"#))
        #expect(claude.items.map(\.status) == [.done, .active, .pending]); #expect(claude.doneCount == 1)
        let codex = try #require(AgentPlan(name: "update_plan", input: #"{"plan":[{"step":"Run tests","status":"completed"},{"step":"  ","status":"pending"}]}"#))
        #expect(codex.items == [AgentPlan.Item(text: "Run tests", status: .done)])
    }
    @Test func otherToolsAndEmptyPlansAreNotPlans() {
        #expect(AgentPlan(name: "Bash", input: #"{"todos":[{"content":"a","status":"pending"}]}"#) == nil)
        #expect(AgentPlan(name: "TodoWrite", input: #"{"todos":[]}"#) == nil)
        #expect(AgentPlan(name: "TodoWrite", input: "not json") == nil)
    }
}

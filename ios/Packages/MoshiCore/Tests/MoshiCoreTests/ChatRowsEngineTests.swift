import Foundation
import Testing
@testable import MoshiCore

struct ChatRowsEngineTests {
    private typealias Engine = ChatRowsEngine
    private let user = ChatRowEvent(id: "u", kind: "user", text: "Fix it", turnId: "turn")
    private let turn = ChatActiveTurnModel(id: "turn", userEventId: "u", startedAt: 100)
    private let thought = ChatRowEvent(id: "h", kind: "thinking", text: "Plan", startedAt: 110, endedAt: 120)
    private let tool = ChatRowEvent(id: "t", kind: "tool", text: #"{"Path":"/repo/a.swift"}"#,
                                    name: "view_file", callID: "c", turnId: "turn", startedAt: 125)

    private func process(_ rows: [ChatDisplayRow], at index: Int = 0) throws -> ChatProcessRow {
        let row = try #require(rows.dropFirst(index).first)
        guard case .process(let process) = row else { throw MacError.invalidResponse }
        return process
    }

    @Test func shellWrappersAndWorkspaceBoundaries() {
        #expect(Engine.shortenPathForDisplay("  /repo/src/test ", cwd: "/repo///") == "src/test")
        #expect(Engine.shortenPathForDisplay("/repo", cwd: "/repo/") == ".")
        #expect(Engine.shortenPathForDisplay("/repo-old/test", cwd: "/repo") == "/repo-old/test")
        #expect(Engine.shortenPathForDisplay("/Users/me/src", cwd: nil) == "/Users/me/src")
        #expect(Engine.unwrapShellCommand(#"/bin/zsh -lc 'cd "/my repo" && cat /my repo/a'"#, cwd: "/my repo/") == "cat a")
        #expect(Engine.unwrapShellCommand(#"bash -c "cd /other && pwd""#, cwd: "/repo") == "cd /other && pwd")
        #expect(Engine.unwrapShellCommand("/usr/local/bin/dash -c 'true'") == "true")
        #expect(Engine.unwrapShellCommand("sh -lc 'unfinished") == "sh -lc 'unfinished")
    }

    @Test func commandAliasesAndExpandedInput() {
        let argv = #"{"cmd":["/bin/bash","-lc","cd /repo && ls /repo/src"]}"#
        for name in ["exec", "shell", "exec_command", "local_shell", "execute", "commandExecution", "run_command", "终端"] {
            #expect(Engine.toolCategory(name: name) == .ran)
            let value = Engine.toolSummary(name: name, input: argv, zh: false, cwd: "/repo")
            #expect(value.verb == "Ran" && value.target == "ls src")
            #expect(Engine.toolInputText(name: name, input: argv) == "cd /repo && ls /repo/src")
        }
        let cmd = #"{"CommandLine":"git status"}"#
        for name in ["exec", "commandexecution", "execute", "run_command", "write_stdin", "BashOutput"] {
            let summary = AgentToolSummary(name: name, input: cmd)
            #expect(summary.kind == .command && summary.detail == "git status")
        }
        #expect(Engine.toolSummary(name: "exec", input: "swift test", zh: true).target == "swift test")
        #expect(Engine.toolSummary(name: "write_stdin", input: #"{"chars":"q"}"#, zh: true).target == "q")
        #expect(Engine.toolInputText(name: "apply_patch", input: #"{"input":"*** Begin Patch"}"#) == "*** Begin Patch")
        #expect(Engine.toolInputText(name: "Read", input: #"{"file_path":"/a"}"#) == "{\n  \"file_path\": \"/a\"\n}")
        #expect(Engine.toolInputText(name: "other", input: #"{"z":[],"a":{"b":"x: y"}}"#)
                == "{\n  \"z\": [],\n  \"a\": {\n    \"b\": \"x: y\"\n  }\n}")
        #expect(Engine.toolInputText(name: "other", input: "untouched") == "untouched")
    }

    @Test func readEditAndPatchFileTargets() throws {
        let input = #"{"TargetFile":"/repo/a.swift","TargetContent":"one","ReplacementContent":"two\nthree","StartLine":3.8}"#
        for name in ["edit_file", "replace_file_content", "multi_replace_file_content", "write_file",
                     "write_to_file", "fileChange", "delete", "move"] {
            let summary = AgentToolSummary(name: name, input: input)
            #expect(summary.kind == .edit && summary.detail == "/repo/a.swift")
            #expect(summary.added == 2 && summary.removed == 1)
            #expect(Engine.toolSummary(name: name, input: input, zh: false, cwd: "/repo").target == "a.swift")
            let target = try #require(Engine.toolFileTarget(name: name, input: input, cwd: "/repo"))
            #expect(target.absolutePath == "/repo/a.swift" && target.displayPath == "a.swift" && target.line == 3)
        }
        let chunk = #"{"TargetFile":"a","ReplacementChunks":[{"TargetContent":"1","ReplacementContent":"2"}]}"#
        #expect(AgentToolSummary(name: "multi_replace_file_content", input: chunk).added == 1)
        for key in ["filePath", "Path", "AbsolutePath"] {
            let input = "{\""+key+"\":\"/repo/数据 file.swift\"}"
            let summary = AgentToolSummary(name: "view_file", input: input)
            #expect(summary.kind == .read && summary.detail == "/repo/数据 file.swift")
            #expect(summary.previewFilePath == summary.detail)
        }
        let patch = "*** Begin Patch\n*** Delete File: z\n*** Update File: /repo/a\n*** Add File: b\n*** Update File: /repo/a"
        #expect(Engine.toolSummary(name: "apply_patch", input: patch, zh: true, cwd: "/repo").target == "z, a, b")
        #expect(Engine.toolFileTarget(name: "apply_patch", input: patch, cwd: "/repo")?.absolutePath == "/repo/a")
        #expect(Engine.toolFileTarget(name: "Write", input: #"{"path":"./x"}"#, cwd: "/repo/")?.absolutePath == "/repo/x")
        #expect(Engine.toolFileTarget(name: "Read", input: #"{"path":"a,b"}"#) == nil)
        #expect(Engine.toolFileTarget(name: "Read", input: #"{"path":"a\nb"}"#) == nil)
        #expect(Engine.toolFileTarget(name: "Bash", input: #"{"path":"/a"}"#) == nil)
    }

    @Test func toolVerbsAndProviderFields() throws {
        for (tool, key) in [("grep_search", "Pattern"), ("find_by_name", "SearchDirectory"), ("find_by_name", "SearchPath"),
                            ("web_search", "Query"), ("search_web", "Query"), ("read_url_content", "Url"), ("fetch", "Url")] {
            let summary = AgentToolSummary(name: tool, input: "{\""+key+"\":\"target\"}")
            #expect(summary.kind == .search && summary.detail == "target")
        }
        let cases = [
            ("Grep", #"{"pattern":"TODO","path":"src"}"#, "搜索", "TODO  src"),
            ("grep_search", #"{"Pattern":"abc","SearchPath":"/repo/src"}"#, "搜索", "abc  src"),
            ("find_by_name", #"{"Query":"main","SearchDirectory":"ios"}"#, "搜索", "main  ios"),
            ("Glob", #"{"pattern":"*.ts"}"#, "查找文件", "*.ts"),
            ("WebFetch", #"{"url":"https://example.com"}"#, "获取", "https://example.com"),
            ("webSearch", #"{"Query":"term"}"#, "搜索网页", "term"),
            ("Agent", #"{"description":"Review"}"#, "子 Agent", "Review"),
            ("TodoWrite", "{}", "更新待办", ""),
            ("update_plan", #"{"explanation":"Test"}"#, "更新计划", "Test"),
            ("AskUserQuestion", #"{"questions":[{"question":"A?"}]}"#, "提问", "A?"),
            ("imageView", #"{"path":"a.png"}"#, "查看图片", "a.png"),
            ("mcp__moshi__screen", "{}", "调用", "moshi · screen"),
            ("mcpToolCall", #"{"server":"db","tool":"list"}"#, "调用", "db · list"),
            ("Other", #"{"query":"term"}"#, "Other", "term"),
        ]
        for (name, input, verb, target) in cases {
            let summary = Engine.toolSummary(name: name, input: input, zh: true, cwd: "/repo")
            #expect(summary.verb == verb && summary.target == target)
        }
        let nested = try JSONEncoder().encode(#"{"path":"/repo/a"}"#)
        #expect(Engine.toolSummary(name: "Read", input: String(decoding: nested, as: UTF8.self), zh: false).target == "/repo/a")
    }

    @Test func literalWrappersDoNotEvaluateScriptsOrRepeatTitles() {
        func summary(_ code: String, name: String = "unknown") -> (verb: String, target: String) {
            Engine.toolSummary(name: name, input: code, zh: false, cwd: "/repo")
        }
        let command = summary("await tools.shell({ command: 'cd /repo && ls /repo/src' })")
        #expect(command.verb == "Ran" && command.target == "ls src")
        #expect(summary(#"tools.run_command({"command":"echo \"hello\""})"#).target == #"echo "hello""#)
        #expect(summary(#"text(await tools.read_file({offset: 1, path: "/repo/a.ts"}))"#).target == "a.ts")
        #expect(summary("tools.apply_patch(`*** Begin Patch\n*** Add File: /repo/new.ts\n*** End Patch`)").target == "new.ts")
        #expect(summary(#"tools.apply_patch({path:"/repo/b.ts"})"#).target == "b.ts")
        #expect(summary(#"{"code":"text(await tools.exec_command({cmd:'make test'}))"}"#, name: "exec").target == "make test")
        let discovery = summary("text(ALL_TOOLS.filter(x=>x.name))")
        #expect(discovery.verb == "Inspect" && discovery.target == "available tools")
        for code in ["await doWork()", "items.map(x => x.name)", "function() { return 1 }", "first();\nsecond();",
                     "tools.exec_command({cmd: getCommand()})", "await tools.shell({cmd:'unfinished",
                     "tools.exec_command({cmd: `echo ${secret}`})"] {
            #expect(summary(code).target.isEmpty)
        }
        let cmd = "find src/shared -maxdepth 4 -type f | head -n 100"
        let duplicate = summary(cmd, name: cmd)
        #expect(duplicate.verb == "Called" && duplicate.target == cmd)
        #expect(summary("", name: cmd).target == cmd)
    }

    @Test func patchOrderAndInlineDiffModelsMatchDesktop() throws {
        let removed = ChatRowEvent(id: "old", kind: "notice", text: "gone")
        let first = ChatRowEvent(id: "a", kind: "assistant", text: "draft")
        let final = ChatRowEvent(id: "a", kind: "assistant", text: "complete")
        let source = [removed, first]
        let patched = Engine.applyRows(events: source, remove: ["old"], prepend: [user], upsert: [tool, final, tool])
        #expect(patched == [user, final, tool] && source == [removed, first])
        #expect(Engine.applyRows(events: source, upsert: [final]) == [removed, final])
        let edit = #"{"TargetFile":"/repo/x","TargetContent":"old","ReplacementContent":"new"}"#
        let diff = try #require(Engine.toolInlineDiff(name: "edit_file", input: edit, cwd: "/repo"))
        #expect(diff.path == "x" && diff.oldText == "old" && diff.newText == "new")
        let patch = "*** Update File: /repo/x\n-old\n+new"
        #expect(Engine.toolInlineDiff(name: "apply_patch", input: patch, cwd: "/repo")?.patch == patch)
        let rows = Engine.projectChatRows(events: [tool, .init(id: "x", kind: "tool", name: "exec"), thought])
        let summary = Engine.summarizeToolRun(try process(rows), zh: false)
        #expect(summary == "2 tool calls · Ran 1 command · Read 1 file")
    }

    @Test func stablePlaceholderAndProcessClock() throws {
        let empty = Engine.projectChatRows(events: [], status: "working", activeTurn: turn)
        #expect(try process(empty).id == "process:turn")
        #expect(Engine.projectChatRows(events: [], status: "waiting", activeTurn: turn).isEmpty)
        #expect(Engine.projectChatRows(events: [user], status: "idle").count == 1)
        let placeholder = try process(Engine.projectChatRows(events: [user], status: "working", activeTurn: turn), at: 1)
        #expect(placeholder.placeholder && placeholder.id == "process:u" && placeholder.startedAt == 100)
        #expect(Engine.summarizeProcessRow(placeholder, zh: true) == "正在处理")
        let thinking = try process(Engine.projectChatRows(events: [user, thought], status: "working", activeTurn: turn), at: 1)
        #expect(thinking.id == placeholder.id && thinking.phase == .thinking)
        let exploring = try process(Engine.projectChatRows(events: [user, thought, tool], status: "working",
                                                            activeTurn: turn, cwd: "/repo"), at: 1)
        #expect(exploring.id == placeholder.id && exploring.phase == .exploring)
        #expect(exploring.activeDetail == "a.swift" && exploring.running && exploring.endedAt == nil)
        #expect(exploring.thinkingCount == 1 && exploring.toolCount == 1)
        let paused = ChatActiveTurnModel(id: "turn", userEventId: "u", startedAt: 100, waitingSince: 200, waitedMs: 35)
        let waiting = try process(Engine.projectChatRows(events: [user], status: "waiting_permission", activeTurn: paused), at: 1)
        #expect(waiting.waiting && !waiting.running && waiting.waitedMs == 35 && waiting.waitingSince == 200)
        #expect(Engine.summarizeProcessRow(waiting, zh: false) == "Waiting for input")
        let other = ChatActiveTurnModel(id: "old", userEventId: "other", startedAt: 0)
        #expect(Engine.projectChatRows(events: [user], status: "working", activeTurn: other).count == 1)
        #expect(try !process(Engine.projectChatRows(events: [tool], status: "working", activeTurn: other)).running)
        #expect(Engine.formatElapsedSeconds(12) == "12s")
        #expect(Engine.formatElapsedSeconds(65) == "1m 05s")
    }

    @Test func forwardPairingKeepsReceiptsAndOrphansInTheRightTurn() throws {
        let result = ChatRowEvent(id: "out", kind: "result", text: "bad", callID: "c", failed: true, endedAt: 155)
        let receipt = ChatApprovalReceiptModel(toolCallId: "c", title: "Read", answer: "Yes", effect: .allow)
        let notice = ChatRowEvent(id: "approved", kind: "notice", approvalReceipt: receipt)
        let rows = Engine.projectChatRows(events: [user, thought, tool, result, notice])
        let row = try process(rows, at: 1)
        #expect(rows.count == 2 && row.items.count == 2)
        #expect(row.startedAt == 110 && row.endedAt == 155)
        #expect(row.failedCount == 1 && row.lastToolFailed)
        guard case .tool(let call) = row.items[1] else { throw MacError.invalidResponse }
        #expect(call.approvalReceipt == receipt && call.receiptId == "approved" && call.result == result)
        let keys = Engine.buildEventToRowKeyMap(rows: rows)
        for id in ["t", "h", "approved", "out", "process:u"] { #expect(keys[id] == "process:u") }
        #expect(Engine.projectChatRows(events: [result, tool]).first == .result(result))
        #expect(Engine.projectChatRows(events: [tool, user, result]).last == .result(result))
        let foreign = ChatRowEvent(id: "foreign", kind: "notice", approvalReceipt: receipt, turnId: "old")
        #expect(Engine.projectChatRows(events: [tool, foreign]).last == .notice(foreign))
        let done = ChatRowEvent(id: "a", kind: "assistant", text: "progress")
        let more = ChatRowEvent(id: "more", kind: "tool", name: "exec", callID: "y")
        let split = Engine.projectChatRows(events: [user, tool, done, result, more], status: "working")
        #expect(split.map(\.id) == ["u", "process:u", "a", "process:a"])
        #expect(try process(split, at: 1).failedCount == 1)
        #expect(try process(split, at: 3).running)
    }

    @Test func explicitLifecycleOverridesPartialOutputAndRecoveryPreservesTotals() throws {
        let running = ChatRowEvent(id: "r", kind: "tool", name: "Read", callID: "x", toolKind: "execute", toolStatus: "running")
        let partial = ChatRowEvent(id: "p", kind: "result", callID: "x", failed: true)
        let active = try process(Engine.projectChatRows(events: [running, partial], status: "working"))
        #expect(active.phase == .running && active.failedCount == 0)
        let failed = ChatRowEvent(id: "f", kind: "tool", name: "Read", toolStatus: "failed")
        let done = ChatRowEvent(id: "d", kind: "tool", name: "Read", toolStatus: "completed")
        let recovered = try process(Engine.projectChatRows(events: [failed, done]))
        #expect(recovered.failedCount == 1 && !recovered.lastToolFailed)
        #expect(Engine.summarizeProcessRow(recovered, zh: false) == "Explored · 2 steps")
        #expect(Engine.summarizeProcessRow(recovered, zh: true, labelOnly: true) == "已探索")
        let wrapping = try process(Engine.projectChatRows(events: [done], status: "working"))
        #expect(Engine.summarizeProcessRow(wrapping, zh: false) == "Wrapping up")
        let last = ChatTurnResultModel(status: "failed", endedAt: "1970-01-01T00:00:03Z")
        let interrupted = try process(Engine.projectChatRows(events: [tool], lastTurn: last))
        #expect(interrupted.interrupted && interrupted.endedAt == 3000)
        #expect(Engine.summarizeProcessRow(interrupted, zh: true) == "已中断")
        let notice = ChatRowEvent(id: "n", kind: "notice")
        let next = ChatRowEvent(id: "again", kind: "tool", turnId: "turn")
        let foreign = ChatRowEvent(id: "other", kind: "tool", turnId: "next")
        let rows = Engine.projectChatRows(events: [tool, notice, next, foreign])
        #expect(rows.map(\.id) == ["process:turn", "n", "process:again", "process:other"])
        for (kind, phase) in [("read", ChatProcessPhase.exploring), ("edit", .editing), ("other", .calling)] {
            #expect(Engine.classifyProcessPhase(.init(id: "x", kind: "tool", name: "exec", toolKind: kind)) == phase)
        }
    }

    @Test func failedPinsStayChronologicalAndHiddenRangesKeepSeparateCounts() throws {
        let items: [ChatProcessItem] = (0..<40).map { index in
            if index == 0 || index == 21 { return .thinking(.init(id: "\(index)", kind: "thinking")) }
            let failure = index < 20 && index % 2 == 1
            let event = ChatRowEvent(id: "\(index)", kind: "tool", toolStatus: failure ? "failed" : "completed")
            return .tool(ChatToolRow(event: event))
        }
        let segments = Engine.buildProcessSegments(items: items)
        let visible = segments.compactMap { segment -> Int? in
            if case .item(_, let index) = segment { return index }
            return nil
        }
        let hidden = segments.compactMap { segment -> ChatCollapsedProcessSegment? in
            if case .collapsed(let gap) = segment { return gap }
            return nil
        }
        // Eight pinned failures with one-item gaps left visible, then the tail.
        #expect(visible == Array(5...19) + Array(28...39))
        #expect(hidden.map(\.key) == ["gap:0", "gap:20"])
        #expect(hidden.map(\.failedCount) == [2, 0])
        #expect(hidden[0].toolCount == 4 && hidden[0].thinkingCount == 1 && hidden[0].endIndex == 5)
        #expect(Engine.formatCollapsedProcessSegment(hidden[0], zh: true) == "前 4 步、1 条思考已折叠")
        #expect(Engine.formatCollapsedProcessSegment(hidden[0], zh: false) == "4 earlier steps, 1 thought collapsed")
        #expect(Engine.formatCollapsedProcessSegment(hidden[1], zh: true) == "中间 7 步、1 条思考已折叠")
        let expanded = Engine.buildProcessSegments(items: items, isExpanded: { $0 == "gap:0" })
        #expect(expanded.count == segments.count + 4)
        #expect(Engine.buildProcessSegments(items: items, showAll: true).count == 40)
        #expect(Engine.buildProcessSegments(items: items, maxPinnedFailed: 0).count == 13)
        #expect(Engine.buildProcessSegments(items: Array(items.prefix(13))).count == 13)
    }

    @Test func artifactCardsUseLastOccurrenceAndKeepToolAnchors() throws {
        func artifact(_ revision: String, facing: Bool) -> ChatArtifactModel {
            .init(id: "plan", revision: revision, title: "Plan", mimeType: "text/plain", kind: "text", userFacing: facing)
        }
        let initial = artifact("10", facing: true), latest = artifact("rev-b", facing: true)
        let tool = ChatRowEvent(id: "t", kind: "tool", callID: "c", artifacts: [initial])
        let output = ChatRowEvent(id: "r", kind: "result", callID: "c")
        let working = Engine.projectChatRows(events: [tool, output], status: "working")
        #expect(working.map(\.id) == ["process:t", "artifact:plan"])
        #expect(Engine.buildEventToRowKeyMap(rows: working)["t"] == "process:t")
        let answer = ChatRowEvent(id: "a", kind: "assistant", text: "Done", artifacts: [latest])
        let rows = Engine.projectChatRows(events: [tool, output, answer])
        #expect(rows.map(\.id) == ["process:t", "a", "artifact:plan"])
        #expect(rows.last == .artifact(id: "artifact:plan", eventId: "a", artifact: latest))
        let hidden = ChatRowEvent(id: "b", kind: "assistant", artifacts: [artifact("private", facing: false)])
        #expect(Engine.projectChatRows(events: [tool, answer, hidden]).map(\.id) == ["process:t", "a"])
        let review = ChatArtifactModel(id: "r", revision: "1", title: "Check", mimeType: "text/plain", kind: "text", requestFeedback: true)
        let card = ChatRowEvent(id: "only", kind: "assistant", artifacts: [review])
        #expect(Engine.buildEventToRowKeyMap(rows: Engine.projectChatRows(events: [card]))["only"] == "artifact:r")
    }

    @Test func turnsIgnoreToolPayloadsAndDeferOnlyTheActiveFooter() throws {
        let events: [ChatRowEvent] = [
            .init(id: "partial", kind: "assistant", text: "partial"),
            .init(id: "u1", kind: "user", text: "# **Check** [this](url)\n```js\nhidden\n```", at: "bad", turnId: "one", startedAt: 0),
            thought, tool,
            .init(id: "a1", kind: "assistant", text: "Earlier"),
            .init(id: "a2", kind: "assistant", text: "## Last `reply`\n{\"unfinished\":"),
            .init(id: "a3", kind: "assistant", text: "Unrelated", turnId: "other"),
            .init(id: "u2", kind: "user", text: String(repeating: "界", count: 50)),
            .init(id: "end", kind: "assistant", text: "Visible"),
            .init(id: "sending", kind: "assistant", text: " ", pending: true),
        ]
        let rows = Engine.projectChatRows(events: events)
        #expect(Engine.computeTurnEndRowKeys(rows: rows, status: "waiting") == ["partial", "a3"])
        #expect(Engine.computeTurnEndRowKeys(rows: rows, status: "idle") == ["partial", "a3", "end"])
        #expect(Engine.latestTurnStartIndex(rows: rows) == rows.firstIndex { $0.id == "u2" })
        let turns = Engine.deriveChatTurns(events: events, eventToRowKey: Engine.buildEventToRowKeyMap(rows: rows),
                                           activeTurnUserEventId: "u1", status: "waiting")
        #expect(turns.map(\.key) == ["u1", "u2"])
        #expect(turns[0].userSummary == "Check this" && turns[0].assistantSummary == "Last reply")
        #expect(turns[0].timeLabel?.count == 5 && turns[0].state == "waiting")
        #expect(turns[1].userSummary.count == 45 && turns[1].userSummary.hasSuffix("…"))
        #expect(turns[1].ordinal == 2 && turns[1].state == "complete")
        let keys = Engine.buildEventToRowKeyMap(rows: rows)
        let first = Engine.deriveChatTurns(events: events.filter { $0.id == "u1" }, eventToRowKey: keys)
        let updated = Engine.deriveChatTurns(events: Array(events.drop(while: { $0.id != "u1" }).dropFirst()),
                                             eventToRowKey: keys, continuing: first.last)
        #expect(updated == Engine.deriveChatTurns(events: events, eventToRowKey: keys))
        let queued = ChatRowEvent(id: "queued", kind: "user", text: "Next", pending: true)
        #expect(Engine.deriveChatTurns(events: [user, queued], eventToRowKey: ["queued": "row"], status: "working").first?.state == "pending")
    }
}

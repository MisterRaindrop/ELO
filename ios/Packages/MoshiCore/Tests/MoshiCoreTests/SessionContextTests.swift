import Foundation
import Testing
@testable import MoshiCore

struct SessionContextTests {
    @Test func modelNameWinsOverTheHostWindow() {
        for (model, expected) in [
            ("claude-opus-5-5", 200_000), ("claude-opus-1m", 1_000_000), ("CLAUDE[1M]", 1_000_000),
            ("gemini-pro", 1_000_000), ("GPT-5", 258_400), ("gpt-6", 258_400), ("codex", 258_400),
            ("grok-4", 256_000), ("qwen", 128_000), ("Kimi-K2", 128_000), ("DeepSeek", 128_000)
        ] {
            #expect(inferModelContextWindow(agent: "antigravity", model: model) == expected)
        }
        #expect(inferModelContextWindow(agent: "agy") == 1_000_000)
        #expect(inferModelContextWindow(agent: "claude", model: "opus") == 200_000)
        #expect(inferModelContextWindow(agent: "codex") == 258_400)
        #expect(inferModelContextWindow(agent: "custom") == nil)
    }

    @Test func usagePreservesCacheAndReasoningAndFormatsThresholds() throws {
        let data = Data(#"{"usedTokens":86400,"inputTokens":86000,"outputTokens":400,"cachedInputTokens":80000,"maxTokens":200000,"reasoningTokens":90}"#.utf8)
        let usage = try JSONDecoder().decode(AgentContextUsage.self, from: data)
        #expect(usage == AgentContextUsage(usedTokens: 86400, maxTokens: 200000, inputTokens: 86000,
                                           outputTokens: 400, cachedInputTokens: 80000, reasoningTokens: 90))
        #expect(usage.uncachedInput(agent: "claude") == 86000)
        #expect(usage.uncachedInput(agent: "codex") == 6000)
        #expect(contextPercent(usage: nil, inferredMax: 1000) == 0)
        #expect(contextPercent(usage: usage, inferredMax: 400000).rounded() == 43)
        #expect(contextPercent(usage: .init(usedTokens: 101), inferredMax: 100) == 100)
        #expect(contextPercent(usage: .init(usedTokens: 65), inferredMax: 100) == 65)
        #expect(contextLevel(percent: 64.99) == .ok)
        #expect(contextLevel(percent: 65) == .warn)
        #expect(contextLevel(percent: 84.99) == .warn)
        #expect(contextLevel(percent: 85) == .danger)
        #expect([0, 900, 1000, 12_123, 86_400, 1_000_000, 1_234_000].map(formatContextTokens)
                == ["0", "900", "1k", "12.1k", "86.4k", "1M", "1.2M"])
    }

    @Test func transcriptTracksMetadataInBothPathsAndIgnoresHistoricalPages() throws {
        var transcript = AgentTranscript()
        try transcript.apply(["available": true, "identity": "first", "cursor": "a", "mode": "tail", "beforeOffset": 40,
                              "contextUsage": ["usedTokens": 55, "outputTokens": 4, "cachedInputTokens": 12],
                              "availableCommands": [["name": "kb-read", "description": "读取", "inputHint": "<id>"], [:]],
                              "model": "claude-opus", "agent": "antigravity"])
        let command = AgentSlashCommand(name: "kb-read", description: "读取", inputHint: "<id>")
        #expect(transcript.availableCommands == [command])
        #expect(transcript.contextUsage == AgentContextUsage(usedTokens: 55, outputTokens: 4, cachedInputTokens: 12))
        let change = try #require(transcript.prepareForward(
            ["available": true, "identity": "first", "cursor": "b", "contextUsage": ["usedTokens": 130],
             "model": "gemini"], preservingHistory: false))
        try transcript.applyForward(change)
        #expect(transcript.currentModel == "gemini")
        #expect(transcript.contextUsage?.usedTokens == 130)
        #expect(transcript.availableCommands == [command])
        try transcript.apply(["available": true, "identity": "first", "cursor": "c", "mode": "older", "beforeOffset": 0,
                              "availableCommands": [], "contextUsage": ["usedTokens": 1], "model": "old"])
        try transcript.apply(["available": true, "identity": "first", "cursor": "d", "events": []])
        #expect(transcript.contextUsage?.usedTokens == 130)
        #expect(transcript.currentModel == "gemini")
        #expect(transcript.availableCommands == [command])
        try transcript.apply(["available": true, "identity": "first", "cursor": "e", "availableCommands": [],
                              "contextUsage": ["usedTokens": -1]])
        #expect(transcript.availableCommands.isEmpty)
        #expect(transcript.contextUsage?.usedTokens == 130)
        try transcript.apply(["available": true, "identity": "first", "cursor": "f", "reset": true])
        #expect(transcript.contextUsage == nil)
        #expect(transcript.currentModel.isEmpty)
        try transcript.apply(["available": true, "identity": "first", "cursor": "g", "availableCommands": [["name": "plan"]]])
        try transcript.apply(["available": true, "identity": "other", "cursor": "old-mac"])
        #expect(transcript.availableCommands.isEmpty)
        #expect(transcript.contextUsage == nil)
    }

    @Test func compactionWaitsForARealCompletionSignal() throws {
        var transcript = AgentTranscript()
        try transcript.apply(["available": true, "identity": "first", "cursor": "a", "state": "idle", "sequence": 5,
                              "contextUsage": ["usedTokens": 80000], "events": [["kind": "assistant", "id": "a", "text": "old"]]])
        for end: JSONValue in [
            ["contextUsage": ["usedTokens": 10000]],
            ["events": [["kind": "notice", "id": "b", "text": "上下文已压缩。"]]],
            ["events": [["kind": "assistant", "id": "b", "text": "ok"]]],
            ["sequence": 6], ["identity": "replaced"]
        ] {
            var tracker = AgentCompaction(startingAt: transcript)
            let unchanged = tracker.finished(in: transcript)
            #expect(!unchanged)
            var next = transcript
            var page: [String: JSONValue] = ["available": true, "identity": "first", "cursor": "b", "state": "idle"]
            if case .object(let more) = end { page.merge(more) { _, value in value } }
            try next.apply(.object(page))
            let finished = tracker.finished(in: next)
            #expect(finished)
        }
        var legacy = AgentCompaction(startingAt: transcript)
        try transcript.apply(["available": true, "identity": "first", "cursor": "b", "state": "working"])
        let working = legacy.finished(in: transcript)
        #expect(!working)
        try transcript.apply(["available": true, "identity": "first", "cursor": "c", "state": "idle"])
        let idle = legacy.finished(in: transcript)
        #expect(idle)
    }

    @Test func slashCompletionRespectsTheWholePrefixAndLeavesPathsAlone() throws {
        let query = try #require(extractSlashQuery(from: "/plan /gr"))
        #expect(query.query == "gr")
        #expect(query.chain == ["plan"])
        #expect(applySlashCommand("grill-me", to: "/plan /gr") == "/plan /grill-me ")
        #expect(applySlashCommand("/goal", to: "/plan  /grill-me\t/") == "/plan  /grill-me\t/goal ")
        #expect(extractSlashQuery(from: "/")?.query == "")
        for text in ["src/app", "https://test", "/src/app", "正文 /pl", " /plan", "/plan text /gr", "/plan\n/gr", "/ /gr", "/plan "] {
            #expect(extractSlashQuery(from: text) == nil)
            #expect(applySlashCommand("review", to: text) == text)
        }
        #expect(SessionSlashAction(draft: "/compact") == .compact(focus: ""))
        #expect(SessionSlashAction(draft: "/compact  保留接口\n约定  ") == .compact(focus: "保留接口\n约定"))
        #expect(SessionSlashAction(draft: "/model") == .model)
        #expect(SessionSlashAction(draft: "/context ") == .context)
        #expect(SessionSlashAction(draft: "/new") == .clear)
        #expect(SessionSlashAction(draft: "/plan /grill-me 设计") == nil)
        #expect(SessionSlashAction(draft: "/model gpt-6") == nil)
    }

    @Test func slashCatalogRetainsEverySkillAndRanksEachGroup() throws {
        let skills = (1...30).map { AgentSlashCommand(name: "kb-\($0)") }
        let catalog = SlashCommandCatalog(agent: "antigravity", availableCommands: skills + [
            .init(name: "plan"), .init(name: "compact"), .init(name: "usage"), .init(name: "KB-1"),
            .init(name: "guide", description: "orca"), .init(name: "use-orca"), .init(name: "orca-cli"), .init(name: "orca")
        ])
        let groups = catalog.sections(matching: try #require(extractSlashQuery(from: "/")))
        #expect(groups.map(\.id) == [.session, .workflow, .skill])
        #expect(groups.map { $0.commands.count } == [7, 11, 34])
        #expect(groups[0].commands.filter(\.isLocalAction).map(\.name) == ["context", "model"])
        #expect(groups[0].commands.first?.runsImmediately == true)
        #expect(groups[1].commands.first?.runsImmediately == false)
        let search = catalog.sections(matching: try #require(extractSlashQuery(from: "/orca")))
        #expect(search.first?.commands.map(\.name) == ["orca", "orca-cli", "use-orca", "guide"])
        let alias = catalog.sections(matching: try #require(extractSlashQuery(from: "/new")))
        #expect(alias.first?.commands.first?.name == "clear")
        let chain = catalog.sections(matching: try #require(extractSlashQuery(from: "/plan /gr")))
        #expect(chain.first?.commands.first?.name == "grill-me")
        let empty = try #require(extractSlashQuery(from: "/"))
        for agent in ["codex", "claude"] {
            let fallback = SlashCommandCatalog(agent: agent).sections(matching: empty)
            #expect(fallback[1].commands.contains { $0.name == "review" })
        }
    }
}

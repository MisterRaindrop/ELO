import Foundation

public struct AgentSlashCommand: Codable, Equatable, Hashable, Sendable {
    public let name: String
    public let description: String?
    public let inputHint: String?

    public init(name: String, description: String? = nil, inputHint: String? = nil) {
        self.name = name
        self.description = description
        self.inputHint = inputHint
    }

    init?(_ value: JSONValue) {
        guard let name = value["name"].string, !name.isEmpty,
              !name.contains(where: { $0.isWhitespace || $0 == "/" }) else { return nil }
        self.init(name: name, description: value["description"].string, inputHint: value["inputHint"].string)
    }
}

public struct SlashQuery: Hashable, Sendable {
    public let query: String
    public let chain: [String]
}

/// Only slash tokens separated by horizontal whitespace, starting at column zero.
public func extractSlashQuery(from draft: String) -> SlashQuery? {
    guard draft.first == "/", draft.last?.isWhitespace == false else { return nil }
    let tokens = draft.split(whereSeparator: { $0 == " " || $0 == "\t" })
    var names = [String]()
    for token in tokens {
        guard token.first == "/", !token.dropFirst().contains(where: { $0 == "/" || $0.isWhitespace }) else { return nil }
        names.append(String(token.dropFirst()))
    }
    guard let query = names.popLast(), !names.contains("") else { return nil }
    return SlashQuery(query: query, chain: names)
}

public func applySlashCommand(_ command: String, to draft: String) -> String {
    guard extractSlashQuery(from: draft) != nil, let start = draft.lastIndex(of: "/") else { return draft }
    return draft[..<start] + (command.hasPrefix("/") ? command : "/" + command) + " "
}

/// Only standalone local actions are intercepted. Workflow chains stay intact.
public enum SessionSlashAction: Equatable, Sendable {
    case context, model, compact(focus: String), clear

    public init?(draft: String) {
        guard draft.hasPrefix("/") else { return nil }
        let parts = draft.split(maxSplits: 1, whereSeparator: \.isWhitespace)
        let arguments = parts.count > 1 ? parts[1].trimmingCharacters(in: .whitespacesAndNewlines) : ""
        switch parts.first?.lowercased() {
        case "/context" where arguments.isEmpty: self = .context
        case "/model" where arguments.isEmpty: self = .model
        case "/new" where arguments.isEmpty, "/clear" where arguments.isEmpty: self = .clear
        case "/compact": self = .compact(focus: arguments)
        default: return nil
        }
    }
}

public struct SlashCommandCatalog: Sendable {
    public enum Group: CaseIterable, Sendable, Hashable {
        case session, workflow, skill
        public var title: String {
            switch self {
            case .session: "会话与上下文"
            case .workflow: "Agent 工作流"
            case .skill: "Skills"
            }
        }
    }

    public struct Command: Identifiable, Equatable, Sendable {
        public let group: Group
        public let command: AgentSlashCommand
        public var name: String { command.name }
        public var id: String { name }
        public var isLocalAction: Bool { name == "context" || name == "model" }
        public var runsImmediately: Bool {
            isLocalAction || (group != .skill && ["compact", "clear", "status", "diff", "usage", "cost"].contains(name))
        }

        fileprivate func score(_ query: String) -> Int? {
            if query.isEmpty || name.lowercased() == query { return 0 }
            if name.lowercased().hasPrefix(query) { return 1 }
            if name.lowercased().contains(query) { return 2 }
            if name == "clear" && "new".contains(query) { return 3 }
            if command.description?.lowercased().contains(query) == true { return 3 }
            return nil
        }
    }

    public struct Section: Identifiable, Equatable, Sendable {
        public let id: Group
        public let commands: [Command]
    }

    private let entries: [Command]
    public init(agent: String, availableCommands: [AgentSlashCommand] = []) {
        var commands: [Command] = []
        var seen = Set(["new"])
        let remote = Dictionary(availableCommands.map { ($0.name.lowercased(), $0) }, uniquingKeysWith: { first, _ in first })
        func add(_ group: Group, _ name: String, _ description: String?, _ hint: String? = nil) {
            let key = name.lowercased()
            guard !name.isEmpty, seen.insert(key).inserted else { return }
            let server = remote[key]
            let item = AgentSlashCommand(name: name, description: group == .session ? description : server?.description ?? description,
                                         inputHint: hint ?? server?.inputHint)
            commands.append(Command(group: group, command: item))
        }
        add(.session, "compact", "压缩当前会话上下文", "[保留重点]")
        add(.session, "clear", "清空对话（/new）")
        add(.session, "context", "查看当前会话上下文")
        add(.session, "model", "选择模型与思考深度")
        add(.session, "status", "查看会话状态")
        add(.session, "diff", "查看当前改动")
        add(.session, "btw", "顺便问一个问题", "<问题>")
        switch agent.lowercased() {
        case "antigravity", "agy":
            add(.workflow, "plan", "先出计划，确认后再动手", "[任务]")
            add(.workflow, "grill-me", "先追问需求，问清再开工", "[任务]")
            add(.workflow, "goal", "设定目标，持续推进到达成", "<目标>")
            add(.workflow, "boost", "加大投入，加速完成", "<任务>")
            add(.workflow, "swarm", "拆给多个 Agent 并行处理", "<任务>")
            add(.workflow, "browser", "在浏览器里完成任务", "<任务>")
            add(.workflow, "schedule", "安排定时任务")
            add(.workflow, "teamwork", "组建协作小队")
            add(.workflow, "learn", "从这次会话提炼经验")
            add(.workflow, "run-workflow", "运行已保存的工作流")
            add(.workflow, "usage", "查看用量与额度")
        case "claude":
            add(.workflow, "review", "审查代码变更")
            add(.workflow, "cost", "查看本次花费")
            add(.workflow, "init", "生成 CLAUDE.md")
            add(.workflow, "security-review", "检查当前变更的安全性")
            add(.workflow, "simplify", "检查并简化代码")
            add(.workflow, "debug", "排查当前会话的问题", "[问题]")
        case "codex":
            add(.workflow, "review", "审查代码变更")
        default: break
        }
        for item in availableCommands { add(.skill, item.name, item.description, item.inputHint) }
        entries = commands
    }

    public func sections(matching query: SlashQuery) -> [Section] {
        let term = query.query.lowercased()
        let prior = Set(query.chain.map { $0.lowercased() })
        let matches = entries.compactMap { item -> (command: Command, rank: Int)? in
            guard prior.isEmpty || (item.group != .session && !prior.contains(item.name.lowercased())),
                  let score = item.score(term) else { return nil }
            return (item, score)
        }.sorted { $0.rank < $1.rank }
        // Keep groups together, with the strongest matching group first.
        var groups = [Group]()
        for match in matches where !groups.contains(match.command.group) { groups.append(match.command.group) }
        return groups.map { group in
            Section(id: group, commands: matches.filter { $0.command.group == group }.map(\.command))
        }
    }
}

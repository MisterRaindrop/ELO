import Foundation

/// Latest window occupancy, not the sum of all requests in the conversation.
public struct AgentContextUsage: Codable, Equatable, Sendable {
    public let usedTokens: Int
    public let maxTokens: Int?
    public let inputTokens: Int?
    public let outputTokens: Int?
    public let cachedInputTokens: Int?
    public let reasoningTokens: Int?

    public init(usedTokens: Int, maxTokens: Int? = nil, inputTokens: Int? = nil, outputTokens: Int? = nil,
                cachedInputTokens: Int? = nil, reasoningTokens: Int? = nil) {
        self.usedTokens = usedTokens
        self.maxTokens = maxTokens
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cachedInputTokens = cachedInputTokens
        self.reasoningTokens = reasoningTokens
    }

    init?(_ value: JSONValue) {
        func count(_ key: String) -> Int? {
            guard let n = value[key].number, n >= 0 else { return nil }
            return Int(exactly: n)
        }
        guard let used = count("usedTokens") else { return nil }
        self.init(usedTokens: used, maxTokens: count("maxTokens").flatMap { $0 > 0 ? $0 : nil },
                  inputTokens: count("inputTokens"), outputTokens: count("outputTokens"),
                  cachedInputTokens: count("cachedInputTokens"), reasoningTokens: count("reasoningTokens"))
    }

    /// Codex reports cache hits inside input, Claude and Antigravity report them separately.
    public func uncachedInput(agent: String) -> Int? {
        guard let inputTokens else { return nil }
        return agent.lowercased() == "codex" ? max(0, inputTokens - (cachedInputTokens ?? 0)) : inputTokens
    }
}

public func inferModelContextWindow(agent: String, model: String? = nil) -> Int? {
    let name = model?.lowercased() ?? ""
    if name.contains("[1m]") || name.contains("gemini") { return 1_000_000 }
    if name.contains("claude") { return name.contains("1m") ? 1_000_000 : 200_000 }
    if name.contains("gpt-5") || name.contains("gpt-6") || name.contains("codex") { return 258_400 }
    if name.contains("grok") { return 256_000 }
    if name.contains("qwen") || name.contains("kimi") || name.contains("deepseek") { return 128_000 }
    switch agent.lowercased() {
    case "antigravity", "agy", "gemini": return 1_000_000
    case "claude": return 200_000
    case "codex": return 258_400
    case "grok": return 256_000
    default: return nil
    }
}

public func formatContextTokens(_ tokens: Int) -> String {
    guard tokens >= 1_000 else { return String(tokens) }
    let unit = tokens >= 1_000_000 ? 1_000_000 : 1_000
    let tenths = Int((Double(tokens) / Double(unit) * 10).rounded())
    let decimal = tenths % 10 == 0 ? "" : ".\(tenths % 10)"
    return "\(tenths / 10)\(decimal)" + (unit == 1_000 ? "k" : "M")
}

public func contextPercent(usage: AgentContextUsage?, inferredMax: Int? = nil) -> Double {
    guard let usage, let limit = usage.maxTokens.flatMap({ $0 > 0 ? $0 : nil }) ?? inferredMax,
          limit > 0 else { return 0 }
    return min(100, max(0, Double(usage.usedTokens) / Double(limit) * 100))
}

public enum ContextLevel: Equatable, Sendable { case ok, warn, danger }

public func contextLevel(percent: Double) -> ContextLevel {
    percent >= 85 ? .danger : percent >= 65 ? .warn : .ok
}

/// Tracks a terminal command across polls, including legacy Macs with no token reports.
public struct AgentCompaction: Sendable {
    private let identity: String
    private let used: Int?
    private let lastEntry: String?
    private let sequence: Int
    private var sawWork = false

    public init(startingAt transcript: AgentTranscript) {
        identity = transcript.identity
        used = transcript.contextUsage?.usedTokens
        lastEntry = transcript.entries.last?.id
        sequence = transcript.sequence
    }

    public mutating func finished(in next: AgentTranscript) -> Bool {
        if next.identity != identity { return true }
        if let used, let current = next.contextUsage?.usedTokens, current < used { return true }
        if next.state == "working" { sawWork = true }
        if let latest = next.entries.last, latest.id != lastEntry {
            if latest.kind == "notice" && latest.text.contains("上下文已压缩") { return true }
            if latest.kind == "assistant" && next.state == "idle" { return true }
        }
        return next.state == "idle" && (sawWork || next.sequence > sequence)
    }
}

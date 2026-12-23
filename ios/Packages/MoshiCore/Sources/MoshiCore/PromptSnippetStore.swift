import Foundation
import os

public struct PromptSnippet: Identifiable, Codable, Equatable, Sendable {
    public let id: String
    public let trigger: String
    public let title: String
    public let body: String
    public let isBuiltIn: Bool

    public init(id: String = UUID().uuidString, trigger: String, title: String, body: String, isBuiltIn: Bool = false) {
        self.id = id
        self.trigger = Self.normalizedTrigger(trigger)
        self.title = title
        self.body = body
        self.isBuiltIn = isBuiltIn
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try values.decode(String.self, forKey: .id),
            trigger: try values.decode(String.self, forKey: .trigger),
            title: try values.decode(String.self, forKey: .title),
            body: try values.decode(String.self, forKey: .body),
            isBuiltIn: try values.decodeIfPresent(Bool.self, forKey: .isBuiltIn) ?? false
        )
    }

    fileprivate static func normalizedTrigger(_ text: String) -> String {
        String(text.trimmingCharacters(in: .whitespacesAndNewlines).drop(while: { $0 == "/" }))
    }
}

public struct PromptSnippetStore: Sendable {
    private static let key = "moshi.promptSnippets.v1"

    public static let builtIns: [PromptSnippet] = [
        preset("test", "跑单测并修复失败用例", "运行相关单元测试，定位并修复失败用例。修复后重新运行测试，列出结果。"),
        preset("review", "做一轮严格代码审查", "审查当前改动，优先找行为回归和边界问题。按严重程度列出风险、代码位置和修复建议。"),
        preset("commit", "总结改动并准备提交信息", "总结当前改动及验证结果，并拟一条准确、简洁的提交信息。"),
        preset("explain", "用简洁要点解释这段改动", "用几个要点解释这段改动，说明为什么改、关键代码怎么走，以及会影响什么。"),
        preset("fix", "定位根因并给出最小修复", "检查问题的触发条件和根因，给出影响范围最小的修复，并说明怎样验证。"),
        preset("ui", "按极简黑白风格优化布局", "按极简黑白风格优化布局，调整间距、对齐、文字层级和交互反馈。"),
    ]

    // The slash picker asks on every keystroke. Key by the actual bytes so
    // changes made via another suite instance invalidate the projection.
    private struct Projection: Sendable {
        let data: Data
        let snippets: [PromptSnippet]
    }
    private static let projection = OSAllocatedUnfairLock<Projection?>(initialState: nil)

    private struct StoredSnippet: Decodable {
        let item: PromptSnippet?
        init(from decoder: any Decoder) throws { item = try? PromptSnippet(from: decoder) }
    }

    public static func loadCustom(from defaults: UserDefaults = .standard) -> [PromptSnippet] {
        guard let data = defaults.data(forKey: key) else { return [] }
        if let cached = projection.withLock({ $0?.data == data ? $0?.snippets : nil }) { return cached }
        let stored = try? JSONDecoder().decode([StoredSnippet].self, from: data)
        let snippets = customItems(stored?.compactMap(\.item) ?? [])
        remember(snippets, for: data)
        return snippets
    }

    public static func saveCustom(_ items: [PromptSnippet], to defaults: UserDefaults = .standard) {
        let snippets = customItems(items)
        if snippets.isEmpty {
            if defaults.object(forKey: key) != nil { defaults.removeObject(forKey: key) }
            projection.withLock { $0 = nil }
            return
        }
        guard snippets != loadCustom(from: defaults),
              let data = try? JSONEncoder().encode(snippets) else { return }
        defaults.set(data, forKey: key)
        remember(snippets, for: data)
    }

    private static func remember(_ snippets: [PromptSnippet], for data: Data) {
        guard data.count <= 1024 * 1024 else { return }
        projection.withLock { $0 = Projection(data: data, snippets: snippets) }
    }

    public static func allSnippets(defaults: UserDefaults = .standard) -> [PromptSnippet] {
        builtIns + loadCustom(from: defaults)
    }

    public static func matching(query: String, in snippets: [PromptSnippet]) -> [PromptSnippet] {
        let query = PromptSnippet.normalizedTrigger(query)
        guard !query.isEmpty else { return snippets }
        return snippets.filter {
            $0.trigger.localizedCaseInsensitiveContains(query) || $0.title.localizedCaseInsensitiveContains(query)
        }
    }

    private static func preset(_ trigger: String, _ title: String, _ body: String) -> PromptSnippet {
        PromptSnippet(id: "builtin.\(trigger)", trigger: trigger, title: title, body: body, isBuiltIn: true)
    }

    private static func customItems(_ items: [PromptSnippet]) -> [PromptSnippet] {
        var seen = Set(builtIns.map(\.id))
        return items.filter { !$0.isBuiltIn && !$0.id.isEmpty && !$0.trigger.isEmpty && seen.insert($0.id).inserted }
    }
}

public struct ComposerContextAttachment: Identifiable, Equatable, Hashable, Sendable {
    public enum Kind: String, Codable, Equatable, Hashable, Sendable { case file, clipboardSnippet }

    public let id: String
    public let kind: Kind
    public let title: String
    public let subtitle: String?
    public let content: String
    public let path: String?

    public init(
        id: String = UUID().uuidString, kind: Kind, title: String, subtitle: String? = nil,
        content: String = "", path: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.subtitle = subtitle
        self.content = content
        self.path = path
    }

    public func formattedPromptBlock() -> String {
        switch kind {
        case .file:
            let reference = path ?? content
            return reference.isEmpty ? "" : "@\(reference)"
        case .clipboardSnippet:
            let label = title.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            let longestBackticks = content.split(omittingEmptySubsequences: true, whereSeparator: { $0 != "`" })
                .map(\.count).max() ?? 0
            let fence = String(repeating: "`", count: max(3, longestBackticks + 1))
            let end = content.last?.isNewline == true ? "" : "\n"
            return "\(label)\n\(fence)\n\(content)\(end)\(fence)"
        }
    }
}

public enum ClipboardContextDetector {
    public static func shouldOfferFold(text: String) -> Bool {
        let lines = lines(in: text)
        guard lines.count >= 6 || text.count >= 320 else { return false }
        let nonblank = lines.filter { !$0.allSatisfy(\.isWhitespace) }
        return nonblank.count >= 2 || snippetKind(in: nonblank) != .plain
    }

    public static func makeAttachment(from text: String) -> ComposerContextAttachment {
        let lines = lines(in: text)
        let title = switch snippetKind(in: lines) {
        case .stackTrace: "错误堆栈"
        case .log: "日志片段"
        case .code: "代码片段"
        case .plain: "剪贴板片段"
        }
        return ComposerContextAttachment(kind: .clipboardSnippet, title: "\(title) (\(lines.count) 行)", content: text)
    }

    public static func composeMessage(userText: String, attachments: [ComposerContextAttachment]) -> String {
        let blocks = [userText] + attachments.map { $0.formattedPromptBlock() }
        return blocks.filter { !$0.allSatisfy(\.isWhitespace) }.joined(separator: "\n\n")
    }

    private enum SnippetKind { case stackTrace, log, code, plain }

    private static func lines(in text: String) -> [Substring] {
        guard !text.isEmpty else { return [] }
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        return text.last?.isNewline == true ? Array(lines.dropLast()) : lines
    }

    private static func snippetKind(in lines: [Substring]) -> SnippetKind {
        if lines.contains(where: {
            $0.contains(/(?i)^\s*(?:traceback\b|stack trace\b|caused by:|thread \d+ crashed\b|at\s+\S+\s*\(|file ".*", line \d+|#\d+\s+(?:0x\w+|[\w.]+\s+))/)
        }) { return .stackTrace }
        if lines.contains(where: {
            $0.contains(/(?i)^\s*(?:\[?(?:debug|info|notice|warn(?:ing)?|error|fatal|trace)\b[\]:\s]|\[?(?:\d{4}-\d\d-\d\d[T ]|\d\d:\d\d:\d\d))/)
        }) { return .log }
        if lines.contains(where: {
            $0.contains(/^\s*(?:```|~~~|(?:import|export|func|def|class|struct|enum|let|const|var|return|if|for)\s+\w|\{\s*"|\$\s+\S|\w+\([^)]*\)\s*(?:\{|;))/)
        }) { return .code }
        return .plain
    }
}

import Foundation

public struct ApprovalChoices: Equatable, Sendable {
    public let questions: [JSONValue]
    public let options: [JSONValue]
    /// Additional allow choices beyond the default approval and denials.
    public let extraOptions: [JSONValue]
    public let isAnswerable: Bool

    /// Reads the host's structured prompt, preserving the IDs and labels it supplied.
    public init(_ approval: JSONValue) {
        options = approval["options"].array
        questions = Self.structuredQuestions(in: approval)
        let canApprove = approval["canAnswer"].bool && approval["kind"].string != "question"
        extraOptions = canApprove ? options.filter { !$0["deny"].bool && $0["id"].string != "1" } : []
        let terminalOnlyPending = approval["id"].string?.hasPrefix("pending-tool:") == true
        isAnswerable = approval["canAnswer"].bool || (!questions.isEmpty && !terminalOnlyPending)
    }

    public static func answerable(_ approval: JSONValue) -> Bool {
        Self(approval).isAnswerable
    }

    /// Extracts questions recorded for display in the transcript.
    public static func questions(in entry: AgentTranscriptEntry) -> [JSONValue] {
        if entry.kind == "tool", ["askuserquestion", "request_user_input", "ask_question"].contains(entry.name.lowercased()),
           let input = try? JSONDecoder().decode(JSONValue.self, from: Data(entry.text.utf8)) {
            return input["questions"].array.compactMap(Self.normalizeQuestion)
        }
        guard entry.kind == "assistant", let prompt = numberedPrompt(entry.text) else { return [] }
        return [question(title: prompt.title, options: prompt.options.map { ["id": .string($0.id), "label": .string($0.label)] }, multiple: prompt.multiSelect)]
    }

    public struct NumberedOption: Identifiable, Equatable, Sendable {
        public let id: String
        public let label: String
        public let highlighted: Bool
        /// The displayed checkbox value when the row contains a checkbox.
        public let checked: Bool?
    }

    public struct NumberedPrompt: Equatable, Sendable {
        public let title: String
        public let options: [NumberedOption]
        public let multiSelect: Bool
    }

    /// Reads an explicit numbered request or a terminal menu for display. Answerability comes from the host prompt.
    public static func numberedPrompt(_ text: String) -> NumberedPrompt? {
        guard text.utf8.count <= 16_384 else { return nil }
        let lines = visibleLines(in: text)
        var current: [(index: Int, option: NumberedOption)] = []
        var last: [(index: Int, option: NumberedOption)] = []
        for (index, line) in lines.enumerated() {
            if let option = numberedOption(line) {
                current.append((index, option))
            } else {
                if current.count >= 2 { last = current }
                current.removeAll(keepingCapacity: true)
            }
        }
        if current.count >= 2 { last = current }
        guard (2...12).contains(last.count), let start = last.first?.index, let end = last.last?.index else { return nil }

        let options = last.map(\.option)
        guard options.enumerated().allSatisfy({ $0.element.id == String($0.offset + 1) }),
              Set(options.map(\.label)).count == options.count else { return nil }

        let before = lines[max(0, start - 4)..<start].filter { !$0.isEmpty }
        let after = lines[(end + 1)...].filter { !$0.isEmpty }
        guard after.count <= 3 else { return nil }
        let cue = /(?i)(?:请选择|请选|选哪|选哪个|选择(?:一个|一项|哪)|做哪个|(?:处理|做|要|选)哪些|哪种|你(?:想|希望)|需要你(?:来)?(?:选择|决定)|\b(?:choose|pick|select)\b|\bwhich\s+(?:one|option|do you|would you|should (?:I|we))\b|\b(?:do you want to|would you like|how would you like)\b)/
        let multi = /(?i)(?:多选|选择多个|选多个|一个或多个|select all that apply|one or more|choose any|pick any)/
        let footer = /(?i)(?:enter to (?:select|confirm|submit|continue)|esc to cancel)/
        func asksForChoice(_ line: String) -> Bool {
            let prose = line.replacingOccurrences(of: #"`+[^`]*`+"#, with: " ", options: .regularExpression)
            return !prose.contains(footer) && (prose.contains(cue) || prose.contains(multi))
        }
        let promptLine = before.last(where: asksForChoice) ?? after.first(where: asksForChoice)
        let looksLikeQuestion = before.last?.last == "?" || before.last?.last == "？"
        let terminalMenu = options.contains(where: \.highlighted) && (looksLikeQuestion || after.contains { $0.contains(footer) })
        guard let title = (terminalMenu ? before.last ?? promptLine : promptLine) else { return nil }
        let multiSelect = options.contains { $0.checked != nil } || (before + after).contains { $0.contains(multi) }
        return NumberedPrompt(title: title, options: options, multiSelect: multiSelect)
    }

    private static func structuredQuestions(in approval: JSONValue) -> [JSONValue] {
        let questions = approval["questions"].array.compactMap(Self.normalizeQuestion)
        if !questions.isEmpty { return questions }
        let options = approval["options"].array
        guard approval["open"].bool, approval["kind"].string == "question",
              let title = approval["title"].string, !title.isEmpty, !options.isEmpty else { return [] }
        return [question(title: title, options: options, multiple: approval["multiple"].bool)]
    }

    private static func normalizeQuestion(_ raw: JSONValue) -> JSONValue? {
        guard let title = raw["question"].string, !title.isEmpty else { return nil }
        let rawOptions = raw["options"].array
        guard !rawOptions.isEmpty else { return nil }
        let needsNormalization = raw["is_multi_select"] != .null || rawOptions.contains { $0.string != nil }
        if !needsNormalization { return raw }
        let multi = raw["multiSelect"].bool || raw["is_multi_select"].bool
        let normalizedOptions: [JSONValue] = rawOptions.enumerated().compactMap { index, option in
            if let text = option.string {
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { return nil }
                return ["id": .string(String(index + 1)), "label": .string(trimmed)]
            }
            guard let label = option["label"].string, !label.isEmpty else { return nil }
            var dict: [String: JSONValue] = [
                "id": .string(option["id"].string ?? String(index + 1)),
                "label": .string(label),
            ]
            if let desc = option["description"].string, !desc.isEmpty { dict["description"] = .string(desc) }
            if option["selected"].bool { dict["selected"] = .bool(true) }
            return .object(dict)
        }
        guard !normalizedOptions.isEmpty else { return nil }
        var result: [String: JSONValue] = [
            "question": .string(title),
            "options": .array(normalizedOptions),
            "multiSelect": .bool(multi),
        ]
        if let header = raw["header"].string, !header.isEmpty { result["header"] = .string(header) }
        return .object(result)
    }

    private static func question(title: String, options: [JSONValue], multiple: Bool) -> JSONValue {
        ["question": .string(title), "options": .array(options), "multiSelect": .bool(multiple)]
    }

    private static func visibleLines(in text: String) -> [String] {
        let clean = text.replacingOccurrences(of: "\u{001B}\\[[0-?]*[ -/]*[@-~]", with: "", options: .regularExpression)
        var fence: MarkdownFence?
        return clean.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map { raw in
            if let open = fence {
                if open.closes(raw) { fence = nil }
                return ""
            }
            if let open = MarkdownFence(raw) {
                fence = open
                return ""
            }
            let line = raw.trimmingCharacters(in: .whitespaces)
            return line.hasPrefix(">") ? "" : line
        }
    }

    private static func numberedOption(_ line: String) -> NumberedOption? {
        let row = line.hasPrefix("│") ? line.trimmingCharacters(in: CharacterSet(charactersIn: "│").union(.whitespaces)) : line
        let pattern = /^(?:(❯|›|>)\s*)?(?:\*\*)?([1-9][0-9]?)(?:[.)](?:\*\*)?\s+|、(?:\*\*)?\s*)(?:\[([ xX✓✔])\]\s*)?(.+)$/
        guard let match = row.wholeMatch(of: pattern) else { return nil }
        let label = match.4.trimmingCharacters(in: .whitespaces)
        let plainLabel = label.count >= 4 && label.hasPrefix("**") && label.hasSuffix("**")
            ? String(label.dropFirst(2).dropLast(2)).trimmingCharacters(in: .whitespaces) : label
        guard !plainLabel.isEmpty else { return nil }
        return NumberedOption(id: String(match.2), label: plainLabel, highlighted: match.1 != nil,
                              checked: match.3.map { $0 != " " })
    }
}

/// Selected labels per question, in the same order as the prompt's questions.
public struct QuestionPicks: Equatable, Sendable {
    public private(set) var picks: [[String]]

    public init(count: Int) {
        picks = Array(repeating: [], count: max(0, count))
    }

    public mutating func toggle(_ question: Int, _ label: String, multiple: Bool) {
        guard picks.indices.contains(question), !label.isEmpty else { return }
        if !multiple {
            picks[question] = [label]
        } else if let index = picks[question].firstIndex(of: label) {
            picks[question].remove(at: index)
        } else {
            picks[question].append(label)
        }
    }

    public func has(_ question: Int, _ label: String) -> Bool {
        picks.indices.contains(question) && picks[question].contains(label)
    }

    public var complete: Bool { !picks.isEmpty && picks.allSatisfy { !$0.isEmpty } }

    public static func answersOnTap(_ questions: [JSONValue]) -> Bool {
        questions.count == 1 && !questions[0]["multiSelect"].bool
    }
}

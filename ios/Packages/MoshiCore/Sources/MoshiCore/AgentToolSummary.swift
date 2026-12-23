import Foundation

public struct AgentDiffLine: Hashable, Sendable {
    public enum Kind: Hashable, Sendable { case added, removed, context, file }
    public let kind: Kind
    public let text: String
}

/// Reads the recorded tool input the way a person scans it: the command that
/// ran, the file that changed and how, or the path that was read. Unknown
/// tools keep their raw input; nothing is inferred from the tool result.
public struct AgentToolSummary: Equatable, Sendable {
    public enum Kind: Sendable { case command, edit, read, search, other }
    public static let diffLimit = 400
    public let kind: Kind
    public let detail: String
    public let diff: [AgentDiffLine]
    public let added: Int
    public let removed: Int
    public let diffTruncated: Bool
    public let previewFilePath: String?

    private static let cache = SummaryCache()

    public init(name: String, input: String) {
        // Tool groups and their child rows describe the same recorded input.
        // Results and session activity can change without changing this parse.
        let inputBytes = input.utf8.count
        if inputBytes > 96_000 || name.utf8.count > 256 {
            self.init(parsing: input, name: name)
            return
        }
        let key = SummaryKey(name: name, input: input)
        if let cached = Self.cache.values.object(forKey: key) {
            self = cached.summary
            return
        }
        self.init(parsing: input, name: name)
        Self.cache.values.setObject(SummaryValue(self), forKey: key, cost: 512 + 3 * inputBytes + diff.count * 64)
    }

    private init(parsing input: String, name: String) {
        let decoded = try? JSONDecoder().decode(JSONValue.self, from: Data(input.utf8))
        let object = decoded ?? .null
        let tool = name.lowercased()
        previewFilePath = Self.previewFilePath(tool: tool, decoded: decoded, input: input)
        var lines: [AgentDiffLine] = []
        var lineCount = 0
        var addedCount = 0
        var removedCount = 0
        func append(_ kind: AgentDiffLine.Kind, _ text: @autoclosure () -> String) {
            lineCount += 1
            if kind == .added { addedCount += 1 }
            if kind == .removed { removedCount += 1 }
            if lines.count < Self.diffLimit { lines.append(AgentDiffLine(kind: kind, text: text())) }
        }
        func path(_ value: JSONValue) -> String { value["file_path"].string ?? value["path"].string ?? value["notebook_path"].string ?? "" }
        func replace(_ old: String, _ new: String) {
            for line in old.split(separator: "\n", omittingEmptySubsequences: false) { append(.removed, String(line)) }
            for line in new.split(separator: "\n", omittingEmptySubsequences: false) { append(.added, String(line)) }
        }
        let argv = object["command"].array.compactMap(\.string)
        // Codex may run apply_patch through its shell tool as argv.
        let shellPatch = argv.count == 2 && argv[0] == "apply_patch" ? argv[1] : nil
        let shell = ["bash", "shell", "local_shell", "exec_command", "container.exec", "终端"].contains(tool)
        if shell && shellPatch == nil {
            kind = .command
            detail = Self.command(object["command"]) ?? object["cmd"].string ?? input
        } else if shellPatch != nil || tool == "apply_patch" || input.hasPrefix("*** Begin Patch") || object["input"].string?.hasPrefix("*** Begin Patch") == true {
            kind = .edit
            let patch = shellPatch ?? object["input"].string ?? object["patch"].string ?? input
            var fileCount = 0
            var firstFile = ""
            for raw in patch.split(separator: "\n", omittingEmptySubsequences: false) {
                if let prefix = ["*** Update File: ", "*** Add File: ", "*** Delete File: "].first(where: { raw.hasPrefix($0) }) {
                    let file = raw.dropFirst(prefix.count)
                    if fileCount == 0 { firstFile = String(file) }
                    fileCount += 1
                    append(.file, String(file))
                } else if raw.hasPrefix("***") { continue }
                else if raw.hasPrefix("+") { append(.added, String(raw.dropFirst())) }
                else if raw.hasPrefix("-") { append(.removed, String(raw.dropFirst())) }
                else if raw.hasPrefix("@@") { append(.context, String(raw)) }
                else if !raw.isEmpty { append(.context, String(raw.dropFirst(raw.hasPrefix(" ") ? 1 : 0))) }
            }
            detail = fileCount > 1 ? "\(fileCount) 个文件" : firstFile
        } else if ["edit", "multiedit", "write", "notebookedit", "str_replace_based_edit_tool"].contains(tool) {
            kind = .edit
            detail = path(object)
            if let content = object["content"].string ?? object["new_source"].string, object["old_string"] == .null {
                for line in content.split(separator: "\n", omittingEmptySubsequences: false) { append(.added, String(line)) }
            } else if !object["edits"].array.isEmpty {
                for edit in object["edits"].array { replace(edit["old_string"].string ?? "", edit["new_string"].string ?? "") }
            } else { replace(object["old_string"].string ?? object["old_str"].string ?? "", object["new_string"].string ?? object["new_str"].string ?? "") }
        } else if ["read", "view", "read_file", "notebookread"].contains(tool) {
            kind = .read; detail = path(object).isEmpty ? input : path(object)
        } else if ["grep", "glob", "search", "websearch", "webfetch", "ls"].contains(tool) {
            kind = .search
            detail = object["pattern"].string ?? object["query"].string ?? object["url"].string ?? (path(object).isEmpty ? input : path(object))
        } else if object["command"] != .null && object["file_path"] == .null {
            // An unnamed tool that records a command, checked after the edit tools:
            // str_replace_based_edit_tool also carries a "command" field.
            kind = .command
            detail = Self.command(object["command"]) ?? input
        } else if tool == "askuserquestion", !object["questions"].array.isEmpty {
            // Claude's multiple-choice question: each question with its numbered options, as the terminal lists them.
            kind = .other
            detail = object["questions"].array.map { question in
                ([question["question"].string ?? question["header"].string ?? ""] + question["options"].array.enumerated().map { index, option in
                    "\(index + 1). \(option["label"].string ?? option.string ?? "")"
                }).filter { !$0.isEmpty }.joined(separator: "\n")
            }.joined(separator: "\n\n")
        } else { kind = .other; detail = input }
        added = addedCount
        removed = removedCount
        diffTruncated = lineCount > Self.diffLimit
        diff = lines
    }

    private static let previewTools: Set<String> = [
        "read", "read_file", "edit", "multiedit", "write", "write_file", "replace", "notebookedit",
    ]

    private static func previewFilePath(tool: String, decoded: JSONValue?, input: String) -> String? {
        guard previewTools.contains(tool) else { return nil }
        if let decoded {
            if let file = decoded["file_path"].string ?? decoded["path"].string ?? decoded["notebook_path"].string {
                return TerminalFilePathDetector.isSupportedTextFile(file) ? file : nil
            }
            return decoded.string.flatMap { TerminalFilePathDetector.extractPaths(from: $0, limit: 1).first }
        }
        return TerminalFilePathDetector.extractPaths(from: input, limit: 1).first
    }

    // NSCache provides thread-safe access and can evict under memory pressure.
    private final class SummaryCache: @unchecked Sendable {
        let values = NSCache<SummaryKey, SummaryValue>()

        init() {
            values.countLimit = 2_000
            values.totalCostLimit = 8 * 1_024 * 1_024
        }
    }

    private final class SummaryKey: NSObject {
        let name: String
        let input: String
        override var hash: Int { input.hashValue ^ name.hashValue }

        init(name: String, input: String) {
            self.name = name
            self.input = input
        }

        override func isEqual(_ object: Any?) -> Bool {
            guard let other = object as? SummaryKey, name.utf8.elementsEqual(other.name.utf8) else { return false }
            var lhs = input
            var rhs = other.input
            return lhs.withUTF8 { lhsBytes in
                rhs.withUTF8 { rhsBytes in
                    lhsBytes.count == rhsBytes.count &&
                        (lhsBytes.baseAddress == rhsBytes.baseAddress || lhsBytes.elementsEqual(rhsBytes))
                }
            }
        }
    }

    private final class SummaryValue {
        let summary: AgentToolSummary

        init(_ summary: AgentToolSummary) { self.summary = summary }
    }

    /// Codex records commands as argv, usually wrapped as `bash -lc <script>`.
    private static func command(_ value: JSONValue) -> String? {
        if let text = value.string { return text }
        let argv = value.array.compactMap(\.string)
        guard !argv.isEmpty else { return nil }
        if argv.count == 3, ["bash", "sh", "zsh", "/bin/bash", "/bin/sh", "/bin/zsh"].contains(argv[0]), ["-lc", "-c"].contains(argv[1]) { return argv[2] }
        return argv.joined(separator: " ")
    }
}

/// The Agent's to-do list, as written by Claude's TodoWrite or Codex's
/// update_plan. Nil for any other tool or an input that is not a plan.
public struct AgentPlan: Equatable, Sendable {
    public enum Status: Sendable { case pending, active, done }
    public struct Item: Equatable, Sendable { public let text: String; public let status: Status }
    public let items: [Item]
    public var doneCount: Int { items.lazy.filter { $0.status == .done }.count }

    public init?(name: String, input: String) {
        let tool = name.lowercased()
        guard tool == "todowrite" || tool == "update_plan",
              let object = try? JSONDecoder().decode(JSONValue.self, from: Data(input.utf8)) else { return nil }
        let list = tool == "todowrite" ? object["todos"].array : object["plan"].array
        let items = list.compactMap { entry -> Item? in
            guard let text = (entry["content"].string ?? entry["step"].string)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
            let status: Status = switch entry["status"].string {
            case "completed": .done
            case "in_progress": .active
            default: .pending
            }
            return Item(text: text, status: status)
        }
        guard !items.isEmpty else { return nil }
        self.items = items
    }
}

// Port of ELO's chat-rows.ts tool formatters, based on Orca native chat.
// Copyright (c) 2026 Lovecast Inc. MIT license, see THIRD_PARTY_NOTICES.md.
import Foundation

public struct ChatToolFileTarget: Hashable, Sendable {
    public let absolutePath: String
    public let displayPath: String
    public let line: Int?
}

public struct ChatToolInlineDiff: Hashable, Sendable {
    public let path: String?
    public let patch: String?
    public let oldText: String?
    public let newText: String?
}

extension ChatToolVerb {
    fileprivate func label(zh: Bool) -> String {
        switch self {
        case .ran: zh ? "运行" : "Ran"
        case .read: zh ? "读取" : "Read"
        case .edited: zh ? "编辑" : "Edited"
        case .wrote: zh ? "写入" : "Wrote"
        case .searched: zh ? "搜索" : "Searched"
        case .listed: zh ? "查找文件" : "Listed"
        case .fetched: zh ? "获取" : "Fetched"
        case .searchedWeb: zh ? "搜索网页" : "Searched the web"
        case .subagent: zh ? "子 Agent" : "Subagent"
        case .todos: zh ? "更新待办" : "Updated todos"
        case .plan: zh ? "更新计划" : "Updated the plan"
        case .asked: zh ? "提问" : "Asked"
        case .viewed: zh ? "查看图片" : "Viewed"
        case .called: zh ? "调用" : "Called"
        }
    }
}

extension ChatRowsEngine {
    public static func toolCategory(name: String?) -> ChatToolVerb {
        switch name?.lowercased() {
        case "bash", "bashoutput", "shell", "exec", "exec_command", "local_shell", "终端",
             "commandexecution", "execute", "run_command", "write_stdin": .ran
        case "read", "read_file", "view_file": .read
        case "edit", "multiedit", "notebookedit", "edit_file", "replace_file_content",
             "multi_replace_file_content", "delete", "move", "filechange", "apply_patch": .edited
        case "write", "write_file", "write_to_file": .wrote
        case "grep", "search", "grep_search", "find_by_name": .searched
        case "glob", "ls": .listed
        case "webfetch", "fetch", "read_url_content": .fetched
        case "websearch", "web_search", "search_web": .searchedWeb
        case "task", "agent": .subagent
        case "todowrite": .todos
        case "exitplanmode", "update_plan": .plan
        case "askuserquestion": .asked
        case "imageview", "view_image": .viewed
        default: .called
        }
    }

    private static func normalizeSlash(_ path: String) -> String {
        path.replacingOccurrences(of: #"/+$"#, with: "", options: .regularExpression)
    }

    public static func shortenPathForDisplay(_ raw: String, cwd: String? = nil) -> String {
        let path = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let cwd else { return path }
        let root = normalizeSlash(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !root.isEmpty else { return path }
        if path == root { return "." }
        return path.hasPrefix(root + "/") ? String(path.dropFirst(root.count + 1)) : path
    }

    public static func unwrapShellCommand(_ raw: String, cwd: String? = nil) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let match = text.wholeMatch(of: #/(?:/(?:usr/local/|usr/)?bin/)?(?:ba|z|da)?sh\s+-\w*c\s+(['"])([\s\S]+)\1/#) {
            text = match.2.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard let cwd, !cwd.isEmpty else { return text }
        let root = normalizeSlash(cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        if let cd = text.wholeMatch(of: #/cd\s+(?:'([^']+)'|"([^"]+)"|(\S+))\s*&&\s*([\s\S]+)/#),
           let target = cd.1 ?? cd.2 ?? cd.3, normalizeSlash(String(target)) == root {
            text = cd.4.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if root.count > 1 { text = text.replacingOccurrences(of: root + "/", with: "") }
        return text
    }

    static func clip(_ text: String, limit: Int = 120) -> String {
        text.utf16.count > limit ? String(decoding: text.utf16.prefix(limit - 1), as: UTF16.self) + "…" : text
    }

    private static func firstLine(_ text: String) -> String {
        for line in text.split(whereSeparator: \.isNewline) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return ""
    }

    /// Some providers JSON-encode the arguments twice.
    private static func parse(_ input: String) -> (value: JSONValue, source: String)? {
        var text = input
        while let value = try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)) {
            if case .object = value { return (value, text) }
            guard let nested = value.string else { break }
            text = nested
        }
        return nil
    }

    private static func field(_ value: JSONValue, _ keys: String...) -> String {
        for key in keys {
            if let string = value[key].string?.trimmingCharacters(in: .whitespacesAndNewlines), !string.isEmpty { return string }
            let array = value[key].array
            if !array.isEmpty && array.allSatisfy({ $0.string != nil }) { return array.compactMap(\.string).joined(separator: " ") }
        }
        return ""
    }

    private static func shellCommand(_ args: JSONValue) -> String {
        for key in ["command", "cmd", "CommandLine"] where args[key] != .null {
            let command = args[key]
            if let text = command.string { return text }
            let parts = command.array.compactMap(\.string)
            guard parts.count == command.array.count else { return "" }
            if parts.count >= 3 && parts[0].contains(#/(?:^|/)(?:ba|z|da)?sh$/#) && parts[1].wholeMatch(of: /-\w*c/) != nil {
                return parts.dropFirst(2).joined(separator: " ")
            }
            return parts.joined(separator: " ")
        }
        return ""
    }

    private static func patchFiles(_ text: String, cwd: String?, includeDeleted: Bool = true) -> [String] {
        var seen = Set<String>()
        return text.split(whereSeparator: \.isNewline).compactMap { line in
            guard let match = line.wholeMatch(of: /\*\*\* (Update|Add|Delete) File: (.+)/),
                  includeDeleted || match.1 != "Delete" else { return nil }
            let path = shortenPathForDisplay(String(match.2), cwd: cwd)
            return seen.insert(path).inserted ? path : nil
        }
    }

    public static func toolFileTarget(name: String?, input: String, cwd: String? = nil) -> ChatToolFileTarget? {
        guard [.read, .edited, .wrote, .viewed].contains(toolCategory(name: name)) else { return nil }
        let args = parse(input)?.value ?? .null
        var path = field(args, "file_path", "filePath", "path", "Path", "AbsolutePath", "TargetFile", "notebook_path")
        if path.isEmpty && name == "apply_patch" {
            let patch = args == .null ? input : field(args, "input", "patch")
            path = patchFiles(patch, cwd: nil, includeDeleted: false).first ?? ""
        }
        guard !path.isEmpty, !path.contains(where: \.isNewline), !path.contains(",") else { return nil }
        let absolute: String
        if !path.hasPrefix("/"), let cwd, !cwd.isEmpty {
            absolute = normalizeSlash(cwd) + "/" + (path.hasPrefix("./") ? String(path.dropFirst(2)) : path)
        } else { absolute = path }
        let number = ["StartLine", "start_line", "line", "offset"].lazy.map { args[$0] }.first { $0 != .null }?.number
        let line = number.flatMap { $0.isFinite && $0 >= 1 ? Int(exactly: $0.rounded(.down)) : nil }
        return .init(absolutePath: absolute, displayPath: shortenPathForDisplay(path, cwd: cwd), line: line)
    }

    public static func toolInlineDiff(name: String?, input: String, cwd: String? = nil) -> ChatToolInlineDiff? {
        let args = parse(input)?.value ?? .null
        if name == "apply_patch" {
            let patch = args == .null ? input : field(args, "input", "patch")
            guard patch.contains(where: { !$0.isWhitespace }) else { return nil }
            let files = patchFiles(patch, cwd: cwd).joined(separator: ", ")
            return .init(path: files.isEmpty ? nil : files, patch: patch, oldText: nil, newText: nil)
        }
        let file = shortenPathForDisplay(field(args, "file_path", "filePath", "path", "Path", "TargetFile"), cwd: cwd)
        let path = file.isEmpty ? nil : file
        if let patch = args["patch"].string, patch.contains(where: { !$0.isWhitespace }) {
            return .init(path: path, patch: patch, oldText: nil, newText: nil)
        }
        for (before, after) in [("old_string", "new_string"), ("TargetContent", "ReplacementContent")] {
            if args[before].string != nil || args[after].string != nil {
                return .init(path: path, patch: nil, oldText: args[before].string ?? "", newText: args[after].string ?? "")
            }
        }
        return nil
    }

    public static func summarizeToolRun(_ row: ChatProcessRow, zh: Bool) -> String {
        var counts: [ChatToolVerb: Int] = [:]
        for case .tool(let tool) in row.items { counts[toolCategory(name: tool.event.name), default: 0] += 1 }
        let units: [(ChatToolVerb, String, String, String)] = [
            (.ran, "条命令", "command", "commands"), (.read, "个文件", "file", "files"),
            (.edited, "个文件", "file", "files"), (.wrote, "个文件", "file", "files"),
            (.searched, "次", "search", "searches"), (.listed, "次", "dir", "dirs"),
            (.fetched, "次", "page", "pages"), (.searchedWeb, "次", "query", "queries"),
            (.subagent, "次", "subagent", "subagents"),
        ]
        var parts: [String] = []
        for (verb, unit, singular, plural) in units {
            guard let count = counts.removeValue(forKey: verb) else { continue }
            let suffix = zh ? unit : count == 1 ? singular : plural
            parts.append("\(verb.label(zh: zh)) \(count) \(suffix)")
        }
        let other = counts.values.reduce(0, +)
        if other > 0 { parts.append(zh ? "其他 \(other) 步" : "\(other) other") }
        let prefix = row.running
            ? (zh ? "正在执行 \(row.toolCount) 步" : "Running \(row.toolCount) steps")
            : (zh ? "执行了 \(row.toolCount) 步" : "\(row.toolCount) tool calls")
        return ([prefix] + parts.prefix(3)).joined(separator: " · ")
    }

    /// Read only literal arguments from a complete tools.name(...) call. The
    /// original source remains available in the expanded input.
    private static let wrappedCall = try! NSRegularExpression(
        pattern: #"\btools\.(\w+)\s*\(\s*(\{[\s\S]*?\}|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)\s*\)"#
    )
    private static let literal = try! NSRegularExpression(
        pattern: #"(?:^|[{,])\s*(?:(?:"(\w+)"|'(\w+)'|(\w+))\s*:\s*)?("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)(?=\s*[,}]|\s*$)"#
    )

    private static func wrappedToolCall(_ source: String) -> (name: String, args: JSONValue)? {
        guard source.contains("tools."),
              let match = wrappedCall.firstMatch(in: source, range: NSRange(source.startIndex..., in: source)),
              let name = Range(match.range(at: 1), in: source),
              let range = Range(match.range(at: 2), in: source) else { return nil }
        let body = String(source[range])
        var fields: [String: JSONValue] = [:]
        for item in literal.matches(in: body, range: NSRange(body.startIndex..., in: body)) {
            let key = (1...3).compactMap { Range(item.range(at: $0), in: body).map { String(body[$0]) } }.first ?? "input"
            guard let valueRange = Range(item.range(at: 4), in: body) else { continue }
            let value = body[valueRange]
            if value.hasPrefix("`") && value.contains("${") { continue }
            if value.hasPrefix("\"") {
                if let decoded = try? JSONDecoder().decode(String.self, from: Data(value.utf8)) { fields[key] = .string(decoded) }
            } else {
                let escapes: [Character: Character] = ["n": "\n", "r": "\r", "t": "\t", "'": "'", "\"": "\"", "`": "`", "\\": "\\"]
                var result = ""
                var chars = value.dropFirst().dropLast().makeIterator()
                while let char = chars.next() {
                    if char == "\\", let next = chars.next() {
                        if let escaped = escapes[next] { result.append(escaped) }
                        else { result.append(char); result.append(next) }
                    } else { result.append(char) }
                }
                fields[key] = .string(result)
            }
        }
        return (String(source[name]), .object(fields))
    }

    private static func looksLikeScript(_ text: String) -> Bool {
        text.contains(#/[\r\n]|=>|\b(?:await|const|let|var|return|import|throw)\s|\bfunction\s*[\w$]*\s*\(|\b(?:tools|ALL_TOOLS|console|JSON|Promise)\s*\.|^\s*[\w$.]+\s*\(/#)
    }

    public static func toolSummary(
        name: String?, input: String, zh: Bool, cwd: String? = nil
    ) -> (verb: String, target: String) {
        let tool = name ?? ""
        let parsed = parse(input)
        let args = parsed?.value ?? .null
        let category = toolCategory(name: name)
        func pick(_ verb: ChatToolVerb, _ target: String) -> (String, String) {
            (verb.label(zh: zh), clip(firstLine(target)))
        }
        func path(_ verb: ChatToolVerb, _ target: String) -> (String, String) {
            pick(verb, shortenPathForDisplay(target, cwd: cwd))
        }
        func command(_ raw: String) -> (String, String) {
            pick(.ran, unwrapShellCommand(raw, cwd: cwd))
        }
        func fallback(_ value: String) -> String { value.isEmpty ? firstLine(input) : value }
        switch category {
        case .ran:
            if tool == "write_stdin" { return pick(.ran, field(args, "chars", "session_id")) }
            let script = shellCommand(args)
            if !script.isEmpty { return command(script) }
            if tool == "exec" { break }
            let other = field(args, "command", "CommandLine", "cmd", "description")
            return command(tool == "Bash" || tool == "BashOutput" ? other : fallback(other))
        case .read, .edited, .wrote, .viewed:
            if tool == "apply_patch" {
                let patch = args == .null ? input : field(args, "input", "patch")
                return pick(.edited, fallback(patchFiles(patch, cwd: cwd).joined(separator: ", ")))
            }
            let raw = field(args, "file_path", "filePath", "path", "Path", "AbsolutePath", "TargetFile", "notebook_path")
            let claude = ["Read", "Edit", "MultiEdit", "NotebookEdit", "Write"].contains(tool)
            return path(category, claude ? raw : fallback(raw))
        case .searched:
            let target = shortenPathForDisplay(field(args, "path", "Path", "SearchPath", "SearchDirectory", "glob"), cwd: cwd)
            let value = [field(args, "pattern", "Pattern", "query", "Query"), target].filter { !$0.isEmpty }.joined(separator: "  ")
            return pick(category, tool == "Grep" ? value : fallback(value))
        case .listed: return path(category, field(args, "pattern", "path"))
        case .fetched:
            let url = field(args, "url", "Url")
            return pick(category, tool == "WebFetch" ? url : fallback(url))
        case .searchedWeb:
            let query = field(args, "query", "Query")
            return pick(category, tool == "WebSearch" ? query : fallback(query))
        case .subagent: return pick(category, field(args, "description", "prompt"))
        case .todos: return pick(category, "")
        case .plan: return pick(category, tool == "update_plan" ? field(args, "explanation") : "")
        case .asked: return pick(category, field(args["questions"].array.first ?? .null, "question", "header"))
        case .called: break
        }
        if tool == "mcpToolCall" {
            let label = [field(args, "server"), field(args, "tool", "name")].filter { !$0.isEmpty }.joined(separator: " · ")
            return pick(.called, fallback(label))
        }
        if let mcp = tool.wholeMatch(of: /mcp__(.+?)__(.+)/) { return pick(.called, "\(mcp.1) · \(mcp.2)") }
        var first = field(args, "CommandLine", "command", "cmd", "file_path", "filePath", "path", "Path", "query", "url")
        if let parsed, case .object(let values) = args {
            if first.isEmpty {
                // Dictionary iteration order is not wire order.
                first = values.compactMap { key, item -> (String.Index, String)? in
                    guard let value = item.string, !firstLine(value).isEmpty,
                          let position = parsed.source.range(of: "\"\(key)\"") else { return nil }
                    return (position.lowerBound, value)
                }.min { $0.0 < $1.0 }?.1 ?? ""
            }
        } else { first = input }
        let code = field(args, "code", "script", "js")
        let source = code.isEmpty ? first : code
        if let call = wrappedToolCall(source) {
            let script = shellCommand(call.args)
            if !script.isEmpty { return command(script) }
            let file = field(call.args, "path", "file_path", "filePath", "Path", "AbsolutePath", "TargetFile")
            if call.name == "apply_patch" {
                let files = patchFiles(field(call.args, "input", "patch"), cwd: cwd)
                return pick(.edited, files.isEmpty ? shortenPathForDisplay(file, cwd: cwd) : files.joined(separator: ", "))
            }
            return file.isEmpty ? pick(.called, "") : path(toolCategory(name: call.name), file)
        }
        if source.range(of: #"\bALL_TOOLS\b"#, options: .regularExpression) != nil { return zh ? ("检查", "可用工具") : ("Inspect", "available tools") }
        if looksLikeScript(first) || looksLikeScript(tool) || looksLikeScript(source) { return pick(.called, "") }
        if tool == "exec" { return command(first) }
        let verb = firstLine(tool), target = unwrapShellCommand(firstLine(first), cwd: cwd)
        if !verb.isEmpty && !target.isEmpty && (verb.contains(target) || target.contains(verb)) {
            return pick(.called, unwrapShellCommand(target.utf16.count >= verb.utf16.count ? target : verb, cwd: cwd))
        }
        if verb.utf16.count > 40 { return pick(.called, unwrapShellCommand(verb, cwd: cwd)) }
        return (verb.isEmpty ? ChatToolVerb.called.label(zh: zh) : verb, clip(target))
    }

    public static func toolInputText(name: String?, input: String) -> String {
        guard let parsed = parse(input) else { return input }
        let args = parsed.value
        if name == "Bash", let command = args["command"].string { return command }
        let command = shellCommand(args)
        if !command.isEmpty && toolCategory(name: name) == .ran && name != "write_stdin" { return command }
        if name == "apply_patch", let patch = args["input"].string { return patch }
        // Keep the provider's key order and do not rewrite punctuation inside strings.
        return prettyJSON(parsed.source)
    }

    private static func prettyJSON(_ source: String) -> String {
        var result = "", indent = ""
        var quoted = false, escaped = false
        var last: Character?
        for char in source {
            if quoted {
                result.append(char)
                if !escaped && char == "\"" { quoted = false }
                escaped = !escaped && char == "\\"
                continue
            }
            if char.isWhitespace { continue }
            let opening = last == "{" || last == "["
            let closing = char == "}" || char == "]"
            if closing { indent = String(indent.dropLast(2)) }
            if last == "," || opening != closing { result += "\n" + indent }
            if char == "{" || char == "[" { indent += "  " }
            quoted = char == "\""
            result.append(char)
            if char == ":" { result.append(" ") }
            last = char
        }
        return result
    }
}

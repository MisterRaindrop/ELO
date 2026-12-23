import Foundation

public struct SessionCheckpoint: Identifiable, Equatable, Sendable {
    public var id: String { messageID }
    public let turnIndex: Int
    public let promptSummary: String
    public let assistantSummary: String?
    public let toolCount: Int
    public let touchedFiles: [String]
    public let timestamp: Date?
    public let messageID: String
}

public enum SessionTimelineBuilder {
    public static func build(
        transcript: AgentTranscript, timestampsByMessageID: [String: Date] = [:]
    ) -> [SessionCheckpoint] {
        build(entries: transcript.entries, timestampsByMessageID: timestampsByMessageID)
    }

    /// Turn numbers are relative to the supplied transcript window. A partial
    /// turn preceding the first user message has no checkpoint or jump target.
    public static func build(
        entries: [AgentTranscriptEntry], timestampsByMessageID: [String: Date] = [:]
    ) -> [SessionCheckpoint] {
        let anchors = ChatOutline.jumpAnchors(in: entries)
        return anchors.enumerated().map { offset, anchor in
            let end = offset + 1 < anchors.count ? anchors[offset + 1].index : entries.endIndex
            var files: [String] = []
            var seen = Set<String>()
            var summary: String?
            var toolCount = 0
            for entry in entries[(anchor.index + 1)..<end] {
                let paths: [String]
                switch entry.kind {
                case "assistant":
                    let text = entry.text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
                    if !text.isEmpty {
                        summary = text.count <= 160 ? text : String(text.prefix(159)) + "…"
                    }
                    paths = FileCitationParser.extract(from: entry.text).map(\.path)
                case "tool":
                    toolCount += 1
                    paths = toolPaths(entry)
                default:
                    continue
                }
                for path in paths {
                    let normalized = TerminalFilePathDetector.resolvePath(path, workingDirectory: "")
                    if normalized != ".", seen.insert(normalized).inserted { files.append(normalized) }
                }
            }
            return SessionCheckpoint(
                turnIndex: offset + 1, promptSummary: anchor.preview, assistantSummary: summary,
                toolCount: toolCount, touchedFiles: files, timestamp: timestampsByMessageID[anchor.entryID],
                messageID: anchor.entryID
            )
        }
    }

    private static let patchHeaders = ["*** Update File: ", "*** Add File: ", "*** Delete File: ", "*** Move to: "]
    private static let pathKeys = ["file_path", "path", "notebook_path", "target_file", "filePath"]
    private static let searchTools: Set<String> = ["ls", "list_directory", "glob", "grep", "search", "rg"]

    private static func toolPaths(_ entry: AgentTranscriptEntry) -> [String] {
        let input = entry.text
        let object = try? JSONDecoder().decode(JSONValue.self, from: Data(input.utf8))
        let argv = object?["command"].array.compactMap(\.string) ?? []
        let shellPatch = argv.first == "apply_patch" ? argv.dropFirst().first : nil
        let patch = shellPatch ?? object?["patch"].string ?? object?["input"].string ?? object?.string ?? input
        if patch.hasPrefix("*** Begin Patch") {
            return patch.split(whereSeparator: \.isNewline).compactMap { line in
                guard let header = patchHeaders.first(where: { line.hasPrefix($0) }) else { return nil }
                return explicitPath(String(line.dropFirst(header.count)))
            }
        }
        guard let object else { return FileCitationParser.extract(from: input).map(\.path) }

        let paths = pathKeys.compactMap { key -> String? in
            guard let path = object[key].string else { return nil }
            if key == "path", searchTools.contains(entry.name.lowercased()) {
                // Search tools usually use this field for the search directory.
                return TerminalFilePathDetector.isSupportedFile(path) ? path : nil
            }
            return path
        }
            + ["paths", "files"].flatMap { key in
                object[key].array.compactMap { file in file.string ?? pathKeys.compactMap { file[$0].string }.first }
            }
        let command = object["cmd"].string ?? object["command"].string ?? object.string ?? argv.joined(separator: " ")
        return paths.compactMap(explicitPath) + FileCitationParser.extract(from: command).map(\.path)
    }

    private static func explicitPath(_ input: String) -> String? {
        let path = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if let citation = FileCitationParser.extract(from: "`\(path)`").first, citation.rawText == path {
            return citation.path
        }
        guard !path.isEmpty, !path.contains("://"), !path.contains(where: \.isNewline) else { return nil }
        return path
    }
}

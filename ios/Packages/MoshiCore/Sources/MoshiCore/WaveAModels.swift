import CryptoKit
import Foundation

public struct SessionImageThumbnailResponse: Codable, Equatable, Sendable {
    public let mimeType: String
    public let width: Int
    public let height: Int
    public let data: String
    public let sha256: String
}

public struct RemoteFileWriteResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let path: String
    public let sha256: String
    public let bytes: Int
}

public enum WaveAModels {
    public struct SessionCheckpoint: Identifiable, Codable, Equatable, Sendable {
        public let id: String
        public let sessionId: String
        public let hostId: String
        public let directory: String
        public let repositoryRoot: String?
        public let treeHash: String
        public let branch: String
        public let label: String
        public let createdAt: Double
        public let summary: String

        public init(
            id: String,
            sessionId: String,
            hostId: String,
            directory: String,
            repositoryRoot: String? = nil,
            treeHash: String,
            branch: String,
            label: String,
            createdAt: Double,
            summary: String
        ) {
            self.id = id
            self.sessionId = sessionId
            self.hostId = hostId
            self.directory = directory
            self.repositoryRoot = repositoryRoot
            self.treeHash = treeHash
            self.branch = branch
            self.label = label
            self.createdAt = createdAt
            self.summary = summary
        }
    }
}

public struct SessionCheckpointListResponse: Codable, Equatable, Sendable {
    public let checkpoints: [WaveAModels.SessionCheckpoint]
}

public struct SessionCheckpointCreateResponse: Codable, Equatable, Sendable {
    public let checkpoint: WaveAModels.SessionCheckpoint
}

public struct SessionCheckpointDiffResponse: Codable, Equatable, Sendable {
    public let checkpoint: WaveAModels.SessionCheckpoint
    public let filesChanged: Int
    public let insertions: Int
    public let deletions: Int
    public let diff: String
    public let truncated: Bool
}

public struct SessionCheckpointRestoreResponse: Codable, Equatable, Sendable {
    public let restored: WaveAModels.SessionCheckpoint
    public let safetyBackup: WaveAModels.SessionCheckpoint?
}

public enum InlineDiffReviewHelper {
    public enum QuickAction: String, CaseIterable, Sendable {
        case explain, addTests, revertFile
    }

    public static func fileSection(at index: Int, in lines: [AgentDiffLine]) -> (path: String?, rows: Range<Int>)? {
        guard lines.indices.contains(index) else { return nil }
        let header = lines[...index].lastIndex { $0.kind == .file }
        let start = header.map { $0 + 1 } ?? lines.startIndex
        let end = lines[(index + 1)...].firstIndex { $0.kind == .file } ?? lines.endIndex
        return (header.map { lines[$0].text }, start..<end)
    }

    /// The selection uses zero-based indices in `lines`. The annotation uses one-based diff row numbers.
    public static func annotation(
        filePath: String, lines: [AgentDiffLine], selectedRange: ClosedRange<Int>, comment: String
    ) -> DiffLineAnnotation? {
        let comment = comment.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !comment.isEmpty,
              lines.indices.contains(selectedRange.lowerBound),
              lines.indices.contains(selectedRange.upperBound),
              !lines[selectedRange].dropFirst().contains(where: { $0.kind == .file }) else { return nil }

        let snippetLines = lines[selectedRange].compactMap(prefixedLine)
        guard !snippetLines.isEmpty else { return nil }
        return DiffLineAnnotation(
            filePath: filePath, startLine: selectedRange.lowerBound + 1, endLine: selectedRange.upperBound + 1,
            snippetLines: snippetLines, comment: comment
        )
    }

    public static func quickActionPrompt(kind: QuickAction, filePath: String, diffLines: [AgentDiffLine], rowOffset: Int = 0) -> String {
        let instruction = switch kind {
        case .explain: "请解释此文件的改动、改动原因和影响。"
        case .addTests: "请为此文件的改动补充测试，覆盖关键行为和边界条件。"
        case .revertFile: "请仅撤销这次变更对该文件的修改。"
        }

        let snippetLines = diffLines.compactMap(prefixedLine)
        guard !snippetLines.isEmpty else { return "文件：\(filePath)\n\n\(instruction)" }
        let review = DiffLineAnnotation(
            filePath: filePath, startLine: rowOffset + 1, endLine: rowOffset + diffLines.count, snippetLines: snippetLines, comment: instruction
        )
        return DiffReviewPromptBuilder.buildPrompt(annotations: [review])
    }

    public static func sha256Hex(ofUTF8 string: String) -> String {
        SHA256.hash(data: Data(string.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private static func prefixedLine(_ line: AgentDiffLine) -> String? {
        switch line.kind {
        case .added: "+" + line.text
        case .removed: "-" + line.text
        case .context: " " + line.text
        case .file: nil
        }
    }
}

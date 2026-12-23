import Foundation
import Testing
@testable import MoshiCore

struct WaveAModelsTests {
    @Test func decodesImageThumbnail() throws {
        let json = #"{"mimeType":"image/png","width":320,"height":180,"data":"aW1hZ2U=","sha256":"image-digest"}"#
        let response = try decode(SessionImageThumbnailResponse.self, json)

        #expect(response.mimeType == "image/png")
        #expect(response.width == 320)
        #expect(response.height == 180)
        #expect(response.data == "aW1hZ2U=")
        #expect(response.sha256 == "image-digest")
    }

    @Test func decodesRemoteFileWrite() throws {
        let json = #"{"ok":true,"path":"/repo/说明.md","sha256":"file-digest","bytes":10}"#
        let response = try decode(RemoteFileWriteResponse.self, json)

        #expect(response.ok)
        #expect(response.path == "/repo/说明.md")
        #expect(response.sha256 == "file-digest")
        #expect(response.bytes == 10)
    }

    @Test func decodesCheckpointListAndEveryCheckpointField() throws {
        let json = #"{"checkpoints":[\#(checkpointJSON(id: "cp-1"))]}"#
        let response = try decode(SessionCheckpointListResponse.self, json)

        #expect(response.checkpoints.count == 1)
        let checkpoint = try #require(response.checkpoints.first)
        #expect(checkpoint.id == "cp-1")
        #expect(checkpoint.sessionId == "session-123")
        #expect(checkpoint.hostId == "host-456")
        #expect(checkpoint.directory == "/repo/设计")
        #expect(checkpoint.treeHash == "8f76025b91e2c31bbb926968e36b60e698d379c2")
        #expect(checkpoint.branch == "feature/wave-a")
        #expect(checkpoint.label == "审核前")
        #expect(checkpoint.createdAt == 1_786_200_012_345.5)
        #expect(checkpoint.summary == "2 files changed")
        #expect(try decode(SessionCheckpointListResponse.self, #"{"checkpoints":[]}"#).checkpoints.isEmpty)
    }

    @Test func decodesCheckpointCreate() throws {
        let fixture = checkpointJSON(id: "cp-created")
        let response = try decode(SessionCheckpointCreateResponse.self, #"{"checkpoint":\#(fixture)}"#)

        #expect(response.checkpoint == (try decode(WaveAModels.SessionCheckpoint.self, fixture)))
    }

    @Test func decodesCheckpointDiff() throws {
        let fixture = checkpointJSON(id: "cp-diff")
        let json = #"{"checkpoint":\#(fixture),"filesChanged":2,"insertions":3,"deletions":1,"diff":"@@ -1 +1 @@\n-old\n+new\n","truncated":true}"#
        let response = try decode(SessionCheckpointDiffResponse.self, json)

        #expect(response.checkpoint == (try decode(WaveAModels.SessionCheckpoint.self, fixture)))
        #expect(response.filesChanged == 2)
        #expect(response.insertions == 3)
        #expect(response.deletions == 1)
        #expect(response.diff == "@@ -1 +1 @@\n-old\n+new\n")
        #expect(response.truncated)
    }

    @Test func decodesCheckpointRestoreWithSafetyBackup() throws {
        let restored = checkpointJSON(id: "cp-restored")
        let backup = checkpointJSON(id: "cp-backup")
        let json = #"{"restored":\#(restored),"safetyBackup":\#(backup)}"#
        let response = try decode(SessionCheckpointRestoreResponse.self, json)

        #expect(response.restored == (try decode(WaveAModels.SessionCheckpoint.self, restored)))
        #expect(response.safetyBackup == (try decode(WaveAModels.SessionCheckpoint.self, backup)))
    }

    @Test func decodesCheckpointRestoreWhenSafetyBackupIsMissingOrNull() throws {
        let fixture = checkpointJSON(id: "cp-restored")
        let restored = try decode(WaveAModels.SessionCheckpoint.self, fixture)
        for json in [#"{"restored":\#(fixture)}"#, #"{"restored":\#(fixture),"safetyBackup":null}"#] {
            let response = try decode(SessionCheckpointRestoreResponse.self, json)

            #expect(response.restored == restored)
            #expect(response.safetyBackup == nil)
        }
    }

    @Test func annotationUsesInclusiveDiffRowsAndPreservesPrefixes() throws {
        let lines: [AgentDiffLine] = [
            .init(kind: .file, text: "Sources/入口.swift"),
            .init(kind: .context, text: "  if enabled {"),
            .init(kind: .removed, text: "    runOld()"),
            .init(kind: .added, text: "    runNew()"),
            .init(kind: .context, text: "  }"),
        ]

        let item = try #require(InlineDiffReviewHelper.annotation(
            filePath: "Sources/入口.swift", lines: lines, selectedRange: 1...3,
            comment: " \t请补一条测试。\n覆盖空输入。\n "
        ))
        #expect(item.filePath == "Sources/入口.swift")
        #expect(item.startLine == 2)
        #expect(item.endLine == 4)
        #expect(item.snippetLines == ["   if enabled {", "-    runOld()", "+    runNew()"])
        #expect(item.comment == "请补一条测试。\n覆盖空输入。")
    }

    @Test func annotationSupportsASingleEmptyDiffLineAndOmitsFileHeaders() throws {
        let lines: [AgentDiffLine] = [.init(kind: .file, text: "a.swift"), .init(kind: .added, text: "")]
        let singleLine = try #require(InlineDiffReviewHelper.annotation(
            filePath: "a.swift", lines: lines, selectedRange: 1...1, comment: "检查空行。"
        ))
        #expect(singleLine.startLine == 2)
        #expect(singleLine.endLine == 2)
        #expect(singleLine.snippetLines == ["+"])

        let withHeader = try #require(InlineDiffReviewHelper.annotation(
            filePath: "a.swift", lines: lines, selectedRange: 0...1, comment: "检查空行。"
        ))
        #expect(withHeader.startLine == 1)
        #expect(withHeader.endLine == 2)
        #expect(withHeader.snippetLines == ["+"])
    }

    @Test func annotationRejectsBlankCommentsAndSelectionsWithoutValidDiffRows() {
        let lines: [AgentDiffLine] = [.init(kind: .file, text: "a.swift"), .init(kind: .added, text: "let value = 1")]
        #expect(InlineDiffReviewHelper.annotation(filePath: "a.swift", lines: lines, selectedRange: 1...1, comment: " \n\t ") == nil)
        #expect(InlineDiffReviewHelper.annotation(filePath: "a.swift", lines: [], selectedRange: 0...0, comment: "检查。") == nil)
        for range in [0...0, -1...1, 1...2, Int.max...Int.max] {
            #expect(InlineDiffReviewHelper.annotation(filePath: "a.swift", lines: lines, selectedRange: range, comment: "检查。") == nil)
        }
    }

    @Test func reviewOfTheSecondPatchFileExcludesRowsFromTheFirst() throws {
        let patch = """
            *** Begin Patch
            *** Update File: first.swift
            @@
            -old first
            +new first
            *** Add File: second 文件.swift
            +new second
            *** End Patch
            """
        let lines = AgentToolSummary(name: "apply_patch", input: patch).diff
        let section = try #require(InlineDiffReviewHelper.fileSection(at: 5, in: lines))
        #expect(section.path == "second 文件.swift")
        #expect(section.rows == 5..<6)
        #expect(InlineDiffReviewHelper.annotation(filePath: "first.swift", lines: lines, selectedRange: 3...5, comment: "review") == nil)
        let prompt = InlineDiffReviewHelper.quickActionPrompt(
            kind: .revertFile, filePath: try #require(section.path), diffLines: Array(lines[section.rows]), rowOffset: section.rows.lowerBound
        )
        #expect(prompt.contains("second 文件.swift:L6\n"))
        #expect(prompt.contains("+new second"))
        #expect(!prompt.contains("first"))
    }

    @Test(arguments: InlineDiffReviewHelper.QuickAction.allCases)
    func quickActionsIncludeTheExactPathAndBoundTheNumberOfDiffLines(kind: InlineDiffReviewHelper.QuickAction) {
        let path = "Sources/功能 /入口.swift"
        let lines = (1...30).map { AgentDiffLine(kind: .added, text: "change \($0)") }
        let instruction = switch kind {
        case .explain: "请解释此文件的改动"
        case .addTests: "请为此文件的改动补充测试"
        case .revertFile: "请仅撤销这次变更对该文件的修改"
        }
        let prompt = InlineDiffReviewHelper.quickActionPrompt(kind: kind, filePath: path, diffLines: lines)

        #expect(prompt.contains("### \(path):L1-L30"))
        #expect(prompt.contains("```diff\n+change 1\n"))
        #expect(prompt.contains("+change 24\n```"))
        #expect(!prompt.contains("+change 25\n"))
        #expect(prompt.contains("（diff 片段已截断）"))
        #expect(prompt.contains(instruction))
    }

    @Test func quickActionBoundsDiffBytesAtAUTF8Boundary() {
        let content = String(repeating: "x", count: 2_398) + "🙂omitted"
        let lines: [AgentDiffLine] = [.init(kind: .added, text: content)]
        let prompt = InlineDiffReviewHelper.quickActionPrompt(kind: .explain, filePath: "a.swift", diffLines: lines)

        #expect(prompt.contains("（diff 片段已截断）"))
        #expect(prompt.utf8.count < 2_600)
        #expect(!prompt.contains("�"))
        #expect(!prompt.contains("omitted"))
    }

    @Test func quickActionWithNoDiffStillIdentifiesTheFile() {
        let prompt = InlineDiffReviewHelper.quickActionPrompt(kind: .revertFile, filePath: "Sources/a.swift", diffLines: [])

        #expect(prompt.contains("文件：Sources/a.swift"))
        #expect(prompt.contains("请仅撤销这次变更对该文件的修改"))
        #expect(!prompt.contains("```diff"))
    }

    @Test(arguments: [
        ("", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
        ("abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
        ("你好🙂", "b2cfe03dfa743d80691190c5800deaf375b6a7058806f88d256c0ace8bc4b51e"),
        ("é", "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c"),
        ("e\u{301}", "bf12767b0f2a56b2190075bae8169f656e3ce8d6357d4aff184bc6c7ea48f9f6"),
        ("line\r\n", "893e89e669b5a4f9e5136d565f51e341a0c5e5531816c9c1a806d90df66a45f4"),
    ])
    func hashesExactUTF8Bytes(input: String, expected: String) {
        #expect(InlineDiffReviewHelper.sha256Hex(ofUTF8: input) == expected)
    }

    private func checkpointJSON(id: String) -> String {
        #"{"id":"\#(id)","sessionId":"session-123","hostId":"host-456","directory":"/repo/设计","treeHash":"8f76025b91e2c31bbb926968e36b60e698d379c2","branch":"feature/wave-a","label":"审核前","createdAt":1786200012345.5,"summary":"2 files changed"}"#
    }

    private func decode<Value: Decodable>(_ type: Value.Type, _ json: String) throws -> Value {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }
}

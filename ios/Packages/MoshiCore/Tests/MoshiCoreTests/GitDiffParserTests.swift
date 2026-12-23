import Testing
@testable import MoshiCore

struct GitDiffParserTests {
    @Test func parsesHeadersAndNumberedLinesAcrossHunks() throws {
        let diff = GitDiffParser.parse("""
        diff --git a/example.txt b/example.txt
        index 123..456 100644
        --- a/example.txt
        +++ b/example.txt
        @@ -4,3 +4,4 @@ method
         start
        -before
        +after
        +extra
         end
        @@ -15 +16 @@
        -old
        +new
        \\ No newline at end of file
        """)
        let file = try #require(diff.files.first)
        #expect(file.headers.count == 4)
        #expect(file.hunks.count == 2)
        #expect(file.hunks[0].lines.map(\.oldNumber) == [4, 5, nil, nil, 6])
        #expect(file.hunks[0].lines.map(\.newNumber) == [4, nil, 5, 6, 7])
        #expect(file.hunks[1].lines.map(\.kind) == [.deletion, .addition, .annotation])
        #expect(file.hunks[1].oldCount == 1 && file.hunks[1].newCount == 1)
        #expect(diff.additions == 3 && diff.deletions == 2)
    }

    @Test func handlesEmptySidesBinaryRenameAndTruncatedFiles() throws {
        let diff = GitDiffParser.parse("""
        diff --git a/old.md b/new.md
        similarity index 100%
        rename from old.md
        rename to new.md
        diff --git a/example.bin b/example.bin
        Binary files /dev/null and b/example.bin differ
        diff --git a/example.md b/example.md
        @@ -0,0 +1,3 @@
        +++ still an addition
        +
        """)
        #expect(diff.files.count == 3)
        #expect(diff.files[0].hunks.isEmpty && diff.files[1].hunks.isEmpty)
        let hunk = try #require(diff.files[2].hunks.first)
        #expect(hunk.lines.map(\.newNumber) == [1, 2])
        #expect(hunk.lines.allSatisfy { $0.oldNumber == nil })
        #expect(diff.additions == 2 && diff.deletions == 0)
        #expect(GitDiffParser.parse("").files.isEmpty)
    }
}

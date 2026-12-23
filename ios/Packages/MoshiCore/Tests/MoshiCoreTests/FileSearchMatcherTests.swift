import MoshiCore
import Testing

struct FileSearchMatcherTests {
    @Test func ranksEachMatchCategoryAboveTheNext() {
        let ordered = ["docs/kit", "src/KitBuilder.swift", "src/Toolkit.swift", "kit/support.swift", "src/KeepItTogether.swift"]
        let scores = ordered.compactMap { FileSearchMatcher.score(path: $0, query: "KiT") }
        #expect(scores.count == ordered.count)
        #expect(zip(scores, scores.dropFirst()).allSatisfy { $0 > $1 })
        #expect(FileSearchMatcher.rank(Array(ordered.reversed()) + ["notes.txt"], query: " KiT ") == ordered)
        #expect(FileSearchMatcher.score(path: "notes.txt", query: "kit") == nil)
    }

    @Test func searchesUnicodeNamesAndRecognizesBothPathSeparators() {
        #expect(FileSearchMatcher.rank(["Sources/界面.swift", "Notes/设计草稿.md"], query: "界面") == ["Sources/界面.swift"])
        #expect(FileSearchMatcher.score(path: "src/Cafe\u{0301}.swift", query: "CAFÉ.SWIFT") ==
            FileSearchMatcher.score(path: "src/Café.swift", query: "café.swift"))
        #expect(FileSearchMatcher.score(path: #"C:\src\App.swift"#, query: "App.swift") ==
            FileSearchMatcher.score(path: "C:/src/App.swift", query: "App.swift"))
        #expect(FileSearchMatcher.rank([#"C:\src\App.swift"#], query: "src/App") == [#"C:\src\App.swift"#])
    }

    @Test func respectsStableTiesAndResultLimits() {
        let paths = (1...60).map { "\($0)/App.swift" }
        #expect(FileSearchMatcher.rank(paths, query: "app.swift") == Array(paths.prefix(50)))
        #expect(FileSearchMatcher.rank(paths, query: "app.swift", limit: 2) == Array(paths.prefix(2)))
        #expect(FileSearchMatcher.rank(paths, query: "app.swift", limit: 0).isEmpty)
        #expect(FileSearchMatcher.rank(paths, query: "", limit: -1).isEmpty)
        #expect(FileSearchMatcher.rank(paths, query: " \n\t", limit: 2) == Array(paths.prefix(2)))
        #expect(FileSearchMatcher.score(path: paths[0], query: " \t ") == 0)
    }
}

import Foundation
import MoshiCore
import Testing

struct DiffReviewPromptTests {
    @Test func preservesReviewOrderLocationsSnippetsAndComments() throws {
        let first = DiffLineAnnotation(
            id: "review-1", filePath: "Sources/App.swift", startLine: 10, endLine: 15,
            snippetLines: ["- return oldValue", "+ return newValue"], comment: "补一个边界检查。\n解释默认值的来源。"
        )
        let second = DiffLineAnnotation(
            filePath: "Tests/AppTests.swift", startLine: 28, endLine: 28,
            snippetLines: ["+ expect(result)"], comment: "请覆盖空输入。"
        )
        let prompt = DiffReviewPromptBuilder.buildPrompt(repository: "  Moshi Hub  ", annotations: [first, second])

        #expect(prompt.contains("仓库：Moshi Hub"))
        #expect(prompt.contains("Sources/App.swift:L10-L15"))
        #expect(prompt.contains("Tests/AppTests.swift:L28\n"))
        #expect(prompt.contains("```diff\n- return oldValue\n+ return newValue\n```"))
        #expect(prompt.contains(first.comment))
        #expect(prompt.hasSuffix(second.comment))
        #expect(!prompt.contains(first.id))
        let data = try JSONEncoder().encode(first)
        #expect(try JSONDecoder().decode(DiffLineAnnotation.self, from: data) == first)
    }

    @Test func omitsEmptyRepositoryAndDoesNotGenerateAnEmptyReview() {
        #expect(DiffReviewPromptBuilder.buildPrompt(annotations: []) == "")
        let annotation = DiffLineAnnotation(
            filePath: "README.md", startLine: 1, endLine: 1, snippetLines: [], comment: "检查标题。"
        )
        let prompt = DiffReviewPromptBuilder.buildPrompt(repository: " \n ", annotations: [annotation])
        #expect(!prompt.contains("仓库："))
        #expect(!prompt.contains("```diff"))
        #expect(prompt.contains(annotation.comment))
    }

    @Test func preventsSnippetLinesFromClosingTheMarkdownFence() {
        let annotation = DiffLineAnnotation(
            filePath: "README.md", startLine: 1, endLine: 2,
            snippetLines: ["  ```", "~~~", "+ Example"], comment: "保留 Markdown 示例。"
        )
        let prompt = DiffReviewPromptBuilder.buildPrompt(annotations: [annotation])
        #expect(prompt.contains("````diff\n  ```\n~~~\n+ Example\n````"))
    }

    @Test func capsLongSnippetsWithoutBreakingUTF8OrDroppingComments() {
        let hugeLine = String(repeating: "x", count: 2_399) + "🙂" + String(repeating: "discard", count: 20_000)
        let reviews = (1...10).map { index in
            DiffLineAnnotation(filePath: "file\(index)", startLine: index, endLine: index, snippetLines: [hugeLine], comment: "意见 \(index)")
        }
        let prompt = DiffReviewPromptBuilder.buildPrompt(annotations: reviews)
        #expect(prompt.utf8.count < 13_500)
        #expect(!prompt.contains("�"))
        #expect(!prompt.contains("discard"))
        #expect(prompt.contains("（diff 片段已截断）"))
        #expect(prompt.contains("（diff 片段已省略）"))
        for review in reviews {
            #expect(prompt.contains("\(review.filePath):L\(review.startLine)\n"))
            #expect(prompt.contains("审查意见：\n\(review.comment)"))
        }
    }

    @Test func capsNumberOfSnippetLines() {
        let review = DiffLineAnnotation(
            filePath: "Package.swift", startLine: 1, endLine: 100,
            snippetLines: (1...100).map { "+ line \($0)" }, comment: "拆分这次修改。"
        )
        let prompt = DiffReviewPromptBuilder.buildPrompt(annotations: [review])
        #expect(prompt.contains("+ line 24\n"))
        #expect(!prompt.contains("+ line 25\n"))
        #expect(prompt.contains("（diff 片段已截断）"))
    }
}

import XCTest
@testable import Moshi

final class SessionAttachmentParserTests: XCTestCase {
    func testMixedQuotingPreservesOrderAndDeduplicatesPaths() {
        let first = "/Users/dev user/.moshi/uploads/first image.PNG"
        let second = "~/.moshi/uploads/nested/第二张照片.JpEg"
        let third = "/home/dev/.moshi/uploads/third.webp"
        let text = "  '\(first)'\n看看  \"\(second)\"  \(third)\t\"\(first)\"   和  \(third)  "

        let result = SessionAttachmentParser.parse(text)

        XCTAssertEqual(result.cleanText, "看看  和")
        XCTAssertEqual(result.attachments, [
            ParsedUserAttachment(rawPath: first, fileName: "first image.PNG", isImage: true),
            ParsedUserAttachment(rawPath: second, fileName: "第二张照片.JpEg", isImage: true),
            ParsedUserAttachment(rawPath: third, fileName: "third.webp", isImage: true),
        ])
        XCTAssertEqual(result.attachments.map(\.id), [first, second, third])
    }

    func testRecognizesAllImageExtensionsCaseInsensitively() {
        let extensions = ["PNG", "jpg", "JPEG", "WeBP", "HEIC", "heif", "GiF"]
        let fileNames = extensions.map { "image.\($0)" }
        let paths = fileNames.map { "~/.moshi/uploads/\($0)" }
        let result = SessionAttachmentParser.parse(paths.joined(separator: "\n"))

        XCTAssertEqual(result.cleanText, "")
        XCTAssertEqual(result.attachments.map(\.rawPath), paths)
        XCTAssertEqual(result.attachments.map(\.fileName), fileNames)
    }

    func testUploadedPhotoAndFileNamesAreReadable() {
        let uploadID = "0B359BAE-5CEF-47C5-ABA1-C9A4BF856326"
        let photoID = "A3E56F10-6CEF-4BE8-B38B-6CEF8677DF37"
        let photo = "~/.moshi/uploads/\(uploadID)-moshi-photo-\(photoID).HEIC"
        let file = "~/.moshi/uploads/\(uploadID)-my screenshot.PNG"
        let similarPhoto = "~/.moshi/uploads/\(uploadID)-moshi-photo-example.jpg"
        let invalidPrefix = "~/.moshi/uploads/ZB359BAE-5CEF-47C5-ABA1-C9A4BF856326-diagram.png"
        let text = "'\(photo)' '\(file)' \(similarPhoto) \(invalidPrefix)"

        XCTAssertEqual(SessionAttachmentParser.parse(text).attachments.map(\.fileName), [
            "照片.heic",
            "my screenshot.PNG",
            "moshi-photo-example.jpg",
            "ZB359BAE-5CEF-47C5-ABA1-C9A4BF856326-diagram.png",
        ])
    }

    func testShellQuotedApostrophesAndEscapedDoubleQuotesAreDecoded() {
        let rawPath = #"/Users/dev/.moshi/uploads/Jane's "notes".png"#
        let singleQuoted = #"'/Users/dev/.moshi/uploads/Jane'\''s "notes".png'"#
        let doubleQuoted = #""/Users/dev/.moshi/uploads/Jane's \"notes\".png""#

        let result = SessionAttachmentParser.parse("\(singleQuoted) message \(doubleQuoted)")

        XCTAssertEqual(result.cleanText, "message")
        XCTAssertEqual(result.attachments, [
            ParsedUserAttachment(rawPath: rawPath, fileName: #"Jane's "notes".png"#, isImage: true),
        ])
    }

    func testOrdinaryPathsAndNonImageUploadTokensStayInText() {
        let ordinary = [
            "/tmp/photo.png",
            #"'/Users/dev/Other  Pictures/first image.JPG'"#,
            "\"/Users/dev/.moshi/uploads/quarterly  report.pdf\"",
            "~/.moshi/uploads/screenshot.png.bak",
            "~/.moshi/uploads/folder.png/note.txt",
            "~/.moshi/uploads/folder.png/",
            "~/.moshi/uploads/../photo.png",
            "~/.moshi/uploads-backup/photo.png",
            "https://example.com/.moshi/uploads/photo.png",
        ]
        let text = (ordinary + ["~/.moshi/uploads/photo.png"]).joined(separator: "  \n")

        let result = SessionAttachmentParser.parse(text)

        XCTAssertEqual(result.cleanText, ordinary.joined(separator: "  \n"))
        XCTAssertEqual(result.attachments.map(\.rawPath), ["~/.moshi/uploads/photo.png"])
    }

    func testUnquotedPathLeavesAdjacentSentencePunctuation() {
        let result = SessionAttachmentParser.parse("请查看 ~/.moshi/uploads/screenshot.png, 谢谢。")

        XCTAssertEqual(result.cleanText, "请查看, 谢谢。")
        XCTAssertEqual(result.attachments.map(\.rawPath), ["~/.moshi/uploads/screenshot.png"])
    }

    func testEmptyAndPlainTextMessages() {
        XCTAssertEqual(SessionAttachmentParser.parse(" \t\n"),
                       ParsedUserMessage(cleanText: "", attachments: []))
        XCTAssertEqual(SessionAttachmentParser.parse("  看看  这段文字\n"),
                       ParsedUserMessage(cleanText: "看看  这段文字", attachments: []))
    }

    func testUploadedDocumentAndImageKeepTheMessageFormatting() {
        let document = "/Users/dev/.moshi/uploads/0B359BAE-5CEF-47C5-ABA1-C9A4BF856326-report.pdf"
        let image = "/Users/dev/.moshi/uploads/screenshot.png"
        let draft = "Please compare:\n\n    left  right"
        let result = SessionAttachmentParser.parse(
            SessionAttachmentParser.compose(draft: draft, quotedPaths: ["'\(document)'", "'\(image)'"])
        )

        XCTAssertEqual(result.cleanText, draft)
        XCTAssertEqual(result.attachments, [
            ParsedUserAttachment(rawPath: document, fileName: "report.pdf", isImage: false),
            ParsedUserAttachment(rawPath: image, fileName: "screenshot.png", isImage: true),
        ])
    }

    func testComposeTrimsDraftAndKeepsPathsFirstInSuppliedOrder() {
        let first = "'~/.moshi/uploads/first image.png'"
        let second = "\"~/.moshi/uploads/second.jpg\""

        XCTAssertEqual(SessionAttachmentParser.compose(draft: " \n describe  these\n ",
                                                       quotedPaths: [first, " ", second, ""]),
                       "\(first) \(second) describe  these")
    }

    func testComposeHandlesEmptyDraftAndEmptyAttachments() {
        let path = "'~/.moshi/uploads/screenshot.png'"

        XCTAssertEqual(SessionAttachmentParser.compose(draft: "\n ", quotedPaths: [path, "\t"]), path)
        XCTAssertEqual(SessionAttachmentParser.compose(draft: " \n draft \t", quotedPaths: ["", "\n"]), "draft")
        XCTAssertEqual(SessionAttachmentParser.compose(draft: "  ", quotedPaths: []), "")
    }

}

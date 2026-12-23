import Foundation
import UIKit

struct SessionPendingAttachment: Identifiable {
    let id = UUID()
    var thumbnail: UIImage? = nil
    let fileName: String
    let quotedPath: String
    let isImage: Bool
}

struct ParsedUserAttachment: Identifiable, Hashable, Sendable {
    var id: String { rawPath }
    let rawPath: String
    let fileName: String
    let isImage: Bool
}

struct ParsedUserMessage: Equatable, Sendable {
    let cleanText: String
    let attachments: [ParsedUserAttachment]
}

enum SessionAttachmentParser {
    private static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "webp", "heic", "heif", "gif"]
    private static let photoPrefix = "moshi-photo-"
    private static let uploadsDirectory = "/.moshi/uploads/"
    private static let adjacentPunctuation = ".,;:!?)]}>"

    // Match whole path tokens before checking the directory and extension. The
    // first pattern also accepts the escaped apostrophes emitted by TerminalShortcut.
    private static let tokens = try! NSRegularExpression(pattern: #"""
        (?<![^\s(\[<{`（：，、])
        (?:
            '((?:~/|/)(?:'\\''|[^'\p{Cc}])*)'
            | "((?:~/|/)(?:\\[^\p{Cc}]|[^"\\\p{Cc}])*)"
            | ((?:~/|/)[^\s"'`]+)
        )
        | \s+
        """#, options: .allowCommentsAndWhitespace)

    static func parse(_ text: String) -> ParsedUserMessage {
        var attachments: [ParsedUserAttachment] = []
        var seenPaths: Set<String> = []
        var cleanText = ""
        var pendingWhitespace: Substring?
        var cursor = text.startIndex

        func append(_ piece: Substring) {
            guard !piece.isEmpty else { return }
            if let pendingWhitespace { cleanText.append(contentsOf: pendingWhitespace) }
            cleanText.append(contentsOf: piece)
            pendingWhitespace = nil
        }

        for match in tokens.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let range = Range(match.range, in: text) else { continue }
            append(text[cursor..<range.lowerBound])
            cursor = range.upperBound

            let token = text[range]
            guard let (path, punctuation) = pathAndPunctuation(from: match, in: text, token: token) else {
                if !cleanText.isEmpty, pendingWhitespace == nil { pendingWhitespace = token }
                continue
            }
            guard let attachment = attachment(at: path) else {
                append(token)
                continue
            }
            if seenPaths.insert(path).inserted { attachments.append(attachment) }
            if !punctuation.isEmpty {
                pendingWhitespace = nil
                append(punctuation)
            } else if range.upperBound < text.endIndex, adjacentPunctuation.contains(text[range.upperBound]) {
                pendingWhitespace = nil
            }
        }
        append(text[cursor...])

        return ParsedUserMessage(cleanText: cleanText, attachments: attachments)
    }

    static func compose(draft: String, quotedPaths: [String]) -> String {
        let trimmedDraft = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let paths = quotedPaths.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return (trimmedDraft.isEmpty ? paths : paths + [trimmedDraft]).joined(separator: " ")
    }

    private static func pathAndPunctuation(
        from match: NSTextCheckingResult, in text: String, token: Substring
    ) -> (path: String, punctuation: Substring)? {
        let noPunctuation = token[token.endIndex...]
        if let range = Range(match.range(at: 1), in: text) {
            let path = text[range].replacingOccurrences(of: #"'\''"#, with: "'")
            return (path, noPunctuation)
        }
        if let range = Range(match.range(at: 2), in: text) {
            let path = text[range].replacingOccurrences(of: #"\\(["\\$`])"#, with: "$1", options: .regularExpression)
            return (path, noPunctuation)
        }
        guard match.range(at: 3).location != NSNotFound,
              let lastPathCharacter = token.lastIndex(where: { !adjacentPunctuation.contains($0) }) else { return nil }
        let end = token.index(after: lastPathCharacter)
        return (String(token[..<end]), token[end...])
    }

    static func isImageFile(_ name: String) -> Bool {
        imageExtensions.contains((name as NSString).pathExtension.lowercased())
    }

    private static func attachment(at path: String) -> ParsedUserAttachment? {
        guard let directory = path.range(of: uploadsDirectory), !path.hasSuffix("/") else { return nil }
        let components = path[directory.upperBound...].split(separator: "/")
        guard !components.contains(".."), let basename = components.last else { return nil }
        let isImage = isImageFile(String(basename))
        var fileName = String(basename)
        if basename.dropFirst(36).first == "-", UUID(uuidString: String(basename.prefix(36))) != nil {
            let original = basename.dropFirst(37)
            guard !original.isEmpty else { return nil }
            fileName = String(original)
            if isImage, let dot = original.lastIndex(of: "."), original[..<dot].hasPrefix(photoPrefix),
               UUID(uuidString: String(original[..<dot].dropFirst(photoPrefix.count))) != nil {
                fileName = "照片.\(original[dot...].dropFirst().lowercased())"
            }
        } else if !isImage {
            return nil
        }

        return ParsedUserAttachment(rawPath: path, fileName: fileName, isImage: isImage)
    }
}

import Foundation

public struct GitDiff: Equatable, Sendable {
    public struct File: Equatable, Sendable {
        public var headers: [String] = []
        public var hunks: [Hunk] = []
    }

    public struct Hunk: Equatable, Sendable {
        public let header: String
        public let oldStart: Int
        public let oldCount: Int
        public let newStart: Int
        public let newCount: Int
        public var lines: [Line] = []
    }

    public struct Line: Equatable, Sendable {
        public enum Kind: Sendable { case context, addition, deletion, annotation }
        public let kind: Kind
        public let text: String
        public var oldNumber: Int? = nil
        public var newNumber: Int? = nil
    }

    public var files: [File] = []
    public var additions = 0
    public var deletions = 0
}

public enum GitDiffParser {
    public static func parse(_ source: String) -> GitDiff {
        var result = GitDiff()
        var file = GitDiff.File()
        var hunk: GitDiff.Hunk?
        var old = 0
        var new = 0
        var oldRemaining = 0
        var newRemaining = 0

        func finishHunk() {
            if let hunk { file.hunks.append(hunk) }
            hunk = nil
        }

        func finishFile() {
            finishHunk()
            if !file.headers.isEmpty || !file.hunks.isEmpty { result.files.append(file) }
            file = GitDiff.File()
        }

        // Walk LF-delimited bytes. Keep empty records and a final lone CR, but
        // strip the CR in CRLF without normalizing or splitting the whole patch.
        var rest = source.utf8[...]
        while !rest.isEmpty {
            let end = rest.firstIndex(of: 10) ?? rest.endIndex
            var raw = rest[..<end]
            if end != rest.endIndex, raw.last == 13 { raw.removeLast() }
            rest = rest[end...].dropFirst()
            let line = String(decoding: raw, as: UTF8.self)
            if line.hasPrefix("diff --git ") {
                finishFile()
                file.headers.append(line)
            } else if hunk != nil, oldRemaining == 0, newRemaining == 0, line.hasPrefix("--- "),
                      rest.starts(with: "+++ ".utf8) {
                finishFile()
                file.headers.append(line)
            } else if raw.first == 64, let header = parseHeader(line) {
                finishHunk()
                hunk = header
                old = header.oldStart
                new = header.newStart
                oldRemaining = header.oldCount
                newRemaining = header.newCount
            } else if hunk != nil {
                switch line.first {
                case "-" where oldRemaining > 0:
                    hunk?.lines.append(.init(kind: .deletion, text: line, oldNumber: old))
                    oldRemaining -= 1
                    old = old == .max ? old : old + 1
                    result.deletions += 1
                case "+" where newRemaining > 0:
                    hunk?.lines.append(.init(kind: .addition, text: line, newNumber: new))
                    newRemaining -= 1
                    new = new == .max ? new : new + 1
                    result.additions += 1
                case " " where oldRemaining > 0 && newRemaining > 0:
                    hunk?.lines.append(.init(kind: .context, text: line, oldNumber: old, newNumber: new))
                    oldRemaining -= 1
                    old = old == .max ? old : old + 1
                    newRemaining -= 1
                    new = new == .max ? new : new + 1
                default:
                    hunk?.lines.append(.init(kind: .annotation, text: line))
                }
            } else {
                file.headers.append(line)
            }
        }
        finishFile()
        return result
    }

    // Unified ranges contain only unsigned decimal numbers. A missing count
    // means one. Reject malformed or overflowing ranges without reserving
    // storage based on an untrusted line count.
    private static func parseHeader(_ line: String) -> GitDiff.Hunk? {
        guard line.hasPrefix("@@ -") else { return nil }
        var bytes = line.utf8.dropFirst(4)
        func number() -> Int? {
            let digits = bytes.prefix { (48...57).contains($0) }
            bytes = bytes[digits.endIndex...]
            return Int(Substring(digits))
        }
        func count() -> Int? {
            guard bytes.first == 44 else { return 1 }
            bytes.removeFirst()
            return number()
        }
        guard let old = number(), let oldCount = count(), bytes.starts(with: " +".utf8) else { return nil }
        bytes = bytes.dropFirst(2)
        guard let new = number(), let newCount = count(), bytes.starts(with: " @@".utf8) else { return nil }
        return .init(header: line, oldStart: old, oldCount: oldCount, newStart: new, newCount: newCount)
    }
}

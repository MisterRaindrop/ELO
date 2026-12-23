import Foundation
import Darwin

/// Private transfer format shared with the Mac bridge. It is not an archive
/// import facility: only bounded regular files and explicitly listed folders.
public enum FolderBundle {
    public static let maximumBytes = 64 * 1024 * 1024
    public static let maximumEntries = 1_000
    public static let maximumDepth = 32
    public static let maximumManifestBytes = 256 * 1024
    public static let maximumWireBytes = maximumBytes + maximumManifestBytes + 12
    public static let contentType = "application/vnd.moshi.folder"
    private static let magic = Data("MOSHIF01".utf8)
    struct Entry: Codable, Sendable { let path: String; let kind: String; let size: Int }
    struct Manifest: Codable, Sendable { let version: Int; let entries: [Entry] }
    private static func invalid(_ text: String = "文件夹传输内容无效。") -> MacError { .server(text) }

    static func validate(_ manifest: Manifest) throws {
        guard manifest.version == 1, manifest.entries.count <= maximumEntries else { throw invalid("文件夹最多支持 1,000 个条目。") }
        var paths: [String: String] = [:]; var folded = Set<String>(); var total = 0
        for entry in manifest.entries {
            let parts = entry.path.split(separator: "/", omittingEmptySubsequences: false)
            guard entry.path.utf8.count <= 1_024, !entry.path.contains("\\"),
                  !entry.path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
                  parts.count <= maximumDepth,
                  parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." && $0.utf8.count <= 240 }) else { throw invalid("文件夹路径无效或层级过深。") }
            let key = entry.path.precomposedStringWithCanonicalMapping.lowercased().precomposedStringWithCanonicalMapping
            let parent = parts.dropLast().joined(separator: "/")
            guard !folded.contains(key), parent.isEmpty || paths[parent] == "directory" else { throw invalid("文件夹路径重复或缺少父目录。") }
            guard ["file", "directory"].contains(entry.kind), entry.size >= 0, entry.size <= maximumBytes,
                  entry.kind != "directory" || entry.size == 0 else { throw invalid() }
            total += entry.size; guard total <= maximumBytes else { throw invalid("手机文件夹传输上限为 64 MB。") }
            folded.insert(key); paths[entry.path] = entry.kind
        }
    }
    private static func info(_ url: URL) throws -> (FileAttributeType, Int) {
        let values = try FileManager.default.attributesOfItem(atPath: url.path)
        guard let kind = values[.type] as? FileAttributeType, let size = (values[.size] as? NSNumber)?.intValue else { throw invalid() }
        return (kind, size)
    }
    private static func newFile(_ url: URL) throws -> FileHandle {
        let fd = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode_t(0o600))
        guard fd >= 0 else { throw CocoaError(.fileWriteUnknown) }
        return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }
    private static func read(_ input: FileHandle, count: Int) throws -> Data {
        var data = Data()
        while data.count < count {
            try Task.checkCancellation()
            guard let part = try input.read(upToCount: count - data.count), !part.isEmpty else { throw invalid("文件夹传输内容不完整。") }
            data.append(part)
        }
        return data
    }
    private static func copy(_ input: FileHandle, _ output: FileHandle, count: Int) throws {
        var remaining = count
        while remaining > 0 {
            let chunk = try read(input, count: min(remaining, 64 * 1024))
            try output.write(contentsOf: chunk); remaining -= chunk.count
        }
    }
    public static func pack(_ directory: URL, to bundle: URL) throws {
        guard try info(directory).0 == .typeDirectory else { throw invalid("请选择普通文件夹。") }
        var entries: [Entry] = []; var total = 0
        func visit(_ relative: String) throws {
            try Task.checkCancellation()
            let current = relative.isEmpty ? directory : directory.appending(path: relative)
            for name in try FileManager.default.contentsOfDirectory(atPath: current.path).sorted() {
                let path = relative.isEmpty ? name : "\(relative)/\(name)"
                let metadata = try info(directory.appending(path: path))
                guard metadata.0 == .typeDirectory || metadata.0 == .typeRegular else { throw invalid("文件夹包含符号链接或不支持的文件。") }
                let size = metadata.0 == .typeRegular ? metadata.1 : 0
                guard size >= 0, size <= maximumBytes else { throw invalid("手机文件夹传输上限为 64 MB。") }
                total += size
                entries.append(Entry(path: path, kind: metadata.0 == .typeDirectory ? "directory" : "file", size: size))
                guard entries.count <= maximumEntries, total <= maximumBytes, path.split(separator: "/").count <= maximumDepth else { throw invalid("文件夹超过 64 MB、1,000 个条目或 32 层目录的限制。") }
                if metadata.0 == .typeDirectory { try visit(path) }
            }
        }
        try visit("")
        let manifest = Manifest(version: 1, entries: entries); try validate(manifest)
        let encoded = try JSONEncoder().encode(manifest)
        guard encoded.count <= maximumManifestBytes else { throw invalid("文件夹目录信息过大。") }
        var header = magic; let length = UInt32(encoded.count)
        header.append(contentsOf: [UInt8((length >> 24) & 255), UInt8((length >> 16) & 255), UInt8((length >> 8) & 255), UInt8(length & 255)])
        let output = try newFile(bundle); defer { try? output.close() }
        try output.write(contentsOf: header); try output.write(contentsOf: encoded)
        for entry in entries where entry.kind == "file" {
            let url = directory.appending(path: entry.path); let metadata = try info(url)
            guard metadata.0 == .typeRegular, metadata.1 == entry.size else { throw invalid("文件在传输期间发生变化。") }
            let fd = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW)
            guard fd >= 0 else { throw CocoaError(.fileReadUnknown) }
            let input = FileHandle(fileDescriptor: fd, closeOnDealloc: true); defer { try? input.close() }
            try copy(input, output, count: entry.size)
            if let extra = try input.read(upToCount: 1), !extra.isEmpty { throw invalid("文件在传输期间发生变化。") }
        }
    }
    public static func unpack(_ bundle: URL, to directory: URL) throws {
        let metadata = try info(bundle)
        guard metadata.0 == .typeRegular, metadata.1 <= maximumWireBytes else { throw invalid() }
        let input = try FileHandle(forReadingFrom: bundle); defer { try? input.close() }
        let header = try read(input, count: 12)
        let length = header.suffix(4).reduce(0) { ($0 << 8) | Int($1) }
        guard header.prefix(8) == magic, length > 0, length <= maximumManifestBytes else { throw invalid() }
        let manifest = try JSONDecoder().decode(Manifest.self, from: read(input, count: length)); try validate(manifest)
        guard 12 + length + manifest.entries.reduce(0, { $0 + $1.size }) == metadata.1 else { throw invalid("文件夹传输长度不匹配。") }
        // Create a fresh directory; never merge a transfer into existing files.
        guard Darwin.mkdir(directory.path, mode_t(0o700)) == 0 else { throw CocoaError(.fileWriteFileExists) }
        for entry in manifest.entries {
            try Task.checkCancellation()
            let target = directory.appending(path: entry.path)
            if entry.kind == "directory" {
                guard Darwin.mkdir(target.path, mode_t(0o700)) == 0 else { throw invalid("文件夹路径冲突。") }
            } else {
                let output = try newFile(target); defer { try? output.close() }
                try copy(input, output, count: entry.size)
            }
        }
    }
}

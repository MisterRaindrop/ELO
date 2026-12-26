import Foundation
import UniformTypeIdentifiers

public enum SharePayloadExtractor {
    public enum ExtractionError: LocalizedError {
        case appGroupUnavailable
        case tooManyAttachments
        case oversized
        case noSupportedContent
        case invalidRepresentation(String)

        public var errorDescription: String? {
            switch self {
            case .appGroupUnavailable: "无法访问 Moshi 的共享收件箱。"
            case .oversized: "附件合计不能超过 64 MB。"
            case .tooManyAttachments: "一次最多可分享 10 个附件。"
            case .noSupportedContent: "这次分享没有可导入的内容。"
            case .invalidRepresentation: "无法读取其中一个分享附件。"
            }
        }
    }

    public static func hostAppScheme(for bundleIdentifier: String?) -> String {
        guard let bundleIdentifier else { return "moshi" }
        if bundleIdentifier.hasSuffix(".dev.share") { return "moshi-dev" }
        if bundleIdentifier.hasSuffix(".dev2.share") { return "moshi-dev2" }
        if bundleIdentifier.hasSuffix(".dev3.share") { return "moshi-dev3" }
        return "moshi"
    }

    /// Stages the complete share before publishing its inbox record and deep link.
    @MainActor public static func extract(
        from items: [NSExtensionItem],
        store: MoshiShareInboxStore? = nil,
        bundleIdentifier: String? = Bundle.main.bundleIdentifier
    ) async throws -> (payload: MoshiSharedPayload, openURL: URL) {
        let providers = items.flatMap { $0.attachments ?? [] }
        guard providers.count <= 10 else { throw ExtractionError.tooManyAttachments }

        let inbox: MoshiShareInboxStore
        if let store {
            inbox = store
        } else {
            let groupID = MoshiShareInboxStore.appGroupIdentifier(for: bundleIdentifier)
            guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupID) else {
                throw ExtractionError.appGroupUnavailable
            }
            inbox = MoshiShareInboxStore(containerURL: container)
        }

        let id = UUID().uuidString
        let directory = inbox.attachmentsURL.appending(component: id, directoryHint: .isDirectory)
        var text = items.compactMap { $0.attributedContentText?.string }.filter { !$0.isBlank }
        var links: [URL] = []
        var files: [String] = []
        var enqueued = false
        defer {
            if !enqueued, !providers.isEmpty { try? FileManager.default.removeItem(at: directory) }
        }

        for (index, provider) in providers.enumerated() {
            try Task.checkCancellation()
            switch try await load(provider, into: directory, index: index) {
            case .text(let value) where !value.isBlank && !text.contains(value): text.append(value)
            case .link(let value) where !links.contains(value): links.append(value)
            case .file(let value): files.append(value.path)
            default: break
            }
        }

        // The inbox has one URL field. Keep any additional links with the text.
        for link in links.dropFirst() where !text.contains(link.absoluteString) {
            text.append(link.absoluteString)
        }
        guard !text.isEmpty || !links.isEmpty || !files.isEmpty else { throw ExtractionError.noSupportedContent }
        let payload = MoshiSharedPayload(
            id: id, text: text.isEmpty ? nil : text.joined(separator: "\n"), url: links.first, filePaths: files
        )
        try Task.checkCancellation()
        try await publish(payload, to: inbox)
        enqueued = true
        return (payload, MoshiDeepLink.incomingShare(id: id).url(scheme: hostAppScheme(for: bundleIdentifier)))
    }

    // File representations are staged in their provider callbacks. Keep JSON
    // encoding and the final atomic disk write off the extension's main actor.
    @concurrent private static func publish(_ payload: MoshiSharedPayload, to inbox: MoshiShareInboxStore) async throws {
        try Task.checkCancellation()
        _ = try inbox.validatedFiles(for: payload)
        try inbox.enqueue(payload)
    }

    private enum LoadedItem: Sendable {
        case text(String)
        case link(URL)
        case file(URL)
    }

    @MainActor private static func load(
        _ provider: NSItemProvider, into directory: URL, index: Int
    ) async throws -> LoadedItem? {
        let name = provider.suggestedName
        let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
        if let urlType = types.first(where: { $0.conforms(to: .fileURL) })
            ?? types.first(where: { $0.conforms(to: .url) }) {
            return try await loadItem(provider, type: urlType) { item in
                let url = (item as? URL) ?? string(from: item, type: urlType).flatMap(URL.init(string:))
                guard let url, url.scheme != nil, !urlType.conforms(to: .fileURL) || url.isFileURL else {
                    throw ExtractionError.invalidRepresentation(urlType.identifier)
                }
                if !url.isFileURL { return .link(url) }
                return .file(try copyFile(url, into: directory, index: index, suggestedName: name))
            }
        }

        if let textType = types.first(where: { $0.conforms(to: .plainText) }) {
            return try await loadItem(provider, type: textType) { item in
                guard let text = string(from: item, type: textType) else {
                    throw ExtractionError.invalidRepresentation(textType.identifier)
                }
                return .text(text)
            }
        }

        guard let type = types.first(where: { $0.conforms(to: .image) })
            ?? types.first(where: { $0.conforms(to: .data) }) else { return nil }
        return try await withCheckedThrowingContinuation { continuation in
            _ = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { temporaryURL, error in
                continuation.resume(with: Result {
                    if let error { throw error }
                    guard let temporaryURL else { throw ExtractionError.invalidRepresentation(type.identifier) }
                    // The provider deletes the temporary file when this callback returns.
                    return .file(try copyFile(temporaryURL, into: directory, index: index, suggestedName: name))
                })
            }
        }
    }

    @MainActor private static func loadItem(
        _ provider: NSItemProvider,
        type: UTType,
        transform: @escaping @Sendable ((any NSSecureCoding)?) throws -> LoadedItem
    ) async throws -> LoadedItem {
        try await withCheckedThrowingContinuation { continuation in
            provider.loadItem(forTypeIdentifier: type.identifier, options: nil) { item, error in
                continuation.resume(with: Result {
                    if let error { throw error }
                    return try transform(item)
                })
            }
        }
    }

    private static func string(from item: (any NSSecureCoding)?, type: UTType) -> String? {
        if let text = item as? String { return text }
        if let text = item as? NSAttributedString { return text.string }
        guard let data = item as? Data else { return nil }
        if type.conforms(to: .utf16PlainText) || type.conforms(to: .utf16ExternalPlainText) {
            return String(data: data, encoding: .utf16)
        }
        return String(data: data, encoding: .utf8)
    }

    private static func copyFile(
        _ source: URL, into directory: URL, index: Int, suggestedName: String?
    ) throws -> URL {
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }

        let preferredName = suggestedName.map { ($0 as NSString).lastPathComponent }
        var name = preferredName ?? source.lastPathComponent
        if name.isEmpty || name == "." || name == ".." || name.contains("/") || name.contains("\0") || name.utf8.count > 240 {
            name = "Attachment"
        }
        let ext = source.pathExtension
        if (name as NSString).pathExtension.isEmpty, !ext.isEmpty, ext.utf8.count <= 12 {
            name += "." + ext
        }

        let manager = FileManager.default
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        let info = try source.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
        guard info.isRegularFile == true, info.isSymbolicLink == false, let size = info.fileSize else {
            throw ExtractionError.invalidRepresentation(name)
        }
        let alreadyCopied = try manager.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.fileSizeKey])
            .reduce(0) { try $0 + ($1.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) }
        guard size <= MoshiShareInboxStore.attachmentBudget - alreadyCopied else { throw ExtractionError.oversized }
        let destination = directory.appending(component: "\(index + 1)-\(name)", directoryHint: .notDirectory)
        try manager.copyItem(at: source, to: destination)
        return destination
    }
}

private extension String {
    var isBlank: Bool { trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

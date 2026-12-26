import ImageIO
import MoshiCore
import SwiftUI

/// Serializing ImageIO here also bounds peak decode work when a page of photos appears.
actor ChatImageDecoder {
    static let shared = ChatImageDecoder()
    // NSCache supports concurrent access. The memory warning must release cached
    // images immediately, even if this actor is busy decoding a large original.
    private final class Thumbnails: @unchecked Sendable {
        let cache = NSCache<NSString, UIImage>()
    }
    private nonisolated let thumbnails = Thumbnails()
    nonisolated func clearThumbnails() { thumbnails.cache.removeAllObjects() }
    static let previewPixels = 2048

    init() {
        thumbnails.cache.countLimit = 96
        thumbnails.cache.totalCostLimit = 24 * 1024 * 1024
    }

    nonisolated static func decode(_ bytes: Data, pixels: Int) -> UIImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard pixels > 0, let source = CGImageSourceCreateWithData(bytes as CFData, sourceOptions) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
            kCGImageSourceShouldCacheImmediately: true
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }

    func avatar(_ bot: JSONValue) -> UIImage? { BotAvatarResolver.customImage(for: bot) }

    func botBytes(_ url: String) -> Data? {
        guard let comma = url.firstIndex(of: ","), url.hasPrefix("data:image/"),
              url[..<comma].hasSuffix(";base64") else { return nil }
        let encoded = url[url.index(after: comma)...]
        let limit = 5 * 1024 * 1024 // Mac MAX_IMAGE_BYTES
        guard encoded.utf8.count <= 4 * ((limit + 2) / 3),
              let data = Data(base64Encoded: String(encoded)), !data.isEmpty, data.count <= limit else { return nil }
        return data
    }

    func dailyImage(_ base64: String, pixels: Int?) -> UIImage? {
        guard !Task.isCancelled else { return nil }
        return image(key: "daily:\(base64)", pixels: pixels) { Data(base64Encoded: base64) }
    }

    func botImage(key: String, pixels: Int?, data: Data? = nil) -> UIImage? {
        image(key: key, pixels: pixels) { data }
    }

    /// Nil requests the full-screen preview. Its lifetime is limited to the presented view.
    private func image(key: String, pixels: Int?, data: () -> Data?) -> UIImage? {
        let cacheKey = pixels.map { "\($0):\(key)" as NSString }
        if let cacheKey, let hit = thumbnails.cache.object(forKey: cacheKey) { return hit }
        guard let data = data(), let image = Self.decode(data, pixels: pixels ?? Self.previewPixels) else { return nil }
        if let cacheKey, let cg = image.cgImage {
            thumbnails.cache.setObject(image, forKey: cacheKey, cost: cg.bytesPerRow * cg.height + 2 * cacheKey.length)
        }
        return image
    }
}

/// Compressed originals survive thumbnail eviction and allow offline expansion. An
/// upload seeds the same entry as a download, scoped to the current Mac connection.
@MainActor final class BotImageCache {
    static let shared = BotImageCache()
    struct Key: Hashable {
        let connection: UUID
        let id: String
        var identifier: String { "\(connection.uuidString):\(id)" }
    }

    private let originals = NSCache<NSString, NSData>()
    private var pending: [Key: Task<Data?, Never>] = [:]
    private var generation = 0

    func clearOriginals() {
        generation &+= 1
        originals.removeAllObjects()
    }

    init() {
        originals.countLimit = 32
        originals.totalCostLimit = 12 * 1024 * 1024
    }

    func store(_ data: Data, for key: Key) {
        originals.setObject(data as NSData, forKey: key.identifier as NSString, cost: data.count)
    }

    func image(for key: Key, pixels: Int?, load: @escaping @MainActor () async -> String?) async -> UIImage? {
        let requestGeneration = generation
        let decoder = ChatImageDecoder.shared
        if let pixels, let hit = await decoder.botImage(key: key.identifier, pixels: pixels) { return hit }
        guard !Task.isCancelled else { return nil }
        let data: Data?
        if let cached = originals.object(forKey: key.identifier as NSString) {
            data = cached as Data
        } else if let task = pending[key] {
            data = await task.value
        } else {
            let task = Task<Data?, Never> {
                guard let url = await load() else { return nil }
                return await decoder.botBytes(url)
            }
            pending[key] = task
            data = await task.value
            pending[key] = nil
            if let data, requestGeneration == generation { store(data, for: key) }
        }
        guard !Task.isCancelled, let data else { return nil }
        return await decoder.botImage(key: key.identifier, pixels: pixels, data: data)
    }
}

struct BotImageThumb: View {
    let id: String
    var side: CGFloat = 120
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.displayScale) private var scale
    @State private var image: UIImage?
    @State private var failed = false
    @State private var viewing = false

    var body: some View {
        let key = BotImageCache.Key(connection: store.connectionGeneration, id: id)
        let pixels = Int(ceil(side * scale))
        Button { if image != nil { viewing = true } } label: {
            ZStack {
                palette.fill
                if let image { Image(uiImage: image).resizable().scaledToFill() }
                else if failed { Image(systemName: "photo").foregroundStyle(palette.faint) }
                else { ProgressView().controlSize(.small) }
            }.frame(width: side, height: side).clipShape(.rect(cornerRadius: 10))
        }
        .buttonStyle(.plain).accessibilityLabel("图片").accessibilityIdentifier("botImage.\(id)")
        .task(id: "\(key.identifier):\(pixels)") {
            image = nil
            failed = false
            let loaded = await load(key, pixels: pixels)
            guard !Task.isCancelled else { return }
            image = loaded
            failed = loaded == nil
        }
        .fullScreenCover(isPresented: $viewing) {
            if let image { BotImagePreview(thumbnail: image) { await load(key, pixels: nil) } }
        }
    }

    private func load(_ key: BotImageCache.Key, pixels: Int?) async -> UIImage? {
        await BotImageCache.shared.image(for: key, pixels: pixels) {
            guard store.connectionGeneration == key.connection else { return nil }
            let result = try? await store.command("mobile:bot-image", input: ["id": .string(key.id)])
            return result?["dataUrl"].string
        }
    }
}

private struct BotImagePreview: View {
    let thumbnail: UIImage
    let load: () async -> UIImage?
    @Environment(\.dismiss) private var dismiss
    @State private var preview: UIImage?

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            Image(uiImage: preview ?? thumbnail).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
            Button { dismiss() } label: {
                Image(systemName: "xmark").font(.headline).foregroundStyle(.white).frame(width: 44, height: 44)
                    .background(.white.opacity(0.18), in: Circle())
            }.padding().accessibilityLabel("关闭").accessibilityIdentifier("botImage.close")
        }
        .onTapGesture { dismiss() }
        .task {
            let loaded = await load()
            if !Task.isCancelled { preview = loaded }
        }
    }
}

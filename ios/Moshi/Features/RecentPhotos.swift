import SwiftUI
import Photos
import PhotosUI
import UniformTypeIdentifiers
import MoshiCore

/// WeChat-style quick image attach. A screenshot or photo taken in the last two
/// minutes is offered once as a thumbnail; the add-image sheet lists the latest photos.
@MainActor @Observable final class RecentPhotos {
    private(set) var suggestion: PHAsset?
    private(set) var recent: [PHAsset] = []
    private(set) var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    var canRead: Bool { status == .authorized || status == .limited }
    private static let offeredKey = "recentPhotos.offeredScreenshot"

    func requestAccess() async {
        status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
    }

    /// Looks for a fresh screenshot or photo. Each one is offered at most once.
    /// The Photos query waits on the photo library service (about 0.3 s measured on
    /// the phone when a chat opens), so it runs off the main thread.
    func refreshSuggestion() async {
        let (status, found) = await Task.detached(priority: .userInitiated) { Self.latest() }.value
        self.status = status
        guard canRead else { suggestion = nil; return }
        guard let asset = found?.asset, UserDefaults.standard.string(forKey: Self.offeredKey) != asset.localIdentifier else { return }
        UserDefaults.standard.set(asset.localIdentifier, forKey: Self.offeredKey)
        suggestion = asset
    }
    /// PhotoKit objects may be read from any thread.
    private struct Found: @unchecked Sendable { let asset: PHAsset }
    private nonisolated static func latest() -> (PHAuthorizationStatus, Found?) {
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard status == .authorized || status == .limited else { return (status, nil) }
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.predicate = NSPredicate(format: "creationDate > %@", Date().addingTimeInterval(-120) as NSDate)
        options.fetchLimit = 1
        return (status, PHAsset.fetchAssets(with: .image, options: options).firstObject.map(Found.init))
    }
    /// A screenshot taken while the app stays open never changes the scene
    /// phase, so watch for it; Photos may save it a moment after the event.
    func watchScreenshots() async {
        for await _ in NotificationCenter.default.notifications(named: UIApplication.userDidTakeScreenshotNotification) {
            let before = suggestion?.localIdentifier
            for delay in [0.3, 1.0, 2.0, 3.0] {
                try? await Task.sleep(for: .seconds(delay))
                if Task.isCancelled { return }
                await refreshSuggestion()
                if let id = suggestion?.localIdentifier, id != before { break }
            }
        }
    }
    func dismissSuggestion() { suggestion = nil }
    /// A photo already attached is never offered again.
    func markUsed(_ asset: PHAsset) {
        UserDefaults.standard.set(asset.localIdentifier, forKey: Self.offeredKey)
        if suggestion?.localIdentifier == asset.localIdentifier { suggestion = nil }
    }

    func loadRecent(limit: Int = 60) {
        guard canRead else { recent = []; return }
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = limit
        let result = PHAsset.fetchAssets(with: .image, options: options)
        recent = (0..<result.count).map { result.object(at: $0) }
    }

    static func thumbnail(_ asset: PHAsset, side: CGFloat) async -> UIImage? {
        let options = PHImageRequestOptions()
        options.deliveryMode = .opportunistic; options.isNetworkAccessAllowed = true; options.resizeMode = .fast
        let size = CGSize(width: side * 3, height: side * 3)
        return await withCheckedContinuation { done in
            var finished = false
            PHImageManager.default().requestImage(for: asset, targetSize: size, contentMode: .aspectFill, options: options) { image, info in
                // Opportunistic delivery calls back twice: a degraded preview, then the real one.
                let degraded = (info?[PHImageResultIsDegradedKey] as? Bool) ?? false
                guard !finished, !degraded || image == nil else { return }
                finished = true; done.resume(returning: image)
            }
        }
    }

    /// The original bytes, as PNG or JPEG so any agent on the host can read them.
    static func file(for asset: PHAsset) async throws -> URL {
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = true; options.version = .current
        let (data, type): (Data, UTType) = try await withCheckedThrowingContinuation { done in
            PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { data, uti, _, info in
                if let data { done.resume(returning: (data, uti.flatMap(UTType.init) ?? .jpeg)) }
                else { done.resume(throwing: (info?[PHImageErrorKey] as? Error) ?? MacError.server("无法读取这张图片")) }
            }
        }
        return try await writeImage(data, type: type)
    }

    @concurrent static func writeImage(_ data: Data, type: UTType) async throws -> URL {
        guard data.count <= AttachmentFiles.fileLimit else { throw MacError.server("请选择 64 MB 以内的图片") }
        var bytes = data, ext = "png"
        if type.conforms(to: .png) { ext = "png" }
        else if type.conforms(to: .jpeg) { ext = "jpg" }
        else if let image = UIImage(data: data), let jpeg = image.jpegData(compressionQuality: 0.9) { bytes = jpeg; ext = "jpg" }
        else { ext = type.preferredFilenameExtension ?? "jpg" }
        guard bytes.count <= 64 * 1024 * 1024 else { throw MacError.server("请选择 64 MB 以内的图片") }
        let stamp = Date().formatted(.iso8601.year().month().day().time(includingFractionalSeconds: false).timeSeparator(.omitted))
        let file = FileManager.default.temporaryDirectory.appending(path: "image-\(stamp)-\(UUID().uuidString.prefix(6)).\(ext)")
        try bytes.write(to: file)
        return file
    }

    /// A Bot image travels as base64 inside a command capped at 1 MB on the Mac:
    /// a JPEG at most 2048 px on its long side and 700 KB.
    nonisolated static func botImageData(_ file: URL) throws -> Data {
        guard let image = UIImage(contentsOfFile: file.path) else { throw MacError.server("无法读取这张图片") }
        var side: CGFloat = 2048
        while side >= 512 {
            let scale = min(1, side / max(image.size.width, image.size.height))
            let size = CGSize(width: (image.size.width * scale).rounded(), height: (image.size.height * scale).rounded())
            let format = UIGraphicsImageRendererFormat(); format.scale = 1; format.opaque = true
            let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
            for quality in [0.85, 0.7, 0.55] {
                if let data = resized.jpegData(compressionQuality: quality), data.count <= 700_000 { return data }
            }
            side *= 0.75
        }
        throw MacError.server("图片太大，压缩后仍超过 700 KB")
    }
}

/// The floating "send this screenshot?" card shown at the right edge.
struct RecentPhotoSuggestion: View {
    let asset: PHAsset
    let pick: () -> Void
    let dismiss: () -> Void
    @Environment(\.moshiPalette) private var palette
    @State private var image: UIImage?
    var body: some View {
        VStack(spacing: 4) {
            Text("你可能要发送的图片").font(.system(size: 10)).foregroundStyle(palette.secondary).lineLimit(2)
                .multilineTextAlignment(.center)
            Button(action: pick) {
                Group {
                    if let image { Image(uiImage: image).resizable().scaledToFill() } else { palette.fill }
                }.frame(width: 66, height: 110).clipShape(.rect(cornerRadius: 6))
            }.buttonStyle(.plain).accessibilityLabel("添加这张截图").accessibilityIdentifier("recentPhoto.suggestion")
        }
        .padding(6).frame(width: 80)
        .background(palette.card, in: .rect(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(palette.line, lineWidth: 0.5))
        .shadow(color: .black.opacity(0.18), radius: 10, y: 3)
        .overlay(alignment: .topLeading) {
            Button(action: dismiss) {
                Image(systemName: "xmark.circle.fill").font(.system(size: 18)).symbolRenderingMode(.palette)
                    .foregroundStyle(.white, .black.opacity(0.55))
            }.buttonStyle(.plain).offset(x: -7, y: -7).accessibilityLabel("不发送").accessibilityIdentifier("recentPhoto.dismiss")
        }
        .task(id: asset.localIdentifier) { image = await RecentPhotos.thumbnail(asset, side: 110) }
        .task(id: asset.localIdentifier) {
            // Like WeChat, the offer goes away by itself.
            try? await Task.sleep(for: .seconds(20)); dismiss()
        }
    }
}

/// The add-image sheet: tap a recent photo to attach it, or open the system picker.
struct RecentPhotoSheet: View {
    @Bindable var photos: RecentPhotos
    let pick: (PHAsset) -> Void
    let pickFile: (URL) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.moshiPalette) private var palette
    @Environment(\.openURL) private var openURL
    @State private var item: PhotosPickerItem?
    @State private var error: String?
    private let columns = [GridItem(.adaptive(minimum: 96), spacing: 3)]
    var body: some View {
        ScrollView {
            if photos.canRead {
                LazyVGrid(columns: columns, spacing: 3) {
                    ForEach(photos.recent, id: \.localIdentifier) { asset in
                        Button { dismiss(); pick(asset) } label: { RecentPhotoCell(asset: asset) }
                            .buttonStyle(.plain).accessibilityIdentifier("recentPhoto.\(asset.localIdentifier)")
                    }
                }.padding(.horizontal, 3)
                if photos.status == .limited {
                    Text("你只允许 ELO 读取部分照片，新截图不会出现在这里。可以到设置里改成“所有照片”。")
                        .font(.caption).foregroundStyle(palette.secondary).padding()
                }
            } else if photos.status == .notDetermined {
                ProgressView().padding(40)
            } else {
                VStack(spacing: 10) {
                    Text("没有读取照片的权限，无法显示最近的截图。").font(.subheadline)
                    Button("去设置打开") { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }
                    Text("也可以点右上角的“全部照片”逐张选择。").font(.caption).foregroundStyle(palette.secondary)
                }.padding(30)
            }
            if let error { ErrorText(text: error).padding() }
        }
        .navigationTitle("添加图片").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            ToolbarItem(placement: .primaryAction) {
                PhotosPicker(selection: $item, matching: .images) { Text("全部照片") }.accessibilityIdentifier("recentPhoto.library")
            }
        }
        .task {
            if photos.status == .notDetermined { await photos.requestAccess() }
            photos.loadRecent()
        }
        .onChange(of: item) { _, item in
            guard let item else { return }
            Task {
                do {
                    guard let data = try await item.loadTransferable(type: Data.self) else { throw MacError.server("无法读取这张图片") }
                    let file = try await RecentPhotos.writeImage(data, type: item.supportedContentTypes.first ?? .jpeg)
                    dismiss(); pickFile(file)
                } catch { self.error = error.localizedDescription }
            }
        }
    }
}

private struct RecentPhotoCell: View {
    let asset: PHAsset
    @Environment(\.moshiPalette) private var palette
    @State private var image: UIImage?
    var body: some View {
        Color.clear.aspectRatio(1, contentMode: .fit)
            .overlay { if let image { Image(uiImage: image).resizable().scaledToFill() } else { palette.fill } }
            .clipped().contentShape(.rect)
            .task(id: asset.localIdentifier) { image = await RecentPhotos.thumbnail(asset, side: 120) }
    }
}

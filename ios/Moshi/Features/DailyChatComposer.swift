import MoshiCore
import PhotosUI
import SwiftUI
import UIKit

@MainActor protocol ComposerText: AnyObject, Observable {
    var text: String { get set }
}

@Observable @MainActor final class ChatComposerDraft: ComposerText {
    var text = ""
    var hasContent: Bool { text.contains { !$0.isWhitespace } }
}

/// A voice release may start a request before the next SwiftUI render. Register
/// every edit synchronously, including edits from bindings and photo imports.
@Observable @MainActor final class DailyComposerDraft: ComposerText {
    private let persistence: DraftPersistenceHelper
    private(set) var scope: ConversationScope?
    @ObservationIgnored private(set) var revision = 0
    var text = "" { didSet { if text != oldValue { persistEdit() } } }
    var images: [DailyChatImage] = [] { didSet { if images != oldValue { persistEdit() } } }
    var hasContent: Bool { text.contains { !$0.isWhitespace } }

    init(persistence: DraftPersistenceHelper = .shared) {
        self.persistence = persistence
    }

    /// Restoration and acknowledged clears already reflect the store. Writing
    /// them back could invalidate another composer's in-flight submission.
    func bind(_ scope: ConversationScope, record: DraftRecord?) {
        self.scope = nil
        text = record?.text ?? ""
        images = record?.images ?? []
        revision &+= 1
        self.scope = scope
    }

    func appendVoice(_ spoken: String, to target: ConversationScope) -> Int? {
        guard scope == target, !spoken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        text = SegmentedTranscript.join(text, spoken)
        return revision
    }

    /// Appends an asynchronously loaded/compressed image without overwriting a concurrent share import.
    func appendImportedImage(
        _ image: DailyChatImage,
        for target: ConversationScope,
        expectedRevision: Int,
        expectedStoreRevision: UInt64,
        maxCount: Int = 8
    ) async {
        let key = DraftKey.scoped(.daily, target)
        if scope == target,
           revision == expectedRevision,
           !persistence.isImporting(for: key),
           persistence.revision(for: key) == expectedStoreRevision {
            guard images.count < maxCount else { return }
            images.append(image)
            return
        }
        // Draft changed externally (e.g. share import) while image was loading: merge onto latest store record.
        let merged = await persistence.appendImages([image], for: key, maxCount: maxCount)
        if scope == target {
            bind(target, record: merged)
        }
    }

    private func persistEdit() {
        guard let scope else { return }
        revision &+= 1
        persistence.save(text, for: .scoped(.daily, scope), images: images)
    }
}

/// Only the editor observes keystrokes. Send and voice actions still read the live value.
struct ChatDraftEditor<Draft: ComposerText, Content: View>: View {
    @Bindable var draft: Draft
    @ViewBuilder let content: (Binding<String>) -> Content

    var body: some View { content($draft.text) }
}

struct DailyChatProviderBadge: View {
    let provider: String
    var size: CGFloat = 15
    var showContainer: Bool = false

    @Environment(\.moshiPalette) private var palette

    private var appearance: (symbol: String, color: Color) {
        switch provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "claude", "anthropic": ("asterisk", palette.claude)
        case "codex": ("chevron.left.forwardslash.chevron.right", palette.ink)
        case "antigravity", "agy": ("sparkles", Color(hex: 0x2B7FFF))
        case "gemini", "google": ("diamond", Color(hex: 0x3B82F6))
        case "deepseek": ("water.waves", .blue)
        case "openai", "chatgpt": ("circle.hexagongrid.fill", palette.ink)
        case "opencode": ("terminal", .teal)
        case "api", "custom": ("network", palette.secondary)
        default: ("terminal", palette.secondary)
        }
    }

    var body: some View {
        let normalized = provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let usesBrandAsset = ["claude", "anthropic", "codex", "antigravity", "agy", "gemini", "google", "opencode"].contains(normalized)
        let brandKey = normalized == "anthropic" ? "claude" : normalized == "google" ? "gemini" : normalized
        let appearance = appearance
        let iconView: AnyView = usesBrandAsset
            ? AnyView(MoshiAgentBrandIcon(agentType: brandKey, size: size))
            : AnyView(
                Image(systemName: appearance.symbol)
                    .font(.system(size: size, weight: .semibold))
                    .foregroundStyle(appearance.color)
            )

        Group {
            if showContainer {
                let box = max(34, size + 20)
                iconView
                    .frame(width: box, height: box)
                    .background(appearance.color.opacity(0.11), in: .rect(cornerRadius: 10))
            } else {
                iconView
            }
        }
        .accessibilityHidden(true)
    }
}

struct DailyChatImagePreviewThumbnail: View {
    let image: DailyChatImage
    let side: CGFloat
    var cornerRadius: CGFloat = 12

    @Environment(\.moshiPalette) private var palette
    @Environment(\.displayScale) private var scale
    @State private var picture: UIImage?
    @State private var failed = false
    @State private var showingPreview = false

    var body: some View {
        let pixels = Int(ceil(side * scale))
        Button { showingPreview = true } label: {
            ZStack {
                palette.fill
                if let picture { Image(uiImage: picture).resizable().scaledToFill() }
                else if failed { Image(systemName: "photo").foregroundStyle(palette.secondary) }
                else { ProgressView().controlSize(.small) }
            }
            .frame(width: side, height: side)
            .clipShape(.rect(cornerRadius: cornerRadius))
            .contentShape(.rect(cornerRadius: cornerRadius))
        }
        .buttonStyle(DailyChatPressStyle())
        .disabled(picture == nil)
        .accessibilityLabel(failed ? "图片无法显示" : "查看图片")
        .accessibilityValue(Text(verbatim: image.name))
        .task(id: Request(data: image.data, pixels: pixels)) {
            picture = nil
            failed = false
            let decoded = await ChatImageDecoder.shared.dailyImage(image.data, pixels: pixels)
            guard !Task.isCancelled else { return }
            picture = decoded
            failed = decoded == nil
        }
        .fullScreenCover(isPresented: $showingPreview) {
            if let picture {
                DailyChatZoomableImage(thumbnail: picture, image: image) { showingPreview = false }
            }
        }
    }

    private struct Request: Equatable { let data: String; let pixels: Int }
}

struct DailyChatComposerThumbnail: View {
    let image: DailyChatImage
    let onRemove: () -> Void

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        DailyChatImagePreviewThumbnail(image: image, side: 52)
            .overlay(alignment: .topTrailing) {
                Button(action: onRemove) {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .background(palette.card, in: .circle)
                        .frame(width: 26, height: 26)
                        .contentShape(Rectangle())
                }
                .buttonStyle(DailyChatPressStyle())
                .accessibilityLabel("移除图片")
                .accessibilityValue(Text(verbatim: image.name))
            }
    }
}

private struct DailyChatZoomableImage: View {
    let thumbnail: UIImage
    let image: DailyChatImage
    @State private var preview: UIImage?
    let onClose: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var zoom: CGFloat = 1
    @GestureState private var magnification: CGFloat = 1

    var body: some View {
        GeometryReader { geometry in
            let picture = preview ?? thumbnail
            let viewport = geometry.size
            let fit = min(viewport.width / picture.size.width, viewport.height / picture.size.height)
            let scale = fit * clampedZoom(zoom * magnification)
            ScrollView([.horizontal, .vertical]) {
                Image(uiImage: picture)
                    .resizable()
                    .scaledToFit()
                    .frame(width: picture.size.width * scale, height: picture.size.height * scale)
                    .accessibilityLabel(Text(verbatim: image.name))
                    .accessibilityZoomAction { action in
                        let multiplier: CGFloat = action.direction == .zoomIn ? 1.5 : 1 / 1.5
                        zoom = clampedZoom(zoom * multiplier)
                    }
                    .onTapGesture(count: 2) {
                        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
                            zoom = zoom > 1 ? 1 : 2.5
                        }
                    }
                    .frame(minWidth: viewport.width, minHeight: viewport.height)
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize)
            .defaultScrollAnchor(.center, for: .sizeChanges)
            .simultaneousGesture(
                MagnifyGesture()
                    .updating($magnification) { value, scale, _ in scale = value.magnification }
                    .onEnded { value in zoom = clampedZoom(zoom * value.magnification) }
            )
        }
        .task(id: image.data) {
            let decoded = await ChatImageDecoder.shared.dailyImage(image.data, pixels: nil)
            if !Task.isCancelled { preview = decoded }
        }
        .background { Color.black.ignoresSafeArea() }
        .overlay(alignment: .topTrailing) {
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 44, height: 44)
                    .background(.black.opacity(0.72), in: .circle)
                    .overlay { Circle().strokeBorder(.white.opacity(0.22), lineWidth: 0.5) }
                    .contentShape(Circle())
            }
            .buttonStyle(DailyChatPressStyle())
            .accessibilityLabel("关闭图片")
            .padding(12)
        }
    }

    private func clampedZoom(_ value: CGFloat) -> CGFloat {
        min(max(value, 1), 5)
    }
}

private struct DailyChatPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.72 : 1)
    }
}

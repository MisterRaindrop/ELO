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

struct DailyChatComposerSurface: View {
    @Binding var draft: String
    @Binding var picked: [PhotosPickerItem]
    @Binding var talkBar: Bool
    let images: [DailyChatImage]
    let supportsImages: Bool
    let importing: Bool
    let provider: String
    let modelLabel: String
    let effortLabel: String?
    let permissionLabel: String?
    let canSend: Bool
    let running: Bool
    let acting: Bool
    let error: String?
    let cannotSendReason: String?
    let voiceReleaseTitle: String
    let voiceContext: () -> VoiceContext
    let onVoiceFinished: (String, VoiceZone) -> Void
    let onFocusDraft: () -> Void
    let onRemoveImage: (Int) -> Void
    let onTapModel: () -> Void
    let onSend: () -> Void
    let onStop: () -> Void
    var continuousVoiceActive: Bool = false
    var onToggleContinuousVoice: (() -> Void)? = nil

    @Environment(\.moshiPalette) private var palette

    private let attachmentLimit = 8

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            messages

            VStack(alignment: .leading, spacing: 7) {
                if !images.isEmpty {
                    attachments
                }
                if talkBar {
                    VStack(spacing: 6) {
                        if !draft.isEmpty {
                            VoiceDraftPreview(
                                text: draft,
                                font: .subheadline,
                                foreground: palette.ink,
                                secondary: palette.secondary,
                                background: palette.dark ? palette.fill : palette.card,
                                edit: onFocusDraft
                            )
                        }
                        HoldToTalkButton(
                            background: palette.dark ? palette.fill : palette.card,
                            foreground: palette.ink,
                            height: 38,
                            title: draft.isEmpty ? "按住 说话" : "按住 接着说",
                            canEdit: true,
                            releaseTitle: voiceReleaseTitle,
                            context: voiceContext,
                            finished: onVoiceFinished
                        )
                    }
                } else {
                    TextField("说点什么…", text: $draft, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(.body)
                        .foregroundStyle(palette.ink)
                        .tint(palette.ink)
                        .lineLimit(1...6)
                        .padding(.horizontal, 6)
                        .disabled(acting)
                }
                toolbar
            }
            .padding(.horizontal, 10)
            .padding(.top, 12)
            .padding(.bottom, 7)
            .background { surface }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
    }

    @ViewBuilder
    private var messages: some View {
        if let error, !error.isEmpty {
            Text(error)
                .font(.caption)
                .foregroundStyle(palette.bad)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 12)
                .accessibilityLabel("错误：\(error)")
        }
        if let cannotSendReason, !cannotSendReason.isEmpty, cannotSendReason != error {
            Text(cannotSendReason)
                .font(.caption)
                .foregroundStyle(palette.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 12)
        }
    }

    private var surface: some View {
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        return shape.fill(.ultraThinMaterial)
            .overlay { shape.fill(palette.card.opacity(palette.dark ? 0.38 : 0.48)) }
            .overlay { shape.strokeBorder(palette.line, lineWidth: 0.5) }
            .shadow(color: .black.opacity(palette.dark ? 0.35 : 0.08), radius: 14, y: 4)
    }

    private var attachments: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(images.indices, id: \.self) { index in
                    DailyChatComposerThumbnail(image: images[index]) { onRemoveImage(index) }
                }
            }
            .padding(.horizontal, 6)
        }
        .scrollIndicators(.hidden)
    }

    private var toolbar: some View {
        HStack(spacing: 0) {
            if supportsImages {
                attachmentPicker
            }
            modelButton
            Spacer(minLength: 4)
            ComposerVoiceModeButton(
                talk: $talkBar,
                tint: palette.ink,
                size: 34,
                continuousVoiceActive: continuousVoiceActive,
                onToggleContinuousVoice: onToggleContinuousVoice
            )
            if running || canSend || acting {
                primaryAction
            } else {
                HoldToTalkCircleButton(
                    background: palette.claude,
                    foreground: .white,
                    size: 34,
                    canEdit: true,
                    releaseTitle: voiceReleaseTitle,
                    context: voiceContext,
                    finished: onVoiceFinished
                )
            }
        }
        .frame(minHeight: 44)
    }

    private var attachmentPicker: some View {
        let disabled = importing || acting || images.count >= attachmentLimit
        let iconColor = disabled ? palette.secondary : palette.ink
        let backgroundColor = palette.fill
        return PhotosPicker(
            selection: $picked,
            maxSelectionCount: max(1, attachmentLimit - images.count),
            matching: .images
        ) {
            Image(systemName: "plus")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(iconColor)
                .frame(width: 34, height: 34)
                .background(backgroundColor, in: .circle)
                .controlHitTarget()
        }
        .buttonStyle(DailyChatPressStyle())
        .disabled(disabled)
        .accessibilityLabel("添加图片")
    }

    private var modelButton: some View {
        let traits = [effortLabel, permissionLabel]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return Button(action: onTapModel) {
            HStack(spacing: 4) {
                DailyChatProviderBadge(provider: provider, size: 13)
                Text(modelLabel)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(palette.ink)
                    .layoutPriority(1)
                if !traits.isEmpty {
                    Text(verbatim: "· " + traits.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                }
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(palette.secondary)
                    .accessibilityHidden(true)
            }
            .lineLimit(1)
            .padding(.horizontal, 4)
            .controlHitTarget()
        }
        .buttonStyle(DailyChatPressStyle())
        .accessibilityLabel("选择模型")
        .accessibilityValue(Text(verbatim: ([modelLabel] + traits).joined(separator: "，")))
    }

    private var primaryAction: some View {
        let sendEnabled = canSend && !acting
        return Button(action: running ? onStop : onSend) {
            Image(systemName: running ? "stop.fill" : "arrow.up")
                .font(.system(size: running ? 11 : 14, weight: .semibold))
                .foregroundStyle(running ? Color.white : (sendEnabled ? palette.onAccent : palette.secondary))
                .frame(width: 32, height: 32)
                .background(running ? palette.bad : (sendEnabled ? palette.accent : palette.fill), in: .circle)
                .opacity(running && acting ? 0.55 : 1)
                .controlHitTarget()
        }
        .buttonStyle(DailyChatPressStyle())
        .disabled(running ? acting : !sendEnabled)
        .accessibilityLabel(running ? Text("停止") : Text("发送"))
    }
}

struct DailyChatFloatingControls: View {
    let status: String
    let running: Bool
    let waiting: Bool
    let showScrollToBottom: Bool
    let onStop: () -> Void
    let onScrollToBottom: () -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var awaitingConfirmation: Bool {
        waiting && (!running || status == "waiting")
    }

    var body: some View {
        HStack(spacing: 8) {
            if running || waiting {
                statusCapsule
            }
            if showScrollToBottom {
                Button(action: onScrollToBottom) {
                    Image(systemName: "arrow.down")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 36, height: 36)
                        .background { glassBackground }
                        .controlHitTarget()
                }
                .buttonStyle(DailyChatPressStyle())
                .accessibilityLabel("滚动到底部")
                .transition(reduceMotion ? .opacity : .scale.combined(with: .opacity))
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.horizontal, 14)
        .padding(.bottom, running || waiting || showScrollToBottom ? 6 : 0)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: showScrollToBottom)
    }

    private var statusCapsule: some View {
        HStack(spacing: 7) {
            Group {
                if awaitingConfirmation || reduceMotion {
                    Image(systemName: "circle.fill")
                        .font(.system(size: 7))
                        .foregroundStyle(awaitingConfirmation ? palette.need : palette.working)
                        .symbolEffect(.pulse, options: .repeating, isActive: !reduceMotion)
                } else {
                    ProgressView().controlSize(.mini).tint(palette.working)
                }
            }
            .accessibilityHidden(true)

            statusLabel

            if running {
                Button(action: onStop) {
                    Label("停止", systemImage: "stop.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.bad)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(palette.bad.opacity(0.12), in: .capsule)
                        .controlHitTarget()
                }
                .buttonStyle(DailyChatPressStyle())
                .fixedSize()
            }
        }
        .padding(.horizontal, 10)
        .frame(minHeight: 36)
        .background { glassBackground }
    }

    private var statusLabel: some View {
        let label = Text(awaitingConfirmation ? "等待你确认…" : "正在思考…")
            .font(.footnote.weight(.medium))
            .lineLimit(1)

        return Group {
            if reduceMotion {
                label.foregroundStyle(palette.secondary)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / 30)) { timeline in
                    let elapsed = timeline.date.timeIntervalSinceReferenceDate
                    let start = elapsed.truncatingRemainder(dividingBy: 1.8) / 1.8 * 1.6 - 0.6
                    label.foregroundStyle(LinearGradient(
                        colors: [palette.secondary, palette.ink, palette.secondary],
                        startPoint: UnitPoint(x: start, y: 0.5),
                        endPoint: UnitPoint(x: start + 0.6, y: 0.5)
                    ))
                }
            }
        }
    }

    private var glassBackground: some View {
        Capsule().fill(.regularMaterial)
            .overlay { Capsule().strokeBorder(palette.line, lineWidth: 0.5) }
            .shadow(color: .black.opacity(palette.dark ? 0.26 : 0.07), radius: 8, y: 2)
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

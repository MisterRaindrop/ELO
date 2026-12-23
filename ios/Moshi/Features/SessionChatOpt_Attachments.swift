import SwiftUI
import MoshiCore

struct SessionUserBubbleView: View {
    let text: String
    var hostID: String? = nil
    let expanded: Bool
    let onOpenAttachment: (ParsedUserAttachment) -> Void
    let onToggleExpand: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let parsed = ChatMarkdownCache.shared.userMessage(for: text)
        let bodyText = parsed.cleanText
        let preview = userMessagePreview(for: bodyText)
        let isCollapsed = preview.shouldCollapse && !expanded
        let renderedText = isCollapsed ? preview.preview : bodyText
        let leadingSpacer: CGFloat = preview.shouldCollapse ? 24 : 44

        HStack(spacing: 0) {
            Spacer(minLength: leadingSpacer)
            VStack(alignment: .leading, spacing: 6) {
                SessionAttachmentChips(attachments: parsed.attachments, hostID: hostID, onOpen: onOpenAttachment)
                if !renderedText.isEmpty {
                    Text(ChatMarkdownCache.shared.linkified(for: renderedText))
                        .frame(maxWidth: preview.shouldCollapse ? .infinity : nil, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }

                if preview.shouldCollapse {
                    Divider().overlay(palette.line)
                    Button(action: onToggleExpand) {
                        HStack(spacing: 4) {
                            Text(expanded ? "收起内容" : "展开全部（共 \(preview.totalLines) 行）")
                                .font(.caption.weight(.semibold))
                            Image(systemName: expanded ? "chevron.up" : "chevron.down")
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(palette.link)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 9)
            .background(palette.bubble, in: .rect(cornerRadius: 16))
        }
    }
}

struct SessionPendingAttachmentChips: View {
    @Binding var attachments: [SessionPendingAttachment]
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        if !attachments.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(attachments) { item in
                        ZStack(alignment: .topTrailing) {
                            Group {
                                if let thumb = item.thumbnail {
                                    Image(uiImage: thumb)
                                        .resizable()
                                        .scaledToFill()
                                        .frame(width: 52, height: 52)
                                        .clipShape(.rect(cornerRadius: 10))
                                } else {
                                    HStack(spacing: 5) {
                                        Image(systemName: item.isImage ? "photo" : "doc")
                                            .font(.caption.weight(.semibold))
                                        Text(item.fileName)
                                            .font(.caption2.weight(.medium))
                                            .lineLimit(1)
                                    }
                                    .padding(.horizontal, 10)
                                    .frame(height: 34)
                                    .background(palette.fill, in: .rect(cornerRadius: 10))
                                    .foregroundStyle(palette.ink)
                                }
                            }
                            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(palette.line, lineWidth: 0.5))
                            .padding(.top, 5)
                            .padding(.trailing, 5)

                            Button {
                                MoshiHaptics.play(.selection)
                                attachments.removeAll { $0.id == item.id }
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 16))
                                    .symbolRenderingMode(.palette)
                                    .foregroundStyle(.white, Color.black.opacity(0.7))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("移除附件 \(item.fileName)")
                        }
                    }
                }
                .padding(.horizontal, 2)
            }
        }
    }
}

struct SessionAttachmentChips: View {
    let attachments: [ParsedUserAttachment]
    var hostID: String? = nil
    let onOpen: (ParsedUserAttachment) -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        if !attachments.isEmpty {
            let images = attachments.filter(\.isImage)
            let files = attachments.filter { !$0.isImage }
            VStack(alignment: .leading, spacing: 6) {
                if !images.isEmpty {
                    if let hostID, !hostID.isEmpty {
                        SessionInlineImageGrid(attachments: images, hostID: hostID, onOpen: onOpen)
                    } else {
                        attachmentCapsuleRow(images)
                    }
                }
                if !files.isEmpty {
                    attachmentCapsuleRow(files)
                }
            }
        }
    }

    private func attachmentCapsuleRow(_ items: [ParsedUserAttachment]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(items) { attachment in
                    Button {
                        onOpen(attachment)
                    } label: {
                        Label(attachment.fileName, systemImage: attachment.isImage ? "photo.fill" : "doc.fill")
                            .font(.caption2.weight(.medium))
                            .lineLimit(1)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(palette.fill, in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.6))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

private struct SessionInlineImageGrid: View {
    let attachments: [ParsedUserAttachment]
    let hostID: String
    let onOpen: (ParsedUserAttachment) -> Void

    var body: some View {
        if attachments.count == 1, let first = attachments.first {
            SessionInlineThumbTile(attachment: first, hostID: hostID, width: 184, height: 132, onOpen: onOpen)
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(attachments) { attachment in
                        SessionInlineThumbTile(attachment: attachment, hostID: hostID, width: 96, height: 96, onOpen: onOpen)
                    }
                }
            }
        }
    }
}

private struct SessionInlineThumbTile: View {
    private struct ImageID: Equatable {
        let connection: UUID
        let host: String
        let path: String
        let supported: Bool
    }

    private struct LoadID: Equatable {
        let image: ImageID
        let allowFetch: Bool
    }

    let attachment: ParsedUserAttachment
    let hostID: String
    let width: CGFloat
    let height: CGFloat
    let onOpen: (ParsedUserAttachment) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var result: (id: ImageID, image: UIImage?)?
    @State private var manualLoad: ImageID?

    var body: some View {
        let imageID = ImageID(connection: store.connectionGeneration, host: hostID, path: attachment.rawPath,
                              supported: store.capabilities.contains("mobile:session-image-thumb"))
        let current = result?.id == imageID ? result : nil
        let image = current?.image ?? SessionImageThumbCache.shared.cachedImage(
            hostID: hostID, path: attachment.rawPath, store: store
        )
        let manualLoadPending = manualLoad == imageID && current == nil && image == nil
        let suppressed = imageID.supported && image == nil
            && MobileDataSaver.shared.shouldSuppressAutoImages && manualLoad != imageID
        let id = LoadID(image: imageID, allowFetch: imageID.supported && !suppressed)
        Button {
            if suppressed {
                Haptics.select()
                result = nil
                manualLoad = imageID
            } else if !manualLoadPending {
                onOpen(attachment)
            }
        } label: {
            ZStack {
                palette.fill
                if let img = image {
                    Image(uiImage: img)
                        .resizable()
                        .scaledToFill()
                        .frame(width: width, height: height)
                } else if suppressed {
                    VStack(spacing: 4) {
                        Image(systemName: "arrow.down.circle")
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(palette.ink)
                        Text(lang.t("Tap to load image", zh: "省流 · 点击加载图片"))
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 10)
                } else if current != nil || !imageID.supported {
                    Label(attachment.fileName, systemImage: "photo.fill")
                        .font(.caption2.weight(.medium))
                        .lineLimit(1)
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 9)
                } else {
                    ProgressView().controlSize(.mini).tint(palette.secondary)
                }
            }
            .frame(width: width, height: height)
            .clipShape(.rect(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line, lineWidth: 0.6))
        }
        .buttonStyle(.plain)
        .disabled(manualLoadPending)
        .accessibilityLabel(suppressed ? lang.t("Load image \(attachment.fileName)", zh: "点击加载图片 \(attachment.fileName)") : "预览图片 \(attachment.fileName)")
        .task(id: id) {
            // The cache can serve a disk hit while Data Saver blocks the network.
            guard imageID.supported, image == nil, !Task.isCancelled else { return }
            let fetched = await SessionImageThumbCache.shared.loadThumbnail(
                hostID: hostID,
                path: attachment.rawPath,
                store: store,
                maxSize: 640,
                manuallyRequested: manualLoad == imageID
            )
            if !Task.isCancelled, fetched != nil || id.allowFetch {
                result = (imageID, fetched)
            }
        }
    }
}

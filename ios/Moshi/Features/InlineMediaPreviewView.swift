import SwiftUI
import AVKit
import PDFKit
import UIKit

/// Inline rich-media previewer for Agent artifacts (`.mp4`/`.mov` recordings and `.pdf` reports).
enum RichMediaKind: Equatable {
    case video
    case pdf

    static func detect(pathOrURL: String) -> RichMediaKind? {
        let lower = pathOrURL.lowercased().split(separator: "?").first.map(String.init) ?? pathOrURL.lowercased()
        if lower.hasSuffix(".mp4") || lower.hasSuffix(".mov") || lower.hasSuffix(".m4v") {
            return .video
        }
        if lower.hasSuffix(".pdf") {
            return .pdf
        }
        return nil
    }
}

struct InlineMediaCard: View {
    let url: URL
    let title: String
    let kind: RichMediaKind

    @Environment(\.moshiPalette) private var palette
    @State private var showFullScreen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: kind == .video ? "play.rectangle.fill" : "doc.richtext")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer()
                Button {
                    showFullScreen = true
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                }
                .buttonStyle(.plain)
            }

            switch kind {
            case .video:
                InlineVideoPlayerBox(url: url)
                    .frame(height: 190)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
            case .pdf:
                PDFKitRepresentable(url: url, data: nil)
                    .frame(height: 220)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
            }
        }
        .padding(10)
        .background(palette.card, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line, lineWidth: 0.75))
        .sheet(isPresented: $showFullScreen) {
            NavigationStack {
                Group {
                    switch kind {
                    case .video:
                        InlineVideoPlayerBox(url: url)
                    case .pdf:
                        PDFKitRepresentable(url: url, data: nil)
                    }
                }
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { showFullScreen = false }
                    }
                }
            }
        }
    }
}

struct InlineVideoPlayerBox: View {
    let url: URL
    @State private var player: AVPlayer?

    var body: some View {
        Group {
            if let player {
                VideoPlayer(player: player)
            } else {
                ProgressView()
            }
        }
        .onAppear {
            if player == nil {
                player = AVPlayer(url: url)
            }
        }
        .onDisappear {
            player?.pause()
        }
    }
}

struct PDFKitRepresentable: UIViewRepresentable {
    let url: URL?
    let data: Data?

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        loadDocument(into: view)
        return view
    }

    func updateUIView(_ uiView: PDFView, context: Context) {
        if uiView.document == nil {
            loadDocument(into: uiView)
        }
    }

    private func loadDocument(into view: PDFView) {
        if let data, let doc = PDFDocument(data: data) {
            view.document = doc
        } else if let url {
            if url.isFileURL, let doc = PDFDocument(url: url) {
                view.document = doc
            } else {
                Task.detached(priority: .userInitiated) {
                    guard let (fetched, _) = try? await URLSession.shared.data(from: url),
                          let doc = PDFDocument(data: fetched) else { return }
                    await MainActor.run {
                        view.document = doc
                    }
                }
            }
        }
    }
}

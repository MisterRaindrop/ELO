import MoshiCore
import SwiftUI

/// Keep the rail bounded even in conversations with thousands of turns.
struct ChatTurnRailGeometry {
    static let pitch: CGFloat = 12
    let count: Int
    let range: Range<Int>
    let height: CGFloat

    init(count: Int, viewport: CGFloat, center: Int) {
        self.count = max(0, count)
        let capacity = max(1, Int(max(0, viewport - 64) / Self.pitch))
        let visible = min(self.count, capacity)
        let start = min(max(0, min(max(0, center), self.count) - visible / 2), self.count - visible)
        range = start..<(start + visible)
        height = CGFloat(visible) * Self.pitch
    }

    func index(at y: CGFloat) -> Int? {
        guard !range.isEmpty else { return nil }
        return range.lowerBound + min(range.count - 1, Int(min(height, max(0, y)) / Self.pitch))
    }

    func previewY(index: Int, viewport: CGFloat, cardHeight: CGFloat) -> CGFloat {
        let dot = (viewport - height) / 2 + (CGFloat(index - range.lowerBound) + 0.5) * Self.pitch
        let margin = min(viewport / 2, cardHeight / 2 + 6)
        return min(viewport - margin, max(margin, dot))
    }
}

struct ChatTurnRailView: View {
    let turns: [ChatTurnNode]
    let currentTurnIndex: Int
    let onJumpToTurn: (ChatTurnNode) -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var preview: Int?
    @State private var scrubOrigin: Int?
    @State private var scrubCenter: Int?
    @State private var edge = 0
    @State private var cardHeight: CGFloat = 96
    @State private var lastTouch = Date.distantPast

    private var current: Int { min(max(0, currentTurnIndex), max(0, turns.count - 1)) }

    var body: some View {
        if turns.count > 1 {
            GeometryReader { proxy in
                let size = proxy.size
                let rail = ChatTurnRailGeometry(count: turns.count, viewport: size.height,
                                                center: scrubCenter ?? current)
                let selected = min(preview ?? current, turns.count - 1)
                let width = min(268, max(0, size.width - 76))
                if size.height >= 48 {
                    track(rail, selected: selected)
                        .position(x: 12, y: size.height / 2)
                        .task(id: edge) {
                            while edge != 0 {
                                do { try await Task.sleep(for: .milliseconds(130)) } catch { return }
                                guard let preview, turns.indices.contains(preview + edge) else { return }
                                select(preview + edge)
                                scrubCenter = min(turns.count - 1, max(0, (scrubCenter ?? current) + edge))
                            }
                        }
                    if preview != nil, width > 0 {
                        Button { jump(selected) } label: {
                            ChatTurnRailPreviewCard(turn: turns[selected], turnCount: turns.count, viewportHeight: size.height)
                                .frame(width: width)
                                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { cardHeight = $0 }
                        }
                        .buttonStyle(.plain)
                        .position(x: 30 + width / 2, y: rail.previewY(index: selected, viewport: size.height, cardHeight: cardHeight))
                        .transition(.opacity)
                        .task(id: lastTouch) {
                            do { try await Task.sleep(for: .seconds(3)) } catch { return }
                            if scrubOrigin == nil { clear() }
                        }
                    }
                }
            }
            .onDisappear { clear() }
            .onChange(of: turns.first?.key) { _, _ in clear() }
            .onChange(of: current) { _, _ in if scrubOrigin == nil { clear() } }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: preview != nil)
        }
    }

    private func track(_ rail: ChatTurnRailGeometry, selected: Int) -> some View {
        let hiddenAbove = rail.range.lowerBound > 0
        let hiddenBelow = rail.range.upperBound < rail.count
        return VStack(spacing: 0) {
            ForEach(rail.range, id: \.self) { index in
                Circle().fill(palette.ink.opacity(index == selected ? 1 : 0.4))
                    .frame(width: 6, height: 6).frame(height: ChatTurnRailGeometry.pitch)
            }
        }
        .frame(width: 26)
        .mask(LinearGradient(stops: [
            .init(color: .black.opacity(hiddenAbove ? 0.2 : 1), location: 0),
            .init(color: .black, location: min(0.5, 18 / rail.height)),
            .init(color: .black, location: max(0.5, 1 - 18 / rail.height)),
            .init(color: .black.opacity(hiddenBelow ? 0.2 : 1), location: 1)
        ], startPoint: .top, endPoint: .bottom))
        .opacity(preview == nil ? 0.55 : 1)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.30), value: preview == nil)
        .contentShape(Rectangle())
        .gesture(DragGesture(minimumDistance: 0)
            .onChanged { value in
                guard let index = rail.index(at: value.location.y) else { return }
                if scrubOrigin == nil { scrubOrigin = index; scrubCenter = current }
                select(index)
                edge = value.location.y < 4 && hiddenAbove ? -1 :
                    (value.location.y > rail.height - 4 && hiddenBelow ? 1 : 0)
            }
            .onEnded { value in
                let moved = preview != scrubOrigin || abs(value.translation.height) >= 4
                edge = 0
                scrubOrigin = nil
                lastTouch = .now
                if moved, let preview { jump(preview) }
            })
        .accessibilityElement(children: .ignore)
        .accessibilityIdentifier("chat.turnRail")
        .accessibilityLabel(lang.t("Conversation turns", zh: "对话轮次"))
        .accessibilityValue("\(selected + 1)/\(turns.count) \(turns[selected].userSummary)")
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: jump(selected + 1)
            case .decrement: jump(selected - 1)
            @unknown default: break
            }
        }
        .accessibilityAction(named: Text(lang.t("Previous turn", zh: "上一条提问"))) { jump(selected - 1) }
        .accessibilityAction(named: Text(lang.t("Next turn", zh: "下一条提问"))) { jump(selected + 1) }
    }

    private func select(_ index: Int) {
        guard preview != index else { return }
        if preview != nil { Haptics.select() }
        preview = index
    }

    private func clear() {
        edge = 0
        scrubOrigin = nil
        scrubCenter = nil
        preview = nil
    }

    private func jump(_ index: Int) {
        clear()
        guard turns.indices.contains(index) else { return }
        onJumpToTurn(turns[index])
    }
}

/// A finite height proposal is a ceiling here. Always measure at the actual
/// wrapping width with an unspecified height before positioning the preview.
private struct CappedHeightLayout: Layout {
    let limit: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let natural = subviews[0].sizeThatFits(.init(width: proposal.width, height: nil))
        guard natural.height > limit else { return natural }
        let compact = subviews[0].sizeThatFits(.init(width: proposal.width, height: limit))
        return CGSize(width: natural.width, height: min(limit, max(44, compact.height)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: CGPoint(x: bounds.midX, y: bounds.midY), anchor: .center,
                          proposal: ProposedViewSize(bounds.size))
    }
}

struct ChatTurnRailPreviewCard: View {
    let turn: ChatTurnNode
    let turnCount: Int
    let viewportHeight: CGFloat
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        CappedHeightLayout(limit: max(44, viewportHeight - 16)) {
            ViewThatFits(in: .vertical) {
                card(compact: false)
                card(compact: true)
                // A very short viewport (e.g. above the keyboard) can still show the question.
                title.lineLimit(1).padding(.horizontal, 13).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .multilineTextAlignment(.leading)
        .clipped()
        .chatFloatingSurface(radius: 14)
    }

    private func card(compact: Bool) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            title.lineLimit(compact ? 1 : 2)
            if let summary = turn.assistantSummary {
                Text(summary)
                    .font(ChatTypography.railSummary.font(for: typeSize))
                    .foregroundStyle(palette.secondary)
                    .lineLimit(compact ? 1 : 3)
                    .lineSpacing(ChatTypography.railSummary.lineSpacing)
            }
            HStack {
                Text("\(turn.ordinal)/\(turnCount)")
                Spacer()
                if let label = turn.timeLabel { Text(label) }
            }
            .font(.caption2.monospacedDigit())
            .foregroundStyle(palette.faint)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 11)
    }

    private var title: some View {
        Text(turn.userSummary)
            .font(ChatTypography.railTitle.font(for: typeSize))
            .foregroundStyle(palette.ink)
            .lineSpacing(ChatTypography.railTitle.lineSpacing)
    }
}

struct ChatJumpToLatestPill: View {
    let onJump: () -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        Button(action: onJump) {
            HStack(spacing: 5) {
                Text(lang.t("Jump to latest", zh: "回到最新"))
                Image(systemName: "arrow.down").imageScale(.small)
            }
            .font(.caption.weight(.medium)).foregroundStyle(palette.ink)
            .padding(.horizontal, 13).frame(minHeight: 28)
            .chatFloatingSurface(radius: 14)
            .padding(.vertical, 8).contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

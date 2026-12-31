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
    @State private var cardHeight: CGFloat = 128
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
                            previewCard(turns[selected])
                                .frame(width: width)
                                .frame(maxHeight: max(0, size.height - 12))
                                .clipped()
                                .chatFloatingSurface(radius: 16)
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

    private func previewCard(_ turn: ChatTurnNode) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(turn.userSummary).font(.footnote.weight(.semibold)).foregroundStyle(palette.ink).lineLimit(2)
            if let summary = turn.assistantSummary {
                Text(summary).font(.caption).foregroundStyle(palette.secondary).lineLimit(3)
            }
            HStack {
                Text("\(turn.ordinal)/\(turns.count)")
                Spacer()
                if let label = turn.timeLabel { Text(label) }
            }.font(.caption2.monospacedDigit()).foregroundStyle(palette.faint)
        }.multilineTextAlignment(.leading).padding(14)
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

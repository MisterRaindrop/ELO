import SwiftUI

/// Narrow columns leave the desktop action gutter beside a wrapped prompt.
struct UserBubbleLayout: Layout {
    private func bubbleWidth(_ width: CGFloat) -> CGFloat {
        width < 560 ? min(width * 0.9, max(0, width - 56)) : width * 0.8
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let size = subviews[0].sizeThatFits(.init(width: proposal.width.map(bubbleWidth), height: nil))
        return CGSize(width: proposal.width ?? size.width, height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: CGPoint(x: bounds.maxX, y: bounds.minY), anchor: .topTrailing,
                          proposal: .init(width: bubbleWidth(bounds.width), height: nil))
    }
}

extension View {
    func chatGlassBubble() -> some View { modifier(ChatGlassBubble()) }
    func chatScrollFade(enabled: Bool = true) -> some View {
        overlay(alignment: .bottom) { if enabled { ChatScrollFade() } }
    }

    func chatFloatingSurface(radius: CGFloat) -> some View {
        modifier(ChatFloatingSurface(radius: radius))
    }
}

private struct ChatScrollFade: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        if !reduceTransparency {
            LinearGradient(colors: [palette.chatCanvas.opacity(0), palette.chatCanvas],
                           startPoint: .top, endPoint: .bottom)
                .frame(height: 24).allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}

private struct ChatFloatingSurface: ViewModifier {
    @Environment(\.moshiPalette) private var palette
    let radius: CGFloat

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content.background(palette.chatFloatFill, in: shape)
            .overlay(shape.strokeBorder(palette.subtleLine, lineWidth: 0.75))
            .shadow(color: .black.opacity(palette.dark ? 0.34 : 0.09), radius: 9, y: 4)
            .shadow(color: .black.opacity(0.06), radius: 2, y: 1)
    }
}

private struct ChatGlassBubble: ViewModifier {
    @Environment(\.moshiPalette) private var palette

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        content.background {
            shape.inset(by: 8).fill(Color.black.opacity(palette.dark ? 0.24 : 0.075))
                .blur(radius: 14).offset(y: 9)
            shape.fill(palette.chatBubbleFill)
                .overlay(shape.strokeBorder(palette.chatBubbleRing, lineWidth: 0.75))
                .overlay(shape.strokeBorder(.linearGradient(colors: [palette.chatBubbleTopHighlight, .clear],
                                                           startPoint: .top, endPoint: .center), lineWidth: 1))
                .shadow(color: .black.opacity(palette.dark ? 0.22 : 0.045), radius: 4, y: 2)
        }
    }
}

struct ChatComposerGlass: ViewModifier {
    let focused: Bool
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        // The 34pt action circle is inset by 7pt. Keep both corners concentric.
        let shape = RoundedRectangle(cornerRadius: 24, style: .continuous)
        let frame = RoundedRectangle(cornerRadius: 28, style: .continuous)
        let ring = focused ? palette.decorative : palette.subtleLine
        let shine = Color.white.opacity(palette.dark ? (focused ? 0.11 : 0.085) : 0.9)
        // Keep the recessed frame outside the two-row layout and its hit targets.
        content.background {
            ZStack {
                frame.fill(palette.chatComposerFrame)
                    .overlay(frame.strokeBorder(palette.chatComposerOuterRing, lineWidth: 0.75))
                    .padding(-4)
                    .shadow(color: .black.opacity(palette.dark ? 0.32 : 0.065),
                            radius: focused ? 14 : 9, y: focused ? 5 : 3)
                shape.fill(palette.chatComposerFill)
                    .overlay(shape.strokeBorder(ring, lineWidth: 1))
                    .overlay(shape.strokeBorder(.linearGradient(colors: [shine, .clear],
                                                               startPoint: .top, endPoint: .center), lineWidth: 1))
                    .shadow(color: .black.opacity(palette.dark ? 0.24 : 0.06), radius: 2, y: 1)
            }.animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: focused)
        }
    }
}

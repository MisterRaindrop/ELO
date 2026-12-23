import SwiftUI

/// Measure once per subview change, then reuse the sizes for all width proposals and placement.
struct FeatureBadgeLayout: Layout {
    var horizontalSpacing: CGFloat = 6
    var verticalSpacing: CGFloat = 6
    var fillsWidth = false

    func makeCache(subviews: Subviews) -> [CGSize] {
        subviews.map { $0.sizeThatFits(.unspecified) }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout [CGSize]) -> CGSize {
        layout(cache, width: proposal.width ?? .infinity) { _, _ in }
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout [CGSize]) {
        _ = layout(cache, width: bounds.width) { index, frame in
            subviews[index].place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                                  anchor: .topLeading, proposal: ProposedViewSize(frame.size))
        }
    }

    func layout(_ sizes: [CGSize], width: CGFloat, place: (Int, CGRect) -> Void) -> CGSize {
        var x: CGFloat = 0, y: CGFloat = 0, height: CGFloat = 0, widest: CGFloat = 0
        for (index, size) in sizes.enumerated() {
            if x > 0 && x + size.width > width {
                x = 0
                y += height + verticalSpacing
                height = 0
            }
            place(index, CGRect(origin: CGPoint(x: x, y: y), size: size))
            height = max(height, size.height)
            widest = max(widest, x + size.width)
            x += size.width + horizontalSpacing
        }
        return CGSize(width: fillsWidth && width.isFinite ? width : min(width, widest), height: y + height)
    }
}

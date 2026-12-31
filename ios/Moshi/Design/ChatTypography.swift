import CoreText
import SwiftUI
import UIKit

/// Reading styles shared by the background text layout worker and SwiftUI chat rows.
/// Sizes are specified at Dynamic Type Large. Keep the surrounding controls on system fonts.
struct ChatTypography: Sendable {
    private let size: CGFloat
    private var weight: UIFont.Weight = .regular
    private var metrics: UIFont.TextStyle = .body
    private var monospaced = false
    var tracking: CGFloat = 0
    var lineSpacing: CGFloat = 0
    var before: CGFloat = 0
    var after: CGFloat = 0
    private var maximumLineHeight: CGFloat = 0

    static let bodyLineSpacing: CGFloat = 5
    static let bodyTracking: CGFloat = 0.2
    static let userBubbleLineSpacing: CGFloat = 3.5
    static let userBubbleTracking: CGFloat = 0.15
    static let paragraphSpacing: CGFloat = 10
    static let listItemSpacing: CGFloat = 5.5
    static let quoteIndent: CGFloat = 12
    static let ruleBefore: CGFloat = 6
    static let ruleAfter: CGFloat = 10

    static let body = Self(size: 15.5, tracking: bodyTracking, lineSpacing: bodyLineSpacing, after: paragraphSpacing)
    static let bodyStrong = Self(size: body.size, weight: .semibold, tracking: bodyTracking,
                                 lineSpacing: bodyLineSpacing, after: paragraphSpacing)
    static let h1 = Self(size: 19.5, weight: .semibold, metrics: .title3, tracking: -0.25,
                         lineSpacing: 3, before: 18, after: 6)
    static let h2 = Self(size: 17, weight: .semibold, metrics: .headline, tracking: -0.2,
                         lineSpacing: 3, before: 15, after: 5)
    static let h3 = Self(size: 15.5, weight: .semibold, tracking: -0.1, lineSpacing: 3, before: 12, after: 4)
    static let inlineCode = Self(size: body.size * 0.87, monospaced: true)
    static let listItem = Self(size: body.size, tracking: bodyTracking, lineSpacing: 4, after: paragraphSpacing)
    private static let bullet = Self(size: 12.5, weight: .medium)
    static let quote = Self(size: 15, tracking: 0.15, lineSpacing: 4.5, before: 10, after: 10)
    static let rule = Self(size: 1, before: ruleBefore, after: ruleAfter, maximumLineHeight: 0.5)
    static let userBubble = Self(size: 15.5, tracking: userBubbleTracking, lineSpacing: userBubbleLineSpacing)
    static let railTitle = Self(size: 13.5, weight: .semibold, metrics: .footnote, lineSpacing: 2)
    static let railSummary = Self(size: 12.5, metrics: .caption1, lineSpacing: 2.5)

    static func heading(_ level: Int) -> Self {
        switch level {
        case 1: h1
        case 2: h2
        default: h3
        }
    }

    private static func face(for weight: UIFont.Weight) -> String {
        switch weight {
        case .semibold, .bold: "MiSans-Semibold"
        case .medium: "MiSans-Medium"
        default: "MiSans-Regular"
        }
    }

    // UIAppFonts normally does this first. Swift's static initialization also serializes
    // the fallback when a preview and a prefetch worker request the first font together.
    private static let registered: Bool = {
        var complete = true
        for weight: UIFont.Weight in [.regular, .medium, .semibold] {
            let name = face(for: weight)
            if UIFont(name: name, size: 15.5) != nil { continue }
            if let url = Bundle.main.url(forResource: name, withExtension: "otf") {
                CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
            }
            if UIFont(name: name, size: 15.5) == nil { complete = false }
        }
        return complete
    }()

    @discardableResult
    static func registerBundledFontsIfNeeded() -> Bool { registered }

    func uiFont(compatibleWith traits: UITraitCollection, intent: InlinePresentationIntent = []) -> UIFont {
        let token = intent.contains(.code) ? Self.inlineCode : self
        let weight: UIFont.Weight = intent.contains(.stronglyEmphasized) ? .semibold : token.weight
        let size = traits.preferredContentSizeCategory == .large ? token.size
            : UIFontMetrics(forTextStyle: token.metrics).scaledValue(for: token.size, compatibleWith: traits)
        let font: UIFont
        if token.monospaced {
            font = .monospacedSystemFont(ofSize: size, weight: weight)
        } else {
            Self.registerBundledFontsIfNeeded()
            font = UIFont(name: Self.face(for: weight), size: size) ?? .systemFont(ofSize: size, weight: weight)
        }
        guard intent.contains(.emphasized) else { return font }
        // MiSans has no italic face. Keep its weight and shear the glyphs about the baseline.
        var shear = CGAffineTransform(a: 1, b: 0, c: 0.16, d: 1, tx: 0, ty: 0)
        return CTFontCreateCopyWithAttributes(font as CTFont, 0, &shear, nil) as UIFont
    }

    static func inlineCodeUI(compatibleWith traits: UITraitCollection, intent: InlinePresentationIntent = []) -> UIFont {
        inlineCode.uiFont(compatibleWith: traits, intent: intent)
    }

    func font(for size: DynamicTypeSize) -> Font {
        Font(uiFont(compatibleWith: UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(size))))
    }

    func paragraphStyle(first: Bool, marker: ListMarker? = nil, indent: CGFloat = 0,
                        spacingAfter: CGFloat? = nil) -> NSParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.lineSpacing = lineSpacing
        style.maximumLineHeight = maximumLineHeight
        style.paragraphSpacingBefore = first ? 0 : before
        style.paragraphSpacing = spacingAfter ?? after
        style.firstLineHeadIndent = marker?.indent ?? indent
        if let marker {
            style.headIndent = marker.indent + marker.width
            style.tabStops = [NSTextTab(textAlignment: .left, location: style.headIndent)]
        } else {
            style.headIndent = indent
        }
        return style.copy() as! NSParagraphStyle
    }

    struct ListMarker {
        let font: UIFont
        let indent: CGFloat
        let width: CGFloat
    }

    static func listMarker(_ marker: String, depth: Int, compatibleWith traits: UITraitCollection) -> ListMarker {
        let base = body.uiFont(compatibleWith: traits)
        let scale = base.pointSize / body.size
        let indent = CGFloat(depth) * 16
        if marker == "•" {
            // MiSans gives this glyph a full em. At body size it would overshoot the
            // 15pt tab stop and TextKit could leave the bullet on a line by itself.
            return ListMarker(font: bullet.uiFont(compatibleWith: traits), indent: indent, width: 15 * scale)
        }
        let font = UIFont.monospacedDigitSystemFont(ofSize: 12.5 * scale, weight: .medium)
        // Longer ordinals must not run past the tab stop and jump to the next default tab.
        let width = (marker as NSString).size(withAttributes: [.font: font]).width
        return ListMarker(font: font, indent: indent, width: max(22 * scale, ceil(width + scale)))
    }
}

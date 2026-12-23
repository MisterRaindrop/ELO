import AppKit
import CoreGraphics
import Foundation

// Generates opaque full-bleed 1024x1024 iOS App Icons faithful to `build/icon.svg` (ELO brand).
// iOS applies its own squircle mask, so the background gradient fills 100% of the canvas edge-to-edge.

func color(_ hex: UInt32, alpha: CGFloat = 1.0) -> CGColor {
    let r = CGFloat((hex >> 16) & 0xFF) / 255.0
    let g = CGFloat((hex >> 8) & 0xFF) / 255.0
    let b = CGFloat(hex & 0xFF) / 255.0
    return CGColor(colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!, components: [r, g, b, alpha])!
}

func renderELOIcon(outputURL: URL, showDevBadge: Bool) throws {
    let size = 1024
    let s = CGFloat(size)
    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let ctx = CGContext(
        data: nil,
        width: size,
        height: size,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ) else {
        fatalError("Failed to create CGContext")
    }

    // Flip to SVG top-left coordinate system so coordinates match `build/icon.svg` 1:1.
    ctx.translateBy(x: 0, y: s)
    ctx.scaleBy(x: 1, y: -1)

    // 1. Full-bleed midnight background gradient (#17192E -> #0B0C18 -> #05060C)
    let bgGradient = CGGradient(
        colorsSpace: cs,
        colors: [color(0x17192E), color(0x0B0C18), color(0x05060C)] as CFArray,
        locations: [0.0, 0.52, 1.0]
    )!
    ctx.drawLinearGradient(
        bgGradient,
        start: CGPoint(x: s * 0.12, y: 0),
        end: CGPoint(x: s * 0.88, y: s),
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )

    // 2. Ambient radial glow (#7B61FF 30% -> #2CD8F5 9% -> #05060C 0%)
    let glowGradient = CGGradient(
        colorsSpace: cs,
        colors: [color(0x7B61FF, alpha: 0.30), color(0x2CD8F5, alpha: 0.09), color(0x05060C, alpha: 0.0)] as CFArray,
        locations: [0.0, 0.55, 1.0]
    )!
    ctx.drawRadialGradient(
        glowGradient,
        startCenter: CGPoint(x: s * 0.48, y: s * 0.46),
        startRadius: 0,
        endCenter: CGPoint(x: s * 0.48, y: s * 0.46),
        endRadius: s * 0.50,
        options: []
    )

    // 3. Even-odd ring clip matching build/icon.svg (outer r=314, inner r=150 centered at 512,512)
    ctx.saveGState()
    let ringPath = CGMutablePath()
    ringPath.addEllipse(in: CGRect(x: 512 - 314, y: 512 - 314, width: 628, height: 628))
    ringPath.addEllipse(in: CGRect(x: 512 - 150, y: 512 - 150, width: 300, height: 300))
    ctx.addPath(ringPath)
    ctx.clip(using: .evenOdd)

    // Outer ring luminous gradient (#FFFFFF -> #BFB5FF -> #6B5BFF -> #28D7F5)
    let outerGradient = CGGradient(
        colorsSpace: cs,
        colors: [color(0xFFFFFF), color(0xBFB5FF), color(0x6B5BFF), color(0x28D7F5)] as CFArray,
        locations: [0.0, 0.28, 0.65, 1.0]
    )!
    ctx.drawLinearGradient(
        outerGradient,
        start: CGPoint(x: 512 - 318 * 0.76, y: 512 - 318 * 0.80),
        end: CGPoint(x: 512 + 318 * 0.76, y: 512 + 318 * 0.80),
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )

    // Inner band offset circle (cx=564, cy=552, r=274, opacity 0.68)
    ctx.saveGState()
    let innerCircle = CGPath(ellipseIn: CGRect(x: 564 - 274, y: 552 - 274, width: 548, height: 548), transform: nil)
    ctx.addPath(innerCircle)
    ctx.clip()
    ctx.setAlpha(0.68)
    let innerGradient = CGGradient(
        colorsSpace: cs,
        colors: [color(0x74F6FF), color(0x567BFF), color(0x3A2CA6)] as CFArray,
        locations: [0.0, 0.48, 1.0]
    )!
    ctx.drawLinearGradient(
        innerGradient,
        start: CGPoint(x: 564 + 274 * 0.72, y: 552 - 274 * 0.76),
        end: CGPoint(x: 564 - 274 * 0.72, y: 552 + 274 * 0.76),
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )
    ctx.restoreGState()

    // Diagonal slash line (168,814) -> (856,210) width 38 in #080912
    ctx.setStrokeColor(color(0x080912))
    ctx.setLineWidth(38)
    ctx.setLineCap(.butt)
    ctx.move(to: CGPoint(x: 168, y: 814))
    ctx.addLine(to: CGPoint(x: 856, y: 210))
    ctx.strokePath()
    ctx.restoreGState()

    // 4. Subtle ring highlights
    ctx.setStrokeColor(color(0xFFFFFF, alpha: 0.14))
    ctx.setLineWidth(3)
    ctx.strokeEllipse(in: CGRect(x: 512 - 313, y: 512 - 313, width: 626, height: 626))

    ctx.setStrokeColor(color(0xFFFFFF, alpha: 0.18))
    ctx.setLineWidth(4)
    ctx.strokeEllipse(in: CGRect(x: 512 - 150, y: 512 - 150, width: 300, height: 300))

    // 5. Optional crisp DEV pill badge at bottom-right for ELO Dev
    if showDevBadge {
        let badgeRect = CGRect(x: 696, y: 818, width: 224, height: 102)
        let badgePath = CGPath(roundedRect: badgeRect, cornerWidth: 51, cornerHeight: 51, transform: nil)
        ctx.saveGState()
        ctx.addPath(badgePath)
        ctx.setFillColor(color(0x0A0C1A, alpha: 0.88))
        ctx.fillPath()
        ctx.addPath(badgePath)
        ctx.setStrokeColor(color(0x74F6FF, alpha: 0.55))
        ctx.setLineWidth(4)
        ctx.strokePath()
        ctx.restoreGState()

        // Draw "DEV" text upright
        ctx.saveGState()
        ctx.translateBy(x: 0, y: s)
        ctx.scaleBy(x: 1, y: -1)
        let nsCtx = NSGraphicsContext(cgContext: ctx, flipped: false)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = nsCtx
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedSystemFont(ofSize: 56, weight: .bold),
            .foregroundColor: NSColor(calibratedRed: 0.94, green: 0.97, blue: 1.0, alpha: 1.0),
            .kern: 3.0,
        ]
        let label = NSAttributedString(string: "DEV", attributes: attrs)
        let textSize = label.size()
        let drawY = s - badgeRect.maxY + (badgeRect.height - textSize.height) / 2.0 - 2.0
        let drawX = badgeRect.minX + (badgeRect.width - textSize.width) / 2.0
        label.draw(at: NSPoint(x: drawX, y: drawY))
        NSGraphicsContext.restoreGraphicsState()
        ctx.restoreGState()
    }

    guard let image = ctx.makeImage() else { fatalError("Failed to make CGImage") }
    let rep = NSBitmapImageRep(cgImage: image)
    guard let png = rep.representation(using: .png, properties: [:]) else {
        fatalError("Failed to encode PNG")
    }
    try FileManager.default.createDirectory(at: outputURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    try png.write(to: outputURL, options: .atomic)
    print("Generated \(outputURL.path)")
}

let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
try renderELOIcon(
    outputURL: root.appendingPathComponent("Moshi/Assets.xcassets/AppIcon.appiconset/AppIcon.png"),
    showDevBadge: false
)
try renderELOIcon(
    outputURL: root.appendingPathComponent("Moshi/Assets.xcassets/AppIconDev.appiconset/AppIcon.png"),
    showDevBadge: true
)
try renderELOIcon(
    outputURL: root.appendingPathComponent("Moshi/Assets.xcassets/AppIconDev3.appiconset/AppIcon.png"),
    showDevBadge: false
)

import AppKit

// Run from ios/: swift scripts/generate-icon-dev.swift
// Refined Moshi Dev icon: obsidian charcoal gradient, crisp white terminal chevron,
// and Moshi status-orange cursor bar with subtle depth.
let size = 1024
let context = CGContext(
    data: nil,
    width: size,
    height: size,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
)!

// Draw in a 120x120 coordinate space with top-left origin.
context.translateBy(x: 0, y: CGFloat(size))
context.scaleBy(x: CGFloat(size) / 120, y: -CGFloat(size) / 120)

// Deep obsidian background gradient (matches Moshi dark mode + Dev3 lineage).
let bgColors = [
    CGColor(srgbRed: 0.125, green: 0.133, blue: 0.157, alpha: 1),
    CGColor(srgbRed: 0.035, green: 0.038, blue: 0.047, alpha: 1)
] as CFArray
let bgGradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: bgColors, locations: [0, 1])!
context.drawLinearGradient(bgGradient, start: CGPoint(x: 0, y: 0), end: CGPoint(x: 0, y: 120), options: [])

// Subtle top specular radial glow for icon depth.
let glowColors = [
    CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.07),
    CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.0)
] as CFArray
let glow = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: glowColors, locations: [0, 1])!
context.drawRadialGradient(
    glow,
    startCenter: CGPoint(x: 60, y: 18),
    startRadius: 2,
    endCenter: CGPoint(x: 60, y: 18),
    endRadius: 72,
    options: []
)

// Crisp white prompt chevron `>`.
context.saveGState()
context.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
context.setLineWidth(11.5)
context.setLineCap(.round)
context.setLineJoin(.round)
context.move(to: CGPoint(x: 33, y: 38))
context.addLine(to: CGPoint(x: 60, y: 60))
context.addLine(to: CGPoint(x: 33, y: 82))
context.strokePath()
context.restoreGState()

// Warm status-orange cursor bar `_` (matches Palette.needDot dark 0xff9f0a).
let cursorRect = CGRect(x: 67, y: 72, width: 24, height: 10.5)
let cursorPath = CGPath(roundedRect: cursorRect, cornerWidth: 4, cornerHeight: 4, transform: nil)
context.saveGState()
context.setShadow(
    offset: CGSize(width: 0, height: 0),
    blur: 14,
    color: CGColor(srgbRed: 1, green: 0.58, blue: 0.04, alpha: 0.45)
)
context.setFillColor(CGColor(srgbRed: 1, green: 0.624, blue: 0.039, alpha: 1))
context.addPath(cursorPath)
context.fillPath()
context.restoreGState()

let output = NSBitmapImageRep(cgImage: context.makeImage()!)
for rel in [
    "Moshi/Assets.xcassets/AppIconDev.appiconset/AppIcon.png",
    "Moshi/Assets.xcassets/AppIconDev3.appiconset/AppIcon.png",
] {
    let target = URL(fileURLWithPath: rel)
    try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
    try output.representation(using: .png, properties: [:])!.write(to: target)
}
print("Generated refined Moshi Dev icons.")

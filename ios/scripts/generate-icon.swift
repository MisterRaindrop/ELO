import AppKit

// Run from the repository root: swift scripts/generate-icon.swift
let canvas = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: canvas)
let bounds = NSRect(x: 0, y: 0, width: 1024, height: 1024)
NSGradient(starting: NSColor(srgbRed: 0.10, green: 0.34, blue: 0.82, alpha: 1), ending: NSColor(srgbRed: 0.47, green: 0.73, blue: 1, alpha: 1))!.draw(in: bounds, angle: 65)
let symbol = NSImage(systemSymbolName: "command", accessibilityDescription: nil)!
    .withSymbolConfiguration(.init(pointSize: 530, weight: .medium))!
    .withSymbolConfiguration(.init(paletteColors: [.white]))!
symbol.draw(in: NSRect(x: 237, y: 237, width: 550, height: 550))
NSGraphicsContext.restoreGraphicsState()
// AppKit renders into RGBA; flatten into an opaque RGB context for App Store icons.
let opaque = CGContext(data: nil, width: 1024, height: 1024, bitsPerComponent: 8,
                       bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                       bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
opaque.draw(canvas.cgImage!, in: bounds)
let output = NSBitmapImageRep(cgImage: opaque.makeImage()!)
let target = URL(fileURLWithPath: "Moshi/Assets.xcassets/AppIcon.appiconset/AppIcon.png")
try output.representation(using: .png, properties: [:])!.write(to: target)

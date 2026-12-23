import AppKit

// Run from the repository root: swift scripts/generate-icon-dev3.swift
// The Dev3 icon: a white prompt chevron and an orange cursor on near-black.
let size = 1024
let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
                        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
// Draw in a 120-unit box with the origin at the top left.
context.translateBy(x: 0, y: CGFloat(size))
context.scaleBy(x: CGFloat(size) / 120, y: -CGFloat(size) / 120)

let colors = [CGColor(srgbRed: 0.176, green: 0.188, blue: 0.224, alpha: 1), CGColor(srgbRed: 0.047, green: 0.051, blue: 0.063, alpha: 1)] as CFArray
let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1])!
context.drawLinearGradient(gradient, start: CGPoint(x: 0, y: 0), end: CGPoint(x: 0, y: 120), options: [])

context.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
context.setLineWidth(11); context.setLineCap(.round); context.setLineJoin(.round)
context.move(to: CGPoint(x: 36, y: 40)); context.addLine(to: CGPoint(x: 62, y: 60)); context.addLine(to: CGPoint(x: 36, y: 80))
context.strokePath()

context.setFillColor(CGColor(srgbRed: 1, green: 0.624, blue: 0.039, alpha: 1))
context.addPath(CGPath(roundedRect: CGRect(x: 68, y: 72, width: 22, height: 10), cornerWidth: 3, cornerHeight: 3, transform: nil))
context.fillPath()

let output = NSBitmapImageRep(cgImage: context.makeImage()!)
let target = URL(fileURLWithPath: "Moshi/Assets.xcassets/AppIconDev3.appiconset/AppIcon.png")
try output.representation(using: .png, properties: [:])!.write(to: target)

import XCTest
import UIKit
@testable import Moshi

@MainActor final class GhosttyRendererTests: XCTestCase {
    func testModeObservationSurvivesChunksAndIgnoresEscapeStrings() {
        var modes = TerminalModeTracker()
        for chunk in ["\u{1b}", "[?20", "04;1049", "h"] { modes.feed(chunk) }
        XCTAssertTrue(modes.bracketedPaste)
        XCTAssertTrue(modes.alternateScreen)
        modes.feed("\u{1b}]0;title\u{1b}[?2004l\u{7}")
        XCTAssertTrue(modes.bracketedPaste)
        modes.feed("\u{1b}Pq\u{1b}[?1049l\u{1b}\\")
        XCTAssertTrue(modes.alternateScreen)
        modes.feed("\u{1b}[?2004;1049l")
        XCTAssertFalse(modes.bracketedPaste)
        XCTAssertFalse(modes.alternateScreen)
        modes.feed("\u{1b}[?2004h\u{1b}c")
        XCTAssertFalse(modes.bracketedPaste)
    }

    func testMountedGhosttyRendersDimAndChinesePartialRepaint() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 430, height: 932)
        let root = UIViewController()
        window.rootViewController = root
        let model = LiveTerminalModel()
        let terminal = NativeTerminalSurface(frame: CGRect(x: 0, y: 100, width: 414, height: 500))
        terminal.bind(to: model)
        model.view = terminal
        terminal.applyAppearance(font: .menlo, size: 16, foreground: .black, background: .white)
        root.view.addSubview(terminal)
        window.makeKeyAndVisible()
        root.view.layoutIfNeeded()
        defer { terminal.stop(); window.isHidden = true }
        for _ in 0..<100 where terminal.surface == nil { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertNotNil(terminal.surface)
        XCTAssertNil(terminal.controller?.lastConfigurationIssue)

        terminal.receiveOutput("\u{1b}[?25l\u{1b}[2J\u{1b}[H\u{1b}[2mMMMMMMMM\u{1b}[22m\r\nMMMMMMMM")
        try await Task.sleep(for: .milliseconds(400))
        let image = try XCTUnwrap(snapshot(terminal))
        let dimShot = XCTAttachment(image: image); dimShot.name = "dev2-dim-versus-normal"; dimShot.lifetime = .keepAlways; add(dimShot)
        let uiWidth = ("M" as NSString).size(withAttributes: [.font: UIFont(name: "Menlo-Regular", size: 16)!]).width
        XCTAssertEqual(terminal.cellWidth, uiWidth, accuracy: 0.7, "The same app font size must have comparable cell widths")
        let rowHeight = terminal.cellHeight
        let dim = try darkness(image, rect: CGRect(x: 0, y: 0, width: 120, height: rowHeight))
        let normal = try darkness(image, rect: CGRect(x: 0, y: rowHeight, width: 120, height: rowHeight))
        XCTAssertGreaterThan(normal, 0.02)
        // Assert visible gray, not an exact alpha: Metal's compositing and
        // antialiasing differ from the UIKit renderer at the same point size.
        XCTAssertGreaterThan(dim / normal, 0.2, "Dim text must remain visible")
        XCTAssertLessThan(dim / normal, 0.75, "SGR 2 must visibly dim text")

        terminal.receiveOutput("\u{1b}[2J\u{1b}[H❯ \u{1b}[2m明天日报发出后再帮我核对一下\u{1b}[0m")
        try await Task.sleep(for: .milliseconds(150))
        // Replace just the editable line, with fragments spanning the erase
        // sequence. No whole-screen clear hides a stale glyph or cursor.
        for part in ["\u{1b}[1;3H", "当前", "什么", "状态", "\u{1b}[", "K", "\u{1b}[?25l"] {
            terminal.receiveOutput(part)
        }
        try await Task.sleep(for: .milliseconds(300))
        let text = terminal.assistantScreen().text
        XCTAssertTrue(text.contains("❯ 当前什么状态"))
        XCTAssertFalse(text.contains("明天"))
        XCTAssertFalse(text.contains("核对"))
        let partial = try XCTUnwrap(snapshot(terminal))
        terminal.receiveOutput("\u{1b}[2J\u{1b}[H❯ 当前什么状态\u{1b}[?25l")
        try await Task.sleep(for: .milliseconds(300))
        let full = try XCTUnwrap(snapshot(terminal))
        let partialPixels = try pixels(partial)
        let fullPixels = try pixels(full)
        XCTAssertEqual(partialPixels.count, fullPixels.count)
        let changed = zip(partialPixels, fullPixels).filter { abs(Int($0.0) - Int($0.1)) > 10 }.count
        XCTAssertLessThan(Double(changed) / Double(fullPixels.count), 0.001, "Partial repaint must match a clean rendering")
        let shot = XCTAttachment(image: partial); shot.name = "dev2-partial-chinese-repaint"; shot.lifetime = .keepAlways; add(shot)
    }

    func testRenderVisibilityKeepsTheSurfaceAndAcceptsOutputWhileHidden() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 430, height: 932)
        let root = UIViewController()
        window.rootViewController = root
        let model = LiveTerminalModel()
        let terminal = NativeTerminalSurface(frame: CGRect(x: 0, y: 100, width: 414, height: 500))
        terminal.renderingVisible = false
        terminal.bind(to: model)
        terminal.applyAppearance(font: .menlo, size: 16, foreground: .black, background: .white)
        root.view.addSubview(terminal)
        window.makeKeyAndVisible()
        root.view.layoutIfNeeded()
        defer { terminal.stop(); window.isHidden = true }
        for _ in 0..<100 where terminal.surface == nil { try await Task.sleep(for: .milliseconds(20)) }
        let original = try XCTUnwrap(terminal.surface)

        let text = "Output received in chat mode"
        terminal.receiveOutput(text)
        for _ in 0..<100 where !terminal.assistantScreen().text.contains(text) {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(terminal.assistantScreen().text.contains(text))

        terminal.renderingVisible = true
        XCTAssertTrue(terminal.surface === original)
        XCTAssertTrue(terminal.assistantScreen().text.contains(text))
    }

    private func snapshot(_ view: UIView) -> UIImage? {
        let renderer = UIGraphicsImageRenderer(bounds: view.bounds)
        return renderer.image { _ in view.drawHierarchy(in: view.bounds, afterScreenUpdates: true) }
    }
    private func darkness(_ image: UIImage, rect: CGRect) throws -> Double {
        let cg = try XCTUnwrap(image.cgImage)
        let scale = image.scale
        let crop = try XCTUnwrap(cg.cropping(to: CGRect(x: rect.minX * scale, y: rect.minY * scale, width: rect.width * scale, height: rect.height * scale)))
        let bytes = try pixels(UIImage(cgImage: crop))
        var sum = 0.0
        for i in stride(from: 0, to: bytes.count, by: 4) {
            let brightness = Int(bytes[i]) + Int(bytes[i + 1]) + Int(bytes[i + 2])
            sum += Double(765 - brightness) / 765.0
        }
        return sum / Double(bytes.count / 4)
    }
    private func pixels(_ image: UIImage) throws -> [UInt8] {
        let cg = try XCTUnwrap(image.cgImage)
        var bytes = [UInt8](repeating: 0, count: cg.width * cg.height * 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        try bytes.withUnsafeMutableBytes { data in
            let context = try XCTUnwrap(CGContext(data: data.baseAddress, width: cg.width, height: cg.height, bitsPerComponent: 8, bytesPerRow: cg.width * 4, space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(cg, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
        }
        return bytes
    }
}

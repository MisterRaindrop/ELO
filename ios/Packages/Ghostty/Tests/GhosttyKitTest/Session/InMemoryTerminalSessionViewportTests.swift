import AppKit
import Foundation
import GhosttyKit
@testable import GhosttyTerminal
import Testing

@MainActor
struct InMemoryTerminalSessionViewportTests {
    @Test
    func `keyboard probes only its tail and stops at the last occupied row`() {
        let rows = 61 ..< 80
        for last in rows {
            var probes: [Range<Int>] = []
            let actual = TerminalSurface.lastNonBlankRow(in: rows) { range in
                probes.append(range)
                return range.contains(last) || range.contains(61)
            }
            #expect(actual == last)
            #expect(probes.allSatisfy { $0.count <= 8 && $0.lowerBound >= 61 && $0.upperBound <= 80 })
            if last == 79 { #expect(probes == [79 ..< 80]) }
        }
        var emptyReads = 0
        #expect(TerminalSurface.lastNonBlankRow(in: rows) { _ in emptyReads += 1; return false } == nil)
        #expect(emptyReads == 4)
        #expect(TerminalSurface.lastNonBlankRow(in: 80 ..< 80) { _ in Issue.record("no hidden rows"); return true } == nil)
        var tallProbes: [Range<Int>] = []
        let oldest = TerminalSurface.lastNonBlankRow(in: 1 ..< 1024) { range in
            tallProbes.append(range)
            return range.contains(991)
        }
        #expect(oldest == 991)
        #expect(tallProbes.count == 8)
        #expect(tallProbes.allSatisfy { $0.count <= 8 && $0.lowerBound >= 991 })
    }

    @Test
    func `viewport tail respects soft wraps wide text whitespace and erasure`() throws {
        let harness = ViewportHarness()
        defer { harness.tearDown() }
        let size = try #require(harness.surface.size())
        let row = Int(size.rows) - 4
        #expect(row > 0)
        harness.receive("\u{1B}[\(row);1H" + String(repeating: "x", count: Int(size.columns)) + "中文\r\n  \u{3000} ")
        #expect(harness.surface.lastNonBlankViewportRow(startingAt: row - 1) == row)
        #expect(harness.surface.lastNonBlankViewportRow(startingAt: row + 1) == nil)
        #expect(harness.surface.lastNonBlankViewportRow(startingAt: Int(size.rows)) == nil)
        harness.receive("\u{1B}[\(row + 1);1H\u{1B}[J")
        #expect(harness.surface.lastNonBlankViewportRow(startingAt: row - 1) == row - 1)
        #expect(harness.surface.lastNonBlankViewportRow(startingAt: row) == nil)
    }

    /// One line per viewport row is the contract callers index by. A single
    /// read over the whole viewport unwraps a soft-wrapped row into the line
    /// above it, shifting every row below.
    @Test
    func `viewport text keeps one line per row across a soft wrap`() {
        let harness = ViewportHarness()
        defer { harness.tearDown() }
        guard let size = harness.surface.size(), size.columns > 0, size.rows > 2 else {
            Issue.record("surface reports no grid")
            return
        }

        let columns = Int(size.columns)
        harness.receive(String(repeating: "x", count: columns + 5) + "\r\nmain.swift")

        guard let text = harness.session.readViewportText() else {
            Issue.record("viewport read failed")
            return
        }
        let lines = text.components(separatedBy: "\n").map { line in
            String(line.reversed().drop(while: { $0 == " " }).reversed())
        }
        #expect(lines.count == Int(size.rows))
        #expect(lines[0] == String(repeating: "x", count: columns))
        #expect(lines[1] == "xxxxx")
        #expect(lines[2] == "main.swift")
    }

    /// Every title, pwd and command mark parsed goes into ghostty's 64-slot
    /// app mailbox, drained only by a main-thread tick. A main-thread caller
    /// that waits for parsing must keep ticking, or the 65th message parks
    /// the parser and the caller forever.
    @Test(.timeLimit(.minutes(1)))
    func `waitForPendingOutput on the main thread drains a mailbox-filling replay`() {
        let harness = ViewportHarness()
        defer { harness.tearDown() }

        let titles = (0 ..< 100).map { "\u{1B}]2;title \($0)\u{07}" }.joined()
        harness.session.receive(titles + "done")
        harness.session.waitForPendingOutput()

        let firstLine = harness.session.readViewportText()?
            .components(separatedBy: "\n").first ?? ""
        #expect(firstLine.hasPrefix("done"))
    }

    /// `readViewportText()` MUST return `nil` (not crash) when no surface is
    /// attached. This is the canonical pre-surface / post-surface-teardown
    /// state — consumers may call `readViewportText` from any thread that
    /// holds a reference, and the contract is "nil means no surface."
    @Test
    func `read viewport text returns nil before surface attached`() {
        let session = InMemoryTerminalSession(write: { _ in }, resize: { _ in })
        #expect(session.readViewportText() == nil)
    }

    /// After clearing the surface, the read MUST go back to returning `nil`.
    /// Together with the test above this pins the surface-presence semantics
    /// of the public API.
    @Test
    func `read viewport text returns nil after surface cleared`() {
        let session = InMemoryTerminalSession(write: { _ in }, resize: { _ in })
        session.clearSurface(ifMatches: nil)
        #expect(session.readViewportText() == nil)
    }
}

/// An in-memory session behind a real macOS surface, so reads and waits go
/// through libghostty rather than a stand-in pointer.
@MainActor
private final class ViewportHarness {
    let session: InMemoryTerminalSession
    let coordinator = TerminalSurfaceCoordinator()
    private let platformView = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 500))

    init() {
        session = InMemoryTerminalSession(write: { _ in }, resize: { _ in })
        platformView.wantsLayer = true
        coordinator.isAttached = { true }
        coordinator.scaleFactor = { 1 }
        coordinator.viewSize = { (800, 500) }
        coordinator.platformSetup = { [platformView] config in
            config.platform_tag = GHOSTTY_PLATFORM_MACOS
            config.platform = ghostty_platform_u(
                macos: ghostty_platform_macos_s(
                    nsview: Unmanaged.passUnretained(platformView).toOpaque(),
                ),
            )
        }
        coordinator.configuration = TerminalSurfaceOptions(backend: .inMemory(session))
        coordinator.controller = TerminalController()
        precondition(coordinator.surface != nil, "surface must build for the harness")
    }

    var surface: TerminalSurface {
        coordinator.surface!
    }

    func tearDown() {
        coordinator.freeSurface()
    }

    func receive(_ text: String) {
        session.receive(Data(text.utf8))
        session.waitForPendingOutput()
    }
}

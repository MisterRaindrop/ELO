import UIKit

/// The transport cursor advances independently of vsync. Drain before changing
/// connections, accepting input, or recording a resumable grid.
struct TerminalFrameBuffer {
    static let byteLimit = 128 * 1024
    private var text = ""
    var isEmpty: Bool { text.isEmpty }

    /// A single large packet can exceed the limit. Hand it straight through.
    mutating func append(_ packet: String) -> Bool {
        if text.isEmpty { text = packet } else { text.append(packet) }
        return text.utf8.count >= Self.byteLimit
    }

    mutating func take() -> String {
        defer { text = "" }
        return text
    }

    /// Keep the copy sheet bounded, even for a multi-megabyte reset. Never
    /// append a whole large frame just to discard its prefix immediately.
    static func appendHistory(_ frame: String, to history: inout String) {
        if frame.utf8.count + history.utf8.count <= 48_000 {
            history.append(frame)
            return
        }
        let bytes = frame.utf8.count >= 36_000 ? frame.utf8 : (history + frame).utf8
        var start = bytes.index(bytes.endIndex, offsetBy: -36_000)
        while bytes[start] & 0xc0 == 0x80 { bytes.formIndex(after: &start) }
        history = String(decoding: bytes[start...], as: UTF8.self)
    }
}

/// One gate per cold open or reset. A resumed live grid never acquires one.
/// A logical wire frame can span many reads (handled by the stream decoder).
/// Across separate DATA frames there is no end-of-replay flag. Prefer a
/// catch-up acknowledgement, otherwise settle the burst without starving a
/// continuously printing terminal. Neither timer substitutes for a real draw.
struct TerminalSnapshotGate {
    enum Action { case waitForRender, checkNextFrame, scrollToBottom, reveal }
    private var firstOutput: ContinuousClock.Instant?
    private var lastOutput: ContinuousClock.Instant?
    private var confirmed = false
    private var rendered = false

    mutating func received(at now: ContinuousClock.Instant = .now) {
        if firstOutput == nil { firstOutput = now }
        lastOutput = now
        confirmed = false
        rendered = false
    }

    mutating func confirmCatchUp() { confirmed = true }
    mutating func didRender() { rendered = true }
    mutating func detached() { rendered = false }

    func isContinuous(at now: ContinuousClock.Instant) -> Bool {
        firstOutput.map { now - $0 >= .milliseconds(300) } ?? false
    }

    mutating func action(at now: ContinuousClock.Instant, pending: Bool, atBottom: Bool) -> Action {
        guard rendered, !pending else { return .waitForRender }
        if !confirmed {
            guard let lastOutput else { return .waitForRender }
            guard now - lastOutput >= .milliseconds(48) || isContinuous(at: now) else { return .checkNextFrame }
        }
        guard atBottom else {
            rendered = false
            return .scrollToBottom
        }
        return .reveal
    }
}

/// Ghostty paces drawing separately. Pace host deliveries too, in common
/// run-loop modes so scrolling and keyboard tracking don't stall output.
@MainActor final class TerminalFrameClock {
    @MainActor private final class Target: NSObject {
        weak var clock: TerminalFrameClock?
        @objc func tick() { clock?.fire() }
    }

    private let deliver: @MainActor () -> Void
    private var link: CADisplayLink?
    private var deferred: Task<Void, Never>?
    private var requested = false

    init(deliver: @escaping @MainActor () -> Void) { self.deliver = deliver }
    isolated deinit {
        link?.invalidate()
        deferred?.cancel()
    }

    func request(visible: Bool) {
        requested = true
        if !visible {
            link?.isPaused = true
            guard deferred == nil else { return }
            // Detached warm grids have no display clock. Keep parsing for
            // instant reentry without running a display link per cached tab.
            deferred = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(32)) } catch { return }
                self?.deferred = nil
                self?.fire()
            }
            return
        }
        deferred?.cancel()
        deferred = nil
        if let link {
            if link.isPaused { link.isPaused = false }
            return
        }
        let target = Target()
        target.clock = self
        let link = CADisplayLink(target: target, selector: #selector(Target.tick))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    private func fire() {
        // Leave the link active across adjacent busy frames. Pause on the
        // first idle tick instead of toggling it twice per frame.
        guard requested else {
            link?.isPaused = true
            return
        }
        requested = false
        deliver()
    }
}

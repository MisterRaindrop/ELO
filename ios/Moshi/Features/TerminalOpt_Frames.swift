import UIKit
import MoshiCore

/// The transport cursor advances independently of vsync. Drain before changing
/// connections, accepting input, or recording a resumable grid.
struct TerminalFrameBuffer {
    static let byteLimit = 128 * 1024
    private var bytes = Data()
    var isEmpty: Bool { bytes.isEmpty }
    var count: Int { bytes.count }

    /// Consume at most one frame, leaving the rest with the producer. Never
    /// split a UTF-8 scalar. The parser retains partial control sequences.
    mutating func fill(from packet: inout Data, budget: Int = Self.byteLimit) -> Bool {
        let available = min(budget, Self.byteLimit - bytes.count)
        var end = packet.startIndex + min(available, packet.count)
        while end > packet.startIndex, end < packet.endIndex, packet[end] & 0xc0 == 0x80 { end -= 1 }
        let part = packet[..<end]
        if bytes.isEmpty { bytes = part } else { bytes.append(part) }
        packet = packet[end...]
        return bytes.count == Self.byteLimit || !packet.isEmpty
    }

    mutating func take() -> Data {
        defer { bytes = Data() }
        return bytes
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

/// Shared by every packet delivered during the same display interval. Only
/// host work is timed, excluding suspension on the parser and disk/network IO.
struct TerminalFrameBudget {
    static let timeLimit: Duration = .milliseconds(2)
    private(set) var remaining = TerminalFrameBuffer.byteLimit
    private(set) var spent: Duration = .zero
    var exhausted: Bool { remaining < 4 || spent >= Self.timeLimit }

    mutating func charge(bytes: Int, time: Duration) {
        remaining -= bytes
        spent += time
    }
}

/// One worker per terminal. The transport awaits each preparation and drain
/// before requesting the next packet, including the cursor commit on RESET.
actor TerminalOutputProcessor {
    struct Result: Sendable {
        var bytes: Data
        let modes: TerminalModeTracker
        let history: String
        let echo: TerminalEchoPredictor
    }

    func prepare(_ decoded: String, rawBytes: Data? = nil, modes: TerminalModeTracker, history: String,
                 echo: TerminalEchoPredictor, predict: Bool) -> Result {
        let text: String, bytes: Data
        if let rawBytes, let valid = String(validating: rawBytes, as: UTF8.self) {
            text = valid
            bytes = rawBytes
        } else {
            // Match polling's Unicode replacement behavior for malformed PTY
            // bytes. Only that case and text transports need a fresh encoding.
            text = rawBytes.map { String(decoding: $0, as: UTF8.self) } ?? decoded
            bytes = Data(text.utf8)
        }
        var modes = modes, history = history, echo = echo
        modes.feed(text)
        TerminalFrameBuffer.appendHistory(text, to: &history)
        echo.setAlternateScreen(modes.alternateScreen)
        if predict {
            _ = echo.observeServerOutput(text)
        } else {
            echo.observePromptWhileDisabled(text)
        }
        return Result(bytes: bytes, modes: modes, history: history, echo: echo)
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

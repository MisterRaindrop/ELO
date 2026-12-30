import ApplicationServices
import CoreGraphics
import Foundation

extension DesktopInputEvent {
    // ANSI virtual key codes, independent of the current keyboard layout.
    private static let keyCodes: [String: CGKeyCode] = [
        "return": 36, "enter": 36, "escape": 53, "esc": 53, "delete": 51, "backspace": 51,
        "forwarddelete": 117, "tab": 48, "space": 49, " ": 49,
        "up": 126, "down": 125, "left": 123, "right": 124,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
        "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
        "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4, "i": 34,
        "j": 38, "k": 40, "l": 37, "m": 46, "n": 45, "o": 31, "p": 35, "q": 12,
        "r": 15, "s": 1, "t": 17, "u": 32, "v": 9, "w": 13, "x": 7, "y": 16, "z": 6,
        "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25,
        "-": 27, "=": 24, "[": 33, "]": 30, ";": 41, "'": 39, ",": 43, ".": 47, "/": 44,
        "\\": 42, "`": 50,
    ]

    fileprivate var virtualKey: CGKeyCode? {
        if let keyCode { return CGKeyCode(exactly: keyCode) }
        return key.flatMap { Self.keyCodes[$0.lowercased()] }
    }

    fileprivate func keyFlags() throws -> CGEventFlags {
        var flags: CGEventFlags = []
        for modifier in modifiers ?? [] {
            switch modifier {
            case "cmd": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "opt": flags.insert(.maskAlternate)
            case "ctrl": flags.insert(.maskControl)
            default: throw DesktopInputError.invalid
            }
        }
        return flags
    }
}

/// Every down is registered together with a prebuilt up, under the same lock
/// used by disconnect. Cleanup never needs a cooperative AX or input queue.
final class InputPermit: @unchecked Sendable {
    enum Held: Hashable { case mouse, key(CGKeyCode) }

    private let lock = NSLock()
    private var releases = [Held: () -> Void]()
    private var generation = 0
    private var closed = false

    var current: Int? { lock.withLock { closed ? nil : generation } }

    func post(_ epoch: Int, holding: Held? = nil, release: (() -> Void)? = nil, _ action: () -> Void) throws {
        try lock.withLock {
            guard !closed, epoch == generation else { throw DesktopInputError.closed }
            if let holding, let release {
                releases[holding] = release
            }
            action()
        }
    }

    func release(_ held: Held, epoch: Int, replacing up: (() -> Void)? = nil) {
        lock.withLock {
            guard epoch == generation, let fallback = releases.removeValue(forKey: held) else { return }
            (up ?? fallback)()
        }
    }

    func releaseAll(epoch: Int) {
        lock.withLock {
            guard epoch == generation else { return }
            drain()
        }
    }

    func invalidate(permanent: Bool) {
        lock.withLock {
            generation += 1
            closed = closed || permanent
            drain()
        }
    }

    private func drain() {
        for release in releases.values { release() }
        releases.removeAll()
    }
}

final class InputInjector: InputHandling, @unchecked Sendable {
    typealias Completion = @Sendable (Result<Void, DesktopInputError>) -> Void
    typealias Delivery = @Sendable (DesktopInputEvent, TargetWindowSnapshot, InputPermit, Int) throws -> Void

    private struct Batch: Sendable {
        let events: [DesktopInputEvent]
        let epoch: Int
        let completion: Completion
    }

    private let target: TargetWindowSnapshot
    private let deliver: Delivery
    private let queue = DispatchQueue(label: "elo.window.input", qos: .userInitiated)
    private let admission = NSLock()
    private var budget = InputBudget()
    private var pending = [Batch]()
    private var draining = false
    private let permit = InputPermit()
    private var sequenceEpoch = 0 // queue only
    private var sequencer = InputSequencer() // queue only

    init(target: TargetWindowSnapshot, deliver: @escaping Delivery = QuartzInput.inject) {
        self.target = target
        self.deliver = deliver
    }

    deinit { permit.invalidate(permanent: true) }

    func handle(events: [DesktopInputEvent], target: TargetWindowSnapshot) async throws {
        guard self.target.matches(id: target.windowID, pid: target.pid, bundleID: target.bundleID)
        else { throw DesktopInputError.unavailable }
        try await withCheckedThrowingContinuation { continuation in
            submit(events) { continuation.resume(with: $0) }
        }
    }

    // Call directly on the ordered DataChannel callback, without launching
    // one unstructured Task per packet (which would reorder reliable events).
    func receive(_ packet: Data, channel label: String, completion: @escaping Completion) {
        guard packet.count <= DesktopInputEnvelope.maxBytes, let channel = InputChannel(rawValue: label),
              let batch = try? JSONDecoder().decode(DesktopInputEnvelope.self, from: packet)
        else { completion(.failure(.invalid)); return }
        submit(batch.events, channel: channel, completion: completion)
    }

    func submit(_ events: [DesktopInputEvent], channel: InputChannel? = nil, completion: @escaping Completion) {
        var cancelled = [Batch]()
        do {
            guard (1...DesktopInputEnvelope.maxEvents).contains(events.count) else { throw DesktopInputError.invalid }
            for event in events {
                try event.validate(channel: channel)
                if event.type == "key" && event.virtualKey == nil { throw DesktopInputError.invalid }
            }
            try admission.withLock {
                guard let epoch = permit.current else { throw DesktopInputError.closed }
                guard budget.admit(events.count) else {
                    // A rejected release cannot leave a drag stuck.
                    if events.contains(where: { $0.type == "end" || $0.type == "cancel" }) {
                        cancelled = disconnectLocked(permanent: false)
                    }
                    throw DesktopInputError.busy
                }
                pending.append(Batch(events: events, epoch: epoch, completion: completion))
                if !draining {
                    draining = true
                    queue.async { self.drain() }
                }
            }
        } catch {
            cancelled.forEach { $0.completion(.failure(.closed)) }
            completion(.failure(error as? DesktopInputError ?? .invalid))
        }
    }

    private func takeNext() -> Batch? {
        admission.withLock {
            guard !pending.isEmpty else { draining = false; return nil }
            return pending.removeFirst()
        }
    }

    private func drain() {
        while let batch = takeNext() {
            if sequenceEpoch != batch.epoch {
                sequencer.resetGesture()
                sequenceEpoch = batch.epoch
            }
            let result: Result<Void, DesktopInputError>
            do {
                for event in batch.events {
                    guard permit.current == batch.epoch else { throw DesktopInputError.closed }
                    for action in sequencer.route(event) where action.button != "home" {
                        try deliver(action, target, permit, batch.epoch)
                    }
                }
                result = .success(())
            } catch {
                permit.releaseAll(epoch: batch.epoch)
                sequencer.resetGesture()
                result = .failure(error as? DesktopInputError ?? .unavailable)
            }
            admission.withLock { budget.complete(batch.events.count) }
            batch.completion(result)
        }
    }

    // Invalidate the in-flight batch and clear all queued payloads synchronously.
    // A transport handoff retains sequence and opId history, never a held key.
    func disconnect() { invalidate(permanent: false) }
    func revoke() { invalidate(permanent: true) }

    private func invalidate(permanent: Bool) {
        let cancelled = admission.withLock { disconnectLocked(permanent: permanent) }
        cancelled.forEach { $0.completion(.failure(.closed)) }
    }

    private func disconnectLocked(permanent: Bool) -> [Batch] {
        permit.invalidate(permanent: permanent)
        let cancelled = pending
        pending.removeAll()
        for batch in cancelled { budget.complete(batch.events.count) }
        return cancelled
    }
}

private struct QuartzInput {
    let target: TargetWindowSnapshot
    let permit: InputPermit
    let epoch: Int
    let source: CGEventSource

    static func inject(_ event: DesktopInputEvent, target: TargetWindowSnapshot,
                       permit: InputPermit, epoch: Int) throws {
        guard permit.current == epoch else { throw DesktopInputError.closed }
        guard let source = CGEventSource(stateID: .hidSystemState) else { throw DesktopInputError.unavailable }
        let device = QuartzInput(target: target, permit: permit, epoch: epoch, source: source)
        switch event.type {
        case "text":
            if let text = event.text { try device.typeText(text, event: event) }
        case "key":
            if let code = event.virtualKey { try device.press(code, flags: event.keyFlags(), event: event) }
        default:
            try device.pointer(event)
        }
    }

    private func pointer(_ event: DesktopInputEvent) throws {
        if ["begin", "tap", "doubleTap", "rightClick"].contains(event.type) {
            permit.release(.mouse, epoch: epoch)
        }
        if event.type == "cancel" {
            _ = try WindowFocus.check(target, event: event)
            permit.release(.mouse, epoch: epoch)
            return
        }
        for count in 1...(event.type == "doubleTap" ? 2 : 1) {
            if count == 2 { Thread.sleep(forTimeInterval: 0.020) }
            guard let location = try WindowFocus.check(target, event: event) else { throw DesktopInputError.unavailable }
            let right = event.type == "rightClick"
            func mouse(_ type: CGEventType) throws -> CGEvent {
                guard let click = CGEvent(mouseEventSource: source, mouseType: type,
                                          mouseCursorPosition: location, mouseButton: right ? .right : .left)
                else { throw DesktopInputError.unavailable }
                click.setIntegerValueField(.mouseEventClickState, value: Int64(count))
                return click
            }
            // PID targeting also contains a foreground switch between the live
            // check and Quartz delivery. Never raise or activate a window.
            let pid = target.pid
            switch event.type {
            case "tap", "doubleTap", "rightClick", "begin", "move":
                let type: CGEventType = event.type == "move" ? .leftMouseDragged :
                    (right ? .rightMouseDown : .leftMouseDown)
                let down = try mouse(type)
                let up = try mouse(right ? .rightMouseUp : .leftMouseUp)
                try permit.post(epoch, holding: .mouse, release: { up.postToPid(pid) }) { down.postToPid(pid) }
                if event.type != "begin" && event.type != "move" {
                    Thread.sleep(forTimeInterval: 0.008)
                    permit.release(.mouse, epoch: epoch)
                }
            case "end":
                let up = try mouse(.leftMouseUp)
                permit.release(.mouse, epoch: epoch) { up.postToPid(pid) }
            case "hover":
                let move = try mouse(.mouseMoved)
                try permit.post(epoch) { move.postToPid(pid) }
            case "scroll":
                func pixels(_ delta: Double) -> Int32 {
                    guard delta != 0 else { return 0 }
                    let magnitude = Int32(max(1, abs(delta).rounded()))
                    return delta < 0 ? -magnitude : magnitude
                }
                guard let dx = event.dx, let dy = event.dy,
                      let wheel = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                          wheel1: pixels(dy), wheel2: pixels(dx), wheel3: 0)
                else { throw DesktopInputError.unavailable }
                wheel.location = location
                try permit.post(epoch) { wheel.postToPid(pid) }
            default: throw DesktopInputError.invalid
            }
        }
    }

    private func typeText(_ text: String, event: DesktopInputEvent) throws {
        let units = Array(text.utf16)
        var start = 0
        while start < units.count {
            var end = min(start + 16, units.count)
            if (0xD800...0xDBFF).contains(units[end - 1]) { end -= 1 }
            try press(0, flags: [], event: event, unicode: units[start..<end])
            start = end
        }
    }

    private func press(_ code: CGKeyCode, flags: CGEventFlags, event: DesktopInputEvent,
                       unicode: ArraySlice<UInt16>? = nil) throws {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
        else { throw DesktopInputError.unavailable }
        for key in [down, up] {
            key.flags = flags
            unicode?.withUnsafeBufferPointer {
                key.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress!)
            }
        }
        _ = try WindowFocus.check(target, event: event)
        let pid = target.pid
        try permit.post(epoch, holding: .key(code), release: { up.postToPid(pid) }) { down.postToPid(pid) }
        permit.release(.key(code), epoch: epoch)
    }
}

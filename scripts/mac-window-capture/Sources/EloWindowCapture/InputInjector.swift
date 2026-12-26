import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

enum DesktopInputError: LocalizedError {
    case accessibilityRequired
    case invalid(String)
    case unavailable(String)

    var errorDescription: String? {
        switch self {
        case .accessibilityRequired:
            return "Grant ELO Accessibility permission in macOS System Settings → Privacy & Security → Accessibility to control this window."
        case .invalid(let message), .unavailable(let message):
            return message
        }
    }
}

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
            switch modifier.lowercased() {
            case "cmd", "command", "meta": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "opt", "option", "alt": flags.insert(.maskAlternate)
            case "ctrl", "control": flags.insert(.maskControl)
            default: throw DesktopInputError.invalid("Unknown key modifier.")
            }
        }
        return flags
    }

    func validate() throws {
        if button == "home" { return }
        guard button == nil else { throw DesktopInputError.invalid("Unknown desktop button.") }
        switch type {
        case "tap", "doubleTap", "rightClick", "begin", "move", "end", "hover":
            guard let x, let y, x.isFinite, y.isFinite else {
                throw DesktopInputError.invalid("Pointer input requires x and y.")
            }
        case "scroll":
            guard dx != nil || dy != nil, (dx ?? 0).isFinite, (dy ?? 0).isFinite,
                  (x == nil && y == nil) || (x?.isFinite == true && y?.isFinite == true) else {
                throw DesktopInputError.invalid("Scroll requires a delta and an optional x, y pair.")
            }
        case "text":
            guard let text, !text.isEmpty else { throw DesktopInputError.invalid("Missing input text.") }
        case "key":
            guard virtualKey != nil else { throw DesktopInputError.invalid("Invalid key or keyCode.") }
            _ = try keyFlags()
        default:
            throw DesktopInputError.invalid("Unknown desktop input event.")
        }
    }
}

public final class InputInjector: InputHandling, @unchecked Sendable {
    // Keep the entire batch, including click delays and drag state, on one queue.
    private let queue = DispatchQueue(label: "elo.window.input", qos: .userInitiated)
    private var dragPoint: CGPoint?

    public init() {}

    public func handle(events: [DesktopInputEvent], target: TargetWindowSnapshot) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            queue.async {
                continuation.resume(with: Result { try self.inject(events, target: target) })
            }
        }
    }

    private func inject(_ events: [DesktopInputEvent], target: TargetWindowSnapshot) throws {
        let actions = events.filter { $0.button != "home" }
        guard !actions.isEmpty else { return }
        // Reject a malformed batch before posting even the first mouse down.
        try actions.forEach { try $0.validate() }
        guard AXIsProcessTrusted() else { throw DesktopInputError.accessibilityRequired }
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw DesktopInputError.unavailable("Cannot create a Quartz event source.")
        }
        for event in actions {
            let bounds = try liveBounds(target)
            switch event.type {
            case "tap", "doubleTap", "rightClick", "begin", "text", "key":
                try focusIfNeeded(target, bounds: bounds)
            default: break
            }
            switch event.type {
            case "text":
                if let text = event.text { try typeText(text, source: source) }
            case "key":
                if let code = event.virtualKey {
                    try press(code, flags: event.keyFlags(), source: source)
                }
            case "scroll":
                try scroll(event, bounds: bounds, source: source)
            default:
                guard let x = event.x, let y = event.y else { continue }
                try pointer(event, at: point(x: x, y: y, bounds: bounds), source: source)
            }
        }
    }

    private func liveBounds(_ target: TargetWindowSnapshot) throws -> CGRect {
        guard let windows = CGWindowListCopyWindowInfo([.optionIncludingWindow], target.windowID) as? [[String: Any]],
              let info = windows.first else { return target.bounds }
        if let pid = info[kCGWindowOwnerPID as String] as? Int32, pid != target.pid {
            throw DesktopInputError.unavailable("The selected window has changed owner.")
        }
        guard let value = info[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: value as CFDictionary), !bounds.isEmpty
        else { return target.bounds }
        return bounds
    }

    private func point(x: Double, y: Double, bounds: CGRect) -> CGPoint {
        // Window bounds and CGEvent both use the global Quartz top-left origin.
        CGPoint(x: bounds.origin.x + min(1, max(0, x)) * bounds.width,
                y: bounds.origin.y + min(1, max(0, y)) * bounds.height)
    }

    private func focusIfNeeded(_ target: TargetWindowSnapshot, bounds: CGRect) throws {
        let activating = try DispatchQueue.main.sync {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier != target.pid else { return false }
            guard let application = NSRunningApplication(processIdentifier: target.pid) else {
                throw DesktopInputError.unavailable("Cannot activate the selected application.")
            }
            application.activate(options: [])
            return true
        }
        guard activating else { return }
        raiseWindow(target, bounds: bounds)
        Thread.sleep(forTimeInterval: 0.025)
        guard DispatchQueue.main.sync(execute: {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid
        }) else { throw DesktopInputError.unavailable("The selected application did not receive focus.") }
    }

    private func raiseWindow(_ target: TargetWindowSnapshot, bounds: CGRect) {
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else { return }

        // Public AX window attributes expose position and size in Quartz points.
        // Use the title to disambiguate stacked windows with identical bounds.
        var matches = [AXUIElement]()
        for window in windows {
            var origin = CGPoint.zero
            var size = CGSize.zero
            guard let position = axValue(window, kAXPositionAttribute),
                  let dimensions = axValue(window, kAXSizeAttribute),
                  AXValueGetValue(position, .cgPoint, &origin), AXValueGetValue(dimensions, .cgSize, &size),
                  abs(origin.x - bounds.minX) <= 2, abs(origin.y - bounds.minY) <= 2,
                  abs(size.width - bounds.width) <= 2, abs(size.height - bounds.height) <= 2 else { continue }
            matches.append(window)
        }
        let axWindow = matches.count == 1 ? matches.first : matches.first { window in
            var title: CFTypeRef?
            return !target.windowTitle.isEmpty &&
                AXUIElementCopyAttributeValue(window, kAXTitleAttribute as CFString, &title) == .success &&
                title as? String == target.windowTitle
        }
        if let axWindow { AXUIElementPerformAction(axWindow, kAXRaiseAction as CFString) }
    }

    private func axValue(_ window: AXUIElement, _ attribute: String) -> AXValue? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window, attribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        return (value as! AXValue)
    }

    private func pointer(_ event: DesktopInputEvent, at location: CGPoint, source: CGEventSource) throws {
        func mouse(_ type: CGEventType, _ button: CGMouseButton = .left, clicks: Int64 = 1) throws -> CGEvent {
            guard let event = CGEvent(mouseEventSource: source, mouseType: type,
                                      mouseCursorPosition: location, mouseButton: button) else {
                throw DesktopInputError.unavailable("Cannot create a mouse event.")
            }
            event.setIntegerValueField(.mouseEventClickState, value: clicks)
            return event
        }
        // Finish an interrupted gesture before a new click or drag begins.
        if dragPoint != nil, ["begin", "tap", "doubleTap", "rightClick"].contains(event.type ?? "") {
            releaseDrag(source: source)
        }
        switch event.type {
        case "tap", "doubleTap", "rightClick":
            try mouse(.mouseMoved).post(tap: .cghidEventTap)
            let right = event.type == "rightClick"
            let button: CGMouseButton = right ? .right : .left
            for count in 1...(event.type == "doubleTap" ? 2 : 1) {
                if count == 2 { Thread.sleep(forTimeInterval: 0.030) }
                let down = try mouse(right ? .rightMouseDown : .leftMouseDown, button, clicks: Int64(count))
                let up = try mouse(right ? .rightMouseUp : .leftMouseUp, button, clicks: Int64(count))
                down.post(tap: .cghidEventTap)
                Thread.sleep(forTimeInterval: 0.025)
                up.post(tap: .cghidEventTap)
            }
        case "begin":
            try mouse(.leftMouseDown).post(tap: .cghidEventTap)
            dragPoint = location
        case "move" where dragPoint != nil:
            try mouse(.leftMouseDragged).post(tap: .cghidEventTap)
            dragPoint = location
        case "move", "hover":
            try mouse(.mouseMoved).post(tap: .cghidEventTap)
        case "end" where dragPoint != nil:
            try mouse(.leftMouseUp).post(tap: .cghidEventTap)
            dragPoint = nil
        default: break
        }
    }

    private func scroll(_ event: DesktopInputEvent, bounds: CGRect, source: CGEventSource) throws {
        // Keep the bridge's pixel units and 4000-pixel limit on each axis.
        func pixels(_ delta: Double?) -> Int32 {
            guard let delta, delta != 0 else { return 0 }
            let magnitude = Int32(min(4000, max(1, abs(delta).rounded())))
            return delta < 0 ? -magnitude : magnitude
        }
        guard let wheel = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                  wheel1: pixels(event.dy), wheel2: pixels(event.dx), wheel3: 0) else {
            throw DesktopInputError.unavailable("Cannot create a scroll event.")
        }
        if let x = event.x, let y = event.y {
            let location = point(x: x, y: y, bounds: bounds)
            try pointer(DesktopInputEvent(type: "hover"), at: location, source: source)
            wheel.location = location
        }
        wheel.post(tap: .cghidEventTap)
    }

    private func typeText(_ text: String, source: CGEventSource) throws {
        let units = Array(text.utf16)
        var start = 0
        while start < units.count {
            var end = min(start + 16, units.count)
            // A surrogate pair must travel on the same keystroke.
            if (0xD800...0xDBFF).contains(units[end - 1]) { end -= 1 }
            try press(0, flags: [], source: source, unicode: units[start..<end])
            start = end
        }
    }

    private func press(_ code: CGKeyCode, flags: CGEventFlags, source: CGEventSource,
                       unicode: ArraySlice<UInt16>? = nil) throws {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else {
            throw DesktopInputError.unavailable("Cannot create a keyboard event.")
        }
        for event in [down, up] {
            event.flags = flags
            unicode?.withUnsafeBufferPointer {
                event.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress!)
            }
            event.post(tap: .cghidEventTap)
        }
    }

    private func releaseDrag(source: CGEventSource?) {
        if let dragPoint {
            CGEvent(mouseEventSource: source, mouseType: .leftMouseUp,
                    mouseCursorPosition: dragPoint, mouseButton: .left)?.post(tap: .cghidEventTap)
            self.dragPoint = nil
        }
    }

    deinit {
        if dragPoint != nil { releaseDrag(source: CGEventSource(stateID: .hidSystemState)) }
    }
}

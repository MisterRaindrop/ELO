import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

enum WindowFocus {
    // Quartz lists windows front to back. An overlay from the same process
    // (e.g. a sheet or a popup) is just as unsafe as a different application.
    static func visibleBounds(of target: TargetWindowSnapshot, focused: CGRect,
                              records: [[String: Any]]) -> CGRect? {
        var found = false
        for info in records {
            guard let id = info[kCGWindowNumber as String] as? UInt32,
                  let pid = info[kCGWindowOwnerPID as String] as? Int32,
                  let rect = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: rect), !bounds.isInfinite,
                  let alpha = info[kCGWindowAlpha as String] as? Double, alpha.isFinite
            else { return nil }
            if id == target.windowID {
                guard !found, pid == target.pid, info[kCGWindowLayer as String] as? Int == 0,
                      info[kCGWindowIsOnscreen as String] as? Bool == true,
                      alpha > 0, bounds == focused, !bounds.isEmpty else { return nil }
                found = true
            } else if !found && alpha > 0 && !bounds.intersection(focused).isEmpty {
                return nil
            } else if pid == target.pid && bounds == focused {
                // Public AX exposes geometry, not a reliable window number.
                // Do not guess between stacked windows with identical frames.
                return nil
            }
        }
        return found ? focused : nil
    }

    static func point(x: Double, y: Double, bounds: CGRect) -> CGPoint {
        // Quartz excludes the bottom/right edge of the rectangle.
        CGPoint(x: bounds.minX + min(x * bounds.width, max(0, bounds.width - 1)),
                y: bounds.minY + min(y * bounds.height, max(0, bounds.height - 1)))
    }

    static func check(_ target: TargetWindowSnapshot, event: DesktopInputEvent) throws -> CGPoint? {
        guard AXIsProcessTrusted() else { throw DesktopInputError.accessibilityRequired }
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 0.12)
        guard let window = element(app, kAXFocusedWindowAttribute), let frame = geometry(window),
              !frame.isEmpty, !frame.isInfinite else { throw DesktopInputError.unavailable }
        var point: CGPoint?
        if let x = event.x, let y = event.y {
            let location = Self.point(x: x, y: y, bounds: frame)
            var count: UInt32 = 0
            var display = CGDirectDisplayID()
            var hit: AXUIElement?
            let system = AXUIElementCreateSystemWide()
            AXUIElementSetMessagingTimeout(system, 0.12)
            guard CGGetDisplaysWithPoint(location, 1, &display, &count) == .success, count == 1,
                  AXUIElementCopyElementAtPosition(system, Float(location.x), Float(location.y), &hit) == .success,
                  let hit, CFEqual(hit, window) || element(hit, kAXWindowAttribute).map({ CFEqual($0, window) }) == true
            else { throw DesktopInputError.unavailable }
            point = location
        }
        // Re-read live identity and z-order after the potentially slow AX calls.
        guard let stillFocused = element(app, kAXFocusedWindowAttribute), CFEqual(stillFocused, window),
              let front = NSWorkspace.shared.frontmostApplication, let bundle = front.bundleIdentifier,
              target.matches(id: target.windowID, pid: front.processIdentifier, bundleID: bundle),
              let records = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]],
              visibleBounds(of: target, focused: frame, records: records) != nil
        else { throw DesktopInputError.unavailable }
        return point
    }

    private static func element(_ object: AXUIElement, _ name: String) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(object, name as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return (value as! AXUIElement)
    }

    private static func geometry(_ window: AXUIElement) -> CGRect? {
        AXUIElementSetMessagingTimeout(window, 0.12)
        func read(_ key: String) -> AXValue? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(window, key as CFString, &value) == .success,
                  let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
            return (value as! AXValue)
        }
        var origin = CGPoint.zero
        var size = CGSize.zero
        guard let position = read(kAXPositionAttribute), let dimensions = read(kAXSizeAttribute),
              AXValueGetValue(position, .cgPoint, &origin), AXValueGetValue(dimensions, .cgSize, &size)
        else { return nil }
        return CGRect(origin: origin, size: size)
    }
}

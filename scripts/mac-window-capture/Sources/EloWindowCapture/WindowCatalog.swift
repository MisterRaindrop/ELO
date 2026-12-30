import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation
import ScreenCaptureKit

public enum WindowCatalog {
    public static func permissions() -> PermissionStatus {
        PermissionStatus(
            screenRecording: CGPreflightScreenCaptureAccess(),
            accessibility: AXIsProcessTrusted()
        )
    }

    public static func listWindows() async -> WindowListOutput {
        let status = permissions()
        let windows = await eligibleWindows(screenRecording: status.screenRecording)
        let activePID = await MainActor.run { NSWorkspace.shared.frontmostApplication?.processIdentifier }

        // Probe each owner once, including owners with no debugging port.
        var ports = [Int32: Int]()
        for pid in Set(windows.map(\.pid)) {
            ports[pid] = discoverCDPPort(forPID: pid)
        }
        let entries = windows.map { window in
            window.snapshot(cdpPort: ports[window.pid]).windowEntry(onScreen: window.onScreen)
        }.sorted { lhs, rhs in
            if lhs.onScreen != rhs.onScreen { return lhs.onScreen }
            if (lhs.pid == activePID) != (rhs.pid == activePID) { return lhs.pid == activePID }
            let appOrder = lhs.appName.localizedStandardCompare(rhs.appName)
            if appOrder != .orderedSame { return appOrder == .orderedAscending }
            return lhs.windowTitle.localizedStandardCompare(rhs.windowTitle) == .orderedAscending
        }
        return WindowListOutput(permissions: status, windows: entries)
    }

    public static func findWindow(windowID: UInt32) async -> TargetWindowSnapshot? {
        guard let window = lookup(windowID) else { return nil }
        return window.snapshot(cdpPort: discoverCDPPort(forPID: window.pid))
    }

    private static func lookup(_ id: CGWindowID) -> Window? {
        guard id != kCGNullWindowID,
              let window = quartzWindows(.optionIncludingWindow, id).first,
              window.id == id, window.pid > 0, !window.bundleID.isEmpty,
              window.layer == 0, !excludedBundles.contains(window.bundleID),
              !window.bounds.isEmpty, !window.bounds.isInfinite else { return nil }
        return window
    }

    static func refresh(_ target: TargetWindowSnapshot) -> TargetWindowSnapshot? {
        guard let window = lookup(target.windowID),
              target.matches(id: window.id, pid: window.pid, bundleID: window.bundleID) else { return nil }
        return window.snapshot(cdpPort: target.cdpPort)
    }

    private static let excludedBundles: Set<String> = [
        "com.apple.WindowManager", "com.apple.controlcenter", "com.apple.notificationcenterui",
        "com.apple.dock", "com.apple.Spotlight", "com.apple.loginwindow", "com.apple.SystemUIServer"
    ]

    private struct Window {
        let id: UInt32
        let pid: Int32
        let appName: String
        let title: String
        let bundleID: String
        let bounds: CGRect
        let layer: Int
        let onScreen: Bool

        func snapshot(cdpPort: Int?) -> TargetWindowSnapshot {
            TargetWindowSnapshot(
                windowID: id, pid: pid, appName: appName, windowTitle: title,
                bundleID: bundleID, bounds: bounds, cdpPort: cdpPort
            )
        }
    }

    private static func eligibleWindows(screenRecording: Bool) async -> [Window] {
        func filtered(_ windows: [Window]) -> [Window] {
            var seen = Set<UInt32>()
            return windows.filter { window in
                window.layer == 0 && window.bounds.width >= 120 && window.bounds.height >= 80
                    && window.pid > 0 && !window.bundleID.isEmpty && window.pid != getpid()
                    && !window.appName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && !excludedBundles.contains(window.bundleID) && seen.insert(window.id).inserted
            }
        }

        if screenRecording,
           let content = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false) {
            let windows = filtered(content.windows.compactMap { window in
                guard let owner = window.owningApplication else { return nil }
                return Window(
                    id: window.windowID, pid: owner.processID, appName: owner.applicationName,
                    title: window.title ?? "", bundleID: owner.bundleIdentifier, bounds: window.frame,
                    layer: window.windowLayer, onScreen: window.isOnScreen
                )
            })
            if !windows.isEmpty { return windows }
        }
        // Quartz can still supply owner and geometry when macOS redacts window titles.
        return filtered(quartzWindows([.optionAll, .excludeDesktopElements], kCGNullWindowID))
    }

    private static func quartzWindows(_ options: CGWindowListOption, _ id: UInt32) -> [Window] {
        guard let records = CGWindowListCopyWindowInfo(options, id) as? [[String: Any]] else { return [] }
        return records.compactMap { info in
            guard let windowID = info[kCGWindowNumber as String] as? UInt32,
                  let pid = info[kCGWindowOwnerPID as String] as? Int32,
                  let layer = info[kCGWindowLayer as String] as? Int,
                  let rect = info[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: rect as CFDictionary)
            else { return nil }
            let app = NSRunningApplication(processIdentifier: pid)
            return Window(
                id: windowID, pid: pid,
                appName: app?.localizedName ?? info[kCGWindowOwnerName as String] as? String ?? "",
                title: info[kCGWindowName as String] as? String ?? "",
                bundleID: app?.bundleIdentifier ?? "", bounds: bounds, layer: layer,
                onScreen: info[kCGWindowIsOnscreen as String] as? Bool ?? false
            )
        }
    }

    private static let argumentBufferSize: Int = {
        var mib: [Int32] = [CTL_KERN, KERN_ARGMAX]
        var limit: Int32 = 0
        var size = MemoryLayout.size(ofValue: limit)
        guard sysctl(&mib, 2, &limit, &size, nil, 0) == 0 else { return 0 }
        return Int(limit)
    }()

    public static func discoverCDPPort(forPID pid: Int32) -> Int? {
        guard pid > 0, argumentBufferSize > 0 else { return nil }
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        var size = argumentBufferSize
        var bytes = [UInt8](repeating: 0, count: size)
        guard sysctl(&mib, 3, &bytes, &size, nil, 0) == 0,
              size > MemoryLayout<CInt>.size, size <= bytes.count else { return nil }

        // KERN_PROCARGS2 contains argc, executable path, NUL padding, argv, then the environment.
        let argc = bytes.withUnsafeBytes { $0.loadUnaligned(as: CInt.self) }
        let strings = bytes[MemoryLayout<CInt>.size..<size]
        guard argc > 0, let pathEnd = strings.firstIndex(of: 0) else { return nil }
        var argv = strings[pathEnd...].drop(while: { $0 == 0 })
        let flag = "--remote-debugging-port=".utf8
        for _ in 0..<argc {
            guard let end = argv.firstIndex(of: 0) else { return nil }
            let argument = argv[..<end]
            argv = argv[(end + 1)...]
            guard argument.starts(with: flag) else { continue }
            let digits = argument.dropFirst(flag.count)
            if digits.allSatisfy({ (48...57).contains($0) }),
               let port = Int(String(decoding: digits, as: UTF8.self)), (1024...65535).contains(port) {
                return port
            }
        }
        return nil
    }
}

extension TargetWindowSnapshot {
    func matches(id: CGWindowID, pid: pid_t, bundleID: String) -> Bool {
        windowID != kCGNullWindowID && windowID == id && pid > 0 && self.pid == pid
            && !bundleID.isEmpty && self.bundleID == bundleID
    }

    func windowEntry(onScreen: Bool) -> WindowEntry {
        WindowEntry(
            windowID: windowID, pid: pid, appName: appName, windowTitle: windowTitle, bundleID: bundleID,
            width: Int(bounds.width.rounded()), height: Int(bounds.height.rounded()),
            onScreen: onScreen, cdpPort: cdpPort
        )
    }
}

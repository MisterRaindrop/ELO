import CoreGraphics
import Foundation

// MARK: - Window Catalog & Permissions

public struct PermissionStatus: Codable, Sendable, Equatable {
    public let screenRecording: Bool
    public let accessibility: Bool

    public init(screenRecording: Bool, accessibility: Bool) {
        self.screenRecording = screenRecording
        self.accessibility = accessibility
    }
}

public struct WindowEntry: Codable, Sendable, Equatable {
    public let id: String          // "win:<cgWindowID>"
    public let kind: String        // "macos"
    public let platform: String    // "macos"
    public let windowID: UInt32
    public let pid: Int32
    public let appName: String
    public let windowTitle: String
    public let name: String        // "<appName> — <windowTitle>" or "<appName>"
    public let bundleID: String
    public let width: Int
    public let height: Int
    public let onScreen: Bool
    public let supportsCDP: Bool
    public let cdpPort: Int?

    public init(
        windowID: UInt32,
        pid: Int32,
        appName: String,
        windowTitle: String,
        bundleID: String,
        width: Int,
        height: Int,
        onScreen: Bool,
        cdpPort: Int? = nil
    ) {
        self.id = "win:\(windowID)"
        self.kind = "macos"
        self.platform = "macos"
        self.windowID = windowID
        self.pid = pid
        self.appName = appName
        self.windowTitle = windowTitle
        let cleanTitle = windowTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanTitle.isEmpty || cleanTitle == appName {
            self.name = appName
        } else {
            self.name = "\(appName) — \(cleanTitle)"
        }
        self.bundleID = bundleID
        self.width = width
        self.height = height
        self.onScreen = onScreen
        self.cdpPort = cdpPort
        self.supportsCDP = cdpPort != nil
    }
}

public struct WindowListOutput: Codable, Sendable {
    public let permissions: PermissionStatus
    public let windows: [WindowEntry]

    public init(permissions: PermissionStatus, windows: [WindowEntry]) {
        self.permissions = permissions
        self.windows = windows
    }
}

public struct StreamReadyAnnouncement: Codable, Sendable {
    public let port: Int
    public let path: String
    public let kind: String
    public let windowID: UInt32
    public let bundleID: String
    public let appName: String
    public let windowTitle: String
    public let width: Int
    public let height: Int
    public let supportsCDP: Bool

    public init(
        port: Int,
        token: String,
        target: WindowEntry
    ) {
        self.port = port
        self.path = "/?token=\(token)"
        self.kind = "macos"
        self.windowID = target.windowID
        self.bundleID = target.bundleID
        self.appName = target.appName
        self.windowTitle = target.windowTitle
        self.width = target.width
        self.height = target.height
        self.supportsCDP = target.supportsCDP
    }
}

// MARK: - Capture Profile & Live Window State

public enum CaptureProfile: String, Sendable {
    case `default`
    case relay

    public var maxDimension: Int {
        switch self {
        case .default: return 1440
        case .relay: return 1080
        }
    }

    public var targetFPS: Int {
        switch self {
        case .default: return 30
        case .relay: return 20
        }
    }

    public var bitrate: Int {
        switch self {
        case .default: return 2_400_000
        case .relay: return 950_000
        }
    }

    public var jpegQuality: Double {
        switch self {
        case .default: return 0.60
        case .relay: return 0.45
        }
    }
}

public struct TargetWindowSnapshot: Sendable, Equatable {
    public let windowID: UInt32
    public let pid: Int32
    public let appName: String
    public let windowTitle: String
    public let bundleID: String
    public let bounds: CGRect       // Quartz top-left global screen coordinates (points)
    public let cdpPort: Int?

    public init(
        windowID: UInt32,
        pid: Int32,
        appName: String,
        windowTitle: String,
        bundleID: String,
        bounds: CGRect,
        cdpPort: Int?
    ) {
        self.windowID = windowID
        self.pid = pid
        self.appName = appName
        self.windowTitle = windowTitle
        self.bundleID = bundleID
        self.bounds = bounds
        self.cdpPort = cdpPort
    }
}

// MARK: - 16-Byte AVCC Framed Record (100% compatible with ELO AVCCRecordParser & AvccFrameDropper)

public enum AVCCFrameFlags {
    public static let description: UInt32 = 1 << 0
    public static let keyframe: UInt32 = 1 << 1
}

public enum AVCCWireFraming {
    public static func encode(payload: Data, width: Int, height: Int, flags: UInt32) -> Data {
        var header = Data(capacity: 16 + payload.count)
        var lenBE = UInt32(payload.count).bigEndian
        var flagsBE = flags.bigEndian
        var widthBE = UInt32(max(0, width)).bigEndian
        var heightBE = UInt32(max(0, height)).bigEndian
        withUnsafeBytes(of: &lenBE) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: &flagsBE) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: &widthBE) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: &heightBE) { header.append(contentsOf: $0) }
        header.append(payload)
        return header
    }
}

// MARK: - Input Events

public struct DesktopInputEvent: Codable, Sendable {
    public let type: String?       // tap, doubleTap, rightClick, begin, move, end, hover, scroll, text, key
    public let button: String?     // "home" (ignored gracefully on macOS)
    public let x: Double?
    public let y: Double?
    public let dx: Double?
    public let dy: Double?
    public let text: String?
    public let key: String?
    public let keyCode: Int?
    public let modifiers: [String]?

    public init(
        type: String? = nil,
        button: String? = nil,
        x: Double? = nil,
        y: Double? = nil,
        dx: Double? = nil,
        dy: Double? = nil,
        text: String? = nil,
        key: String? = nil,
        keyCode: Int? = nil,
        modifiers: [String]? = nil
    ) {
        self.type = type
        self.button = button
        self.x = x
        self.y = y
        self.dx = dx
        self.dy = dy
        self.text = text
        self.key = key
        self.keyCode = keyCode
        self.modifiers = modifiers
    }
}

public struct DesktopInputEnvelope: Codable, Sendable {
    public let events: [DesktopInputEvent]?
    public let type: String?
    public let button: String?
    public let x: Double?
    public let y: Double?
    public let dx: Double?
    public let dy: Double?
    public let text: String?
    public let key: String?
    public let keyCode: Int?
    public let modifiers: [String]?

    public func resolvedEvents() -> [DesktopInputEvent] {
        if let events, !events.isEmpty { return events }
        return [DesktopInputEvent(
            type: type,
            button: button,
            x: x,
            y: y,
            dx: dx,
            dy: dy,
            text: text,
            key: key,
            keyCode: keyCode,
            modifiers: modifiers
        )]
    }
}

// MARK: - UI Element Inspection (AXUIElement + Optional CDP DOM/CSS)

public struct NormalizedRect: Codable, Sendable, Equatable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

public struct AXElementSummary: Codable, Sendable, Equatable {
    public let role: String?
    public let subrole: String?
    public let title: String?
    public let description: String?
    public let identifier: String?
    public let value: String?
    public let frame: NormalizedRect?
    public let pixelFrame: NormalizedRect?
    public let path: [String]

    public init(
        role: String?,
        subrole: String?,
        title: String?,
        description: String?,
        identifier: String?,
        value: String?,
        frame: NormalizedRect?,
        pixelFrame: NormalizedRect?,
        path: [String]
    ) {
        self.role = role
        self.subrole = subrole
        self.title = title
        self.description = description
        self.identifier = identifier
        self.value = value
        self.frame = frame
        self.pixelFrame = pixelFrame
        self.path = path
    }
}

public struct CDPElementSummary: Codable, Sendable, Equatable {
    public let tagName: String
    public let id: String?
    public let className: String?
    public let selector: String
    public let text: String?
    public let rect: NormalizedRect?
    public let styles: [String: String]

    public init(
        tagName: String,
        id: String?,
        className: String?,
        selector: String,
        text: String?,
        rect: NormalizedRect?,
        styles: [String: String]
    ) {
        self.tagName = tagName
        self.id = id
        self.className = className
        self.selector = selector
        self.text = text
        self.rect = rect
        self.styles = styles
    }
}

public struct InspectionResult: Codable, Sendable, Equatable {
    public let kind: String
    public let appName: String
    public let bundleID: String
    public let windowTitle: String
    public let windowWidth: Int
    public let windowHeight: Int
    public let x: Double
    public let y: Double
    public let ax: AXElementSummary?
    public let cdp: CDPElementSummary?
    public let warning: String?

    public init(
        appName: String,
        bundleID: String,
        windowTitle: String,
        windowWidth: Int,
        windowHeight: Int,
        x: Double,
        y: Double,
        ax: AXElementSummary?,
        cdp: CDPElementSummary?,
        warning: String? = nil
    ) {
        self.kind = "macos"
        self.appName = appName
        self.bundleID = bundleID
        self.windowTitle = windowTitle
        self.windowWidth = windowWidth
        self.windowHeight = windowHeight
        self.x = x
        self.y = y
        self.ax = ax
        self.cdp = cdp
        self.warning = warning
    }
}

// MARK: - Shared Engine Protocols (Clean Decoupling Between Parallel Workers)

public protocol CaptureStreamSink: AnyObject, Sendable {
    var hasMJPEGClients: Bool { get }
    func didReceiveAVCCRecord(_ record: Data, isDescription: Bool, isKeyframe: Bool)
    func didReceiveJPEGFrame(_ jpeg: Data)
}

public extension CaptureStreamSink {
    var hasMJPEGClients: Bool { true }
}

public protocol CaptureTargetProvider: AnyObject, Sendable {
    func currentTarget() -> TargetWindowSnapshot?
    func requestImmediateKeyframe()
}

public extension CaptureTargetProvider {
    func requestImmediateKeyframe() {}
}

public protocol InputHandling: AnyObject, Sendable {
    func handle(events: [DesktopInputEvent], target: TargetWindowSnapshot) async throws
}

public protocol ElementInspecting: AnyObject, Sendable {
    func inspect(normalizedX: Double, normalizedY: Double, target: TargetWindowSnapshot) async -> InspectionResult
}

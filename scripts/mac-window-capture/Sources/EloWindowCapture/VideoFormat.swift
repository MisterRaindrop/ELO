import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import VideoToolbox

enum H264Level: String, Sendable {
    case auto
    case level51 = "5.1"
    case level52 = "5.2"

    var property: CFString {
        switch self {
        case .auto: return kVTProfileLevel_H264_Baseline_AutoLevel
        case .level51: return kVTProfileLevel_H264_High_5_1
        case .level52: return kVTProfileLevel_H264_High_5_2
        }
    }
}

struct VideoFormat: Equatable, Sendable {
    let size: EncodedSize
    let profile: CaptureProfile
    let level: H264Level
    let maxFramerate: Double

    init(bounds: CGRect, scale: CGFloat, profile: CaptureProfile, level: H264Level, refreshRate: Double) {
        self.size = EncodedSize(bounds: bounds, scale: scale, limit: profile.maxDimension)
        self.profile = profile
        self.level = level
        let hz = refreshRate.isFinite && refreshRate >= 1 ? refreshRate : 30
        maxFramerate = min(Double(profile.targetFPS), hz)
    }

    static func displayRate(for bounds: CGRect) -> Double {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        guard CGGetDisplaysWithRect(bounds, UInt32(ids.count), &ids, &count) == .success,
              let display = ids.prefix(Int(count)).max(by: {
                  area(bounds.intersection(CGDisplayBounds($0))) < area(bounds.intersection(CGDisplayBounds($1)))
              }) else { return 0 }
        if let rate = CGDisplayCopyDisplayMode(display)?.refreshRate, rate > 0 { return rate }
        // Variable-refresh displays may report 0 Hz. Query the nominal hardware
        // period for this display only. An unknown cadence gets a conservative cap.
        var link: CVDisplayLink?
        guard CVDisplayLinkCreateWithCGDisplay(display, &link) == kCVReturnSuccess, let link else { return 0 }
        let period = CVDisplayLinkGetNominalOutputVideoRefreshPeriod(link)
        guard period.timeValue > 0 else { return 0 }
        return Double(period.timeScale) / Double(period.timeValue)
    }

    private static func area(_ rect: CGRect) -> CGFloat { rect.width * rect.height }
}

struct EncodedSize: Equatable {
    let width: Int
    let height: Int

    init(bounds: CGRect, scale: CGFloat, limit: Int) {
        let w = max(1, bounds.width)
        let h = max(1, bounds.height)
        let factor = min(CGFloat(limit) / max(w, h), max(scale, 1, 64 / min(w, h)))
        width = max(64, Int((w * factor / 2).rounded()) * 2)
        height = max(64, Int((h * factor / 2).rounded()) * 2)
    }

    func matches(_ image: CVPixelBuffer) -> Bool {
        width == CVPixelBufferGetWidth(image) && height == CVPixelBufferGetHeight(image)
    }
}

enum CaptureError: LocalizedError {
    case windowUnavailable(UInt32)
    case encoder(OSStatus)

    var errorDescription: String? {
        switch self {
        case .windowUnavailable(let id): return "Window \(id) is no longer available for capture."
        case .encoder(let status): return "Failed to configure the hardware H.264 encoder (\(status))."
        }
    }
}

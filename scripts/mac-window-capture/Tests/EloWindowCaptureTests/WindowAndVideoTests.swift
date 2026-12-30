import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import Testing
import VideoToolbox
import os
@testable import EloWindowCapture

struct WindowAndVideoTests {
    @Test func identityIsNotAppOrTitle() {
        #expect(target.matches(id: 7, pid: 123, bundleID: "example.test"))
        #expect(!target.matches(id: 8, pid: 123, bundleID: "example.test"))
        #expect(!target.matches(id: 7, pid: 124, bundleID: "example.test"))
        #expect(!target.matches(id: 7, pid: 123, bundleID: "other"))
        #expect(!target.matches(id: 7, pid: 123, bundleID: ""))
    }

    private func record(_ id: UInt32 = 7, pid: Int32 = 123, bounds: CGRect = target.bounds,
                        onScreen: Bool = true, alpha: Double = 1) -> [String: Any] {
        [kCGWindowNumber as String: id, kCGWindowOwnerPID as String: pid,
         kCGWindowBounds as String: bounds.dictionaryRepresentation, kCGWindowAlpha as String: alpha,
         kCGWindowLayer as String: 0, kCGWindowIsOnscreen as String: onScreen]
    }

    @Test func missingUnfocusedOrCoveredIsDenied() {
        let live = CGRect(x: -500, y: 20, width: 400, height: 300)
        let window = record(bounds: live)
        let overlap = CGRect(x: -101, y: 80, width: 100, height: 100)
        let popup = record(9, bounds: overlap)
        func check(_ list: [[String: Any]], focus: CGRect? = nil) -> CGRect? {
            WindowFocus.visibleBounds(of: target, focused: focus ?? live, records: list)
        }
        #expect(check([window]) == live)
        #expect(check([record(8), window]) == live)
        #expect(check([window, popup]) == live)
        #expect(check([record(9, bounds: overlap, alpha: 0), window]) == live)
        #expect(check([]) == nil)
        #expect(check([[:], window]) == nil)
        #expect(check([record(8, bounds: live)]) == nil)
        #expect(check([window], focus: target.bounds) == nil)
        #expect(check([record(pid: 99, bounds: live)]) == nil)
        #expect(check([record(bounds: live, onScreen: false)]) == nil)
        #expect(check([record(bounds: live, alpha: 0)]) == nil)
        #expect(check([popup, window]) == nil)
        #expect(check([record(9, pid: 999, bounds: overlap), window]) == nil)
        #expect(check([window, record(9, bounds: live)]) == nil)
        #expect(WindowFocus.point(x: 0, y: 0, bounds: live) == live.origin)
        #expect(WindowFocus.point(x: 1, y: 1, bounds: live) == CGPoint(x: -101, y: 319))
    }

    @Test func cdpRequiresOneMatchingPage() throws {
        let page = #"{"type":"page","title":"A","webSocketDebuggerUrl":"ws://127.0.0.1:9222/A"}"#
        let b = page.replacingOccurrences(of: "A", with: "B")
        func endpoint(_ pages: [String], _ title: String, port: Int = 9222) throws -> URL? {
            try LocalCDP.endpoint(in: Data(("[" + pages.joined(separator: ",") + "]").utf8), matching: title, port: port)
        }
        #expect(try endpoint([b, page], "A")?.lastPathComponent == "A")
        #expect(try endpoint([page], "B") == nil)
        #expect(try endpoint([page, page], "A") == nil)
        #expect(try endpoint([page], "") == nil)
        #expect(try endpoint([page], "A", port: 9999) == nil)
        #expect(try endpoint([page.replacingOccurrences(of: "127.0.0.1", with: "example.org")], "A") == nil)
    }

    @Test func displayLimitedFormatAndLevels() {
        func format(_ rate: Double, _ profile: CaptureProfile = .highFPS) -> VideoFormat {
            VideoFormat(bounds: CGRect(x: 0, y: 0, width: 1920, height: 1080), scale: 2,
                        profile: profile, level: .level51, refreshRate: rate)
        }
        let sixty = format(120)
        #expect(sixty.maxFramerate == 60)
        #expect(format(59.94).maxFramerate == 59.94)
        #expect(format(48).maxFramerate == 48)
        #expect(format(0).maxFramerate == 30)
        #expect(format(.nan).maxFramerate == 30)
        #expect(format(60, .default).maxFramerate == 30)
        #expect(format(60, .relay).maxFramerate == 20)
        let config = CaptureEngine.configuration(sixty)
        #expect(config.queueDepth == 4)
        #expect(config.width == 1920 && config.height == 1080)
        #expect(!config.capturesAudio)
        #expect(abs(config.minimumFrameInterval.seconds - 1.0 / 60) < 0.000001)
        #expect(CFEqual(H264Level.level51.property, kVTProfileLevel_H264_High_5_1))
        #expect(CFEqual(H264Level.level52.property, kVTProfileLevel_H264_High_5_2))
    }

    @Test func transportHandoffStopsOldEncoderAndReplaysOneRawFrame() throws {
        let log = OSAllocatedUnfairLock(initialState: [String]())
        let queue = DispatchQueue(label: "test.frames")
        let format = VideoFormat(bounds: target.bounds, scale: 1, profile: .highFPS, level: .level51, refreshRate: 60)
        var buffer: CVPixelBuffer?
        let status = CVPixelBufferCreate(nil, format.size.width, format.size.height, kCVPixelFormatType_32BGRA,
                                         nil, &buffer)
        try #require(status == kCVReturnSuccess)
        let image = try #require(buffer)
        var pipeline = VideoPipeline(StubConsumer("l3", log))
        try pipeline.configure(format, queue: queue)
        pipeline.consume(image, at: .zero)
        try pipeline.replace(with: StubConsumer("rtc", log), queue: queue)
        pipeline.requestKeyframe()
        pipeline.stop()
        pipeline.consume(image, at: .zero)
        pipeline.requestKeyframe()
        #expect(log.withLock { $0 } == ["l3.start", "l3.frame", "l3.stop", "rtc.start",
                                       "rtc.frame", "rtc.keyframe", "rtc.stop"])
    }

    @Test func closedEngineCannotRestart() async {
        let closed = OSAllocatedUnfairLock(initialState: 0)
        let engine = CaptureEngine(initialTarget: target, profile: .default, level: .auto,
                                   consumer: StubConsumer()) { closed.withLock { $0 += 1 } }
        await engine.stop()
        await engine.stop()
        #expect(closed.withLock { $0 } == 1)
        #expect(engine.currentTarget() == nil)
        #expect(throws: CancellationError.self) { try engine.switchConsumer(to: StubConsumer()) }
        await #expect(throws: CancellationError.self) { try await engine.start() }
    }

    @Test func cliPinsBothOwnerAndDescriptors() throws {
        let args = ["--window", "7", "--pid", "123", "--bundle-id", "example.test",
                    "--control-fd", "3", "--media-fd", "4"]
        let options = try #require(CaptureOptions(args + ["--profile", "60fps", "--h264-level", "5.2"]))
        #expect(options.level == .level52 && options.profile == .highFPS)
        #expect(CaptureOptions(args + ["--codec", "mjpeg"])?.codec == .mjpeg)
        #expect(CaptureOptions(args + ["--pid", "999"]) == nil)
        #expect(CaptureOptions(args.dropLast() + ["3"]) == nil)
        #expect(CaptureOptions(args.dropLast() + ["1"]) == nil)
        #expect(CaptureOptions(Array(args.dropLast(2))) == nil)
        #expect(CaptureOptions(["--window", "7"]) == nil)
        #expect(CaptureOptions(args + ["--h264-level", "4.0"]) == nil)
    }
}

private final class StubConsumer: VideoFrameConsumer {
    private let name: String
    private let log: OSAllocatedUnfairLock<[String]>

    init(_ name: String = "unused", _ log: OSAllocatedUnfairLock<[String]> = .init(initialState: [])) {
        self.name = name
        self.log = log
    }

    func configure(_ format: VideoFormat, queue: DispatchQueue) throws { log.withLock { $0.append(name + ".start") } }
    func consume(_ image: CVPixelBuffer, at time: CMTime) { log.withLock { $0.append(name + ".frame") } }
    func requestKeyframe() { log.withLock { $0.append(name + ".keyframe") } }
    func stop() { log.withLock { $0.append(name + ".stop") } }
}

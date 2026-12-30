import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

/// A capture is single-use. Neither a delegate failure nor a closed window can
/// trigger a new search, a new SCStream or a new authorization.
final class CaptureEngine: NSObject, CaptureTargetProvider, @unchecked Sendable {
    private let initialTarget: TargetWindowSnapshot
    private let initialProfile: CaptureProfile
    private let level: H264Level
    private let onClose: @Sendable () -> Void
    private let lock = NSLock()
    private var worker: Task<Void, Never>?
    private var target: TargetWindowSnapshot?
    private var activeStream: SCStream?
    private var activeProfile: CaptureProfile
    private var maxFPSOverride: Double?
    private var closed = false

    private let frameQueue = DispatchQueue(label: "elo.capture.frames", qos: .userInitiated)
    private var streamID: ObjectIdentifier?
    private var pixelScale: CGFloat = 1
    private var pipeline: VideoPipeline
    private var lastKeyframeRequest = DispatchTime(uptimeNanoseconds: 0)

    init(initialTarget: TargetWindowSnapshot, profile: CaptureProfile, level: H264Level,
         consumer: any VideoFrameConsumer, onClose: @escaping @Sendable () -> Void) {
        self.initialTarget = initialTarget
        self.initialProfile = profile
        self.activeProfile = profile
        self.level = level
        pipeline = VideoPipeline(consumer)
        self.onClose = onClose
    }

    func currentTarget() -> TargetWindowSnapshot? { lock.withLock { target } }

    func requestImmediateKeyframe() {
        frameQueue.async { [weak self] in
            guard let self, self.currentTarget() != nil else { return }
            let now = DispatchTime.now()
            guard now >= self.lastKeyframeRequest + .milliseconds(80) else { return }
            self.lastKeyframeRequest = now
            self.pipeline.requestKeyframe()
        }
    }

    /// Transport handoff leaves the SCStream running. Tear down the previous
    /// encoder before allocating its successor, including on format changes.
    func switchConsumer(to next: any VideoFrameConsumer) throws {
        try switchTransport(to: next, profile: nil, maxFPS: nil)
    }

    func switchTransport(to next: any VideoFrameConsumer, profile: CaptureProfile?, maxFPS: Double?) throws {
        let updated: (stream: SCStream, format: VideoFormat)? = try frameQueue.sync {
            guard let live = currentTarget() else { throw CancellationError() }
            let targetProfile = profile ?? initialProfile
            let formatChanged = lock.withLock { () -> Bool in
                let changed = activeProfile != targetProfile || maxFPSOverride != maxFPS
                activeProfile = targetProfile
                maxFPSOverride = maxFPS
                return changed
            }
            do {
                try pipeline.replace(with: next, queue: frameQueue)
                if formatChanged, let stream = lock.withLock({ activeStream }) {
                    let nextFormat = videoFormat(bounds: live.bounds, scale: pixelScale)
                    try pipeline.configure(nextFormat, queue: frameQueue)
                    return (stream, nextFormat)
                }
                return nil
            } catch {
                terminate()
                throw error
            }
        }
        if let updated {
            Task { [weak self] in
                try? await updated.stream.updateConfiguration(Self.configuration(updated.format))
                _ = self
            }
        }
    }

    func start() async throws {
        try await withCheckedThrowingContinuation { (ready: CheckedContinuation<Void, Error>) in
            lock.withLock {
                guard worker == nil, !closed else { ready.resume(throwing: CancellationError()); return }
                worker = Task { await self.run(ready) }
            }
        }
    }

    private func terminate() {
        let (first, task) = lock.withLock {
            guard !closed else { return (false, worker) }
            closed = true
            target = nil
            return (true, worker)
        }
        // Never call a framework cancellation handler with the state lock held.
        if first {
            onClose()
            task?.cancel()
        }
    }

    func stop() async {
        terminate()
        let task = lock.withLock { worker }
        await task?.value
    }

    private func run(_ ready: CheckedContinuation<Void, Error>) async {
        var stream: SCStream?
        var announced = false
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            try Task.checkCancellation()
            guard let window = content.windows.first(where: { $0.windowID == initialTarget.windowID }),
                  let owner = window.owningApplication,
                  initialTarget.matches(id: window.windowID, pid: owner.processID, bundleID: owner.bundleIdentifier)
            else { throw CaptureError.windowUnavailable(initialTarget.windowID) }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let scale = CGFloat(filter.pointPixelScale)
            let initial = videoFormat(bounds: window.frame, scale: scale)
            let capture = SCStream(filter: filter, configuration: Self.configuration(initial), delegate: self)
            stream = capture
            lock.withLock { activeStream = capture }
            try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: frameQueue)
            try frameQueue.sync {
                try pipeline.configure(initial, queue: frameQueue)
                streamID = ObjectIdentifier(capture)
                pixelScale = scale
            }
            try await capture.startCapture()
            try Task.checkCancellation()
            guard let live = WindowCatalog.refresh(initialTarget), publish(live) else {
                throw CaptureError.windowUnavailable(initialTarget.windowID)
            }
            announced = true
            ready.resume()
            try await watch(capture, initial: initial)
        } catch {
            terminate()
            if !announced { ready.resume(throwing: error) }
        }
        terminate()
        frameQueue.sync {
            streamID = nil
            pipeline.stop()
        }
        if let stream {
            try? stream.removeStreamOutput(self, type: .screen)
            try? await stream.stopCapture()
        }
        lock.withLock {
            activeStream = nil
            worker = nil
        }
    }

    private func publish(_ live: TargetWindowSnapshot) -> Bool {
        lock.withLock {
            guard !closed else { return false }
            target = live
            return true
        }
    }

    private func videoFormat(bounds: CGRect, scale: CGFloat) -> VideoFormat {
        let (profile, overrideFPS) = lock.withLock { (activeProfile, maxFPSOverride) }
        let displayHz = VideoFormat.displayRate(for: bounds)
        let capHz = overrideFPS.map { displayHz > 0 ? min(displayHz, $0) : $0 } ?? displayHz
        return VideoFormat(bounds: bounds, scale: scale, profile: profile, level: level,
                           refreshRate: capHz)
    }

    static func configuration(_ format: VideoFormat) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = format.size.width
        config.height = format.size.height
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        if let hz = CMTimeScale(exactly: format.maxFramerate) {
            config.minimumFrameInterval = CMTime(value: 1, timescale: hz)
        } else {
            config.minimumFrameInterval = CMTime(seconds: 1 / format.maxFramerate, preferredTimescale: 1_000_000_000)
        }
        config.showsCursor = false
        config.scalesToFit = true
        config.preservesAspectRatio = true
        config.ignoreShadowsSingleWindow = true
        config.queueDepth = 4
        config.capturesAudio = false
        return config
    }

    private func watch(_ capture: SCStream, initial: VideoFormat) async throws {
        // Closed and idle windows may never produce another frame.
        var previous = initial
        while !Task.isCancelled {
            try await Task.sleep(for: .milliseconds(200))
            guard let live = WindowCatalog.refresh(initialTarget), publish(live) else { return }
            let scale = frameQueue.sync { pixelScale }
            let next = videoFormat(bounds: live.bounds, scale: scale)
            guard next != previous else { continue }
            try Task.checkCancellation()
            // The first new-size buffer can precede updateConfiguration's return.
            try frameQueue.sync { try pipeline.configure(next, queue: frameQueue) }
            try await capture.updateConfiguration(Self.configuration(next))
            previous = next
        }
    }
}

extension CaptureEngine: SCStreamOutput, SCStreamDelegate {
    func stream(_ stream: SCStream, didStopWithError error: Error) { terminate() }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
                of type: SCStreamOutputType) {
        guard type == .screen, streamID == ObjectIdentifier(stream), !lock.withLock({ closed }),
              sampleBuffer.isValid, CMSampleBufferDataIsReady(sampleBuffer),
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first, let status = info[.status] as? Int,
              let state = SCFrameStatus(rawValue: status) else { return }
        if state == .stopped { terminate(); return }
        guard state == .complete,
              let image = CMSampleBufferGetImageBuffer(sampleBuffer)
        else { return }
        if let scale = info[.scaleFactor] as? CGFloat, scale >= 1 { pixelScale = scale }
        pipeline.consume(image, at: sampleBuffer.presentationTimeStamp)
    }
}

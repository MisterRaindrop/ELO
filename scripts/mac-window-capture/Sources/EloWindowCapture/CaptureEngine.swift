import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import VideoToolbox

public final class CaptureEngine: NSObject, CaptureTargetProvider, @unchecked Sendable {
    private let initialTarget: TargetWindowSnapshot
    private let profile: CaptureProfile
    private let sink: CaptureStreamSink

    // One task owns the stream lifecycle, including resize and reconnect. The lock
    // also makes the latest Quartz bounds available to synchronous input callers.
    private let lock = NSLock()
    private var worker: Task<Void, Never>?
    private var target: TargetWindowSnapshot?

    // All mutable frame state and sink delivery are confined to this serial queue.
    private let frameQueue = DispatchQueue(label: "elo.capture.frames", qos: .userInitiated)
    private var streamID: ObjectIdentifier?
    private var changes: AsyncStream<Void>.Continuation?
    private var pixelScale: CGFloat = 1
    private var boundsCheckScheduled = false
    private var expectedSize: EncodedSize? {
        didSet {
            pendingJPEG = nil
            latestBuffer = nil
            cancelSettleFlush()
            nextEncoderAttempt = .now()
        }
    }
    private var encoder: H264Encoder?
    private var nextEncoderAttempt = DispatchTime.now()
    private var latestBuffer: CVPixelBuffer?
    private var latestTime: CMTime = .invalid
    private var settleWorkItem: DispatchWorkItem?
    private var lastKeyframeRequest = DispatchTime(uptimeNanoseconds: 0)

    private let jpegQueue = DispatchQueue(label: "elo.capture.jpeg", qos: .utility)
    private let context = CIContext(options: [.cacheIntermediates: false])
    private var pendingJPEG: CVPixelBuffer?
    private var jpegScheduled = false
    private var nextJPEG = DispatchTime.now()

    public init(initialTarget: TargetWindowSnapshot, profile: CaptureProfile, sink: CaptureStreamSink) {
        self.initialTarget = initialTarget
        self.target = initialTarget
        self.profile = profile
        self.sink = sink
        super.init()
    }

    public func currentTarget() -> TargetWindowSnapshot? {
        lock.withLock { target }
    }

    /// Forces an immediate fresh IDR keyframe (re-encoding the latest captured frame
    /// if the window is currently idle) so newly connected or recovering viewers paint
    /// live pixels immediately without waiting for the next UI animation or periodic GOP.
    public func requestImmediateKeyframe() {
        frameQueue.async { [weak self] in
            guard let self, self.streamID != nil, let size = self.expectedSize else { return }
            let now = DispatchTime.now()
            guard now >= self.lastKeyframeRequest + .milliseconds(80) else { return }
            self.lastKeyframeRequest = now
            if let buffer = self.latestBuffer, size.matches(buffer) {
                if self.encoder == nil {
                    self.encoder = try? H264Encoder(size: size, profile: self.profile, queue: self.frameQueue, sink: self.sink)
                }
                let pts = self.nextPresentationTime()
                self.encoder?.encode(buffer, at: pts, forceKeyframe: true)
                self.encoder?.flush()
                self.scheduleSettleFlush()
                if self.sink.hasMJPEGClients {
                    self.pendingJPEG = buffer
                    self.scheduleJPEG()
                }
            } else {
                self.encoder?.markNextKeyframe()
            }
        }
    }

    private func nextPresentationTime() -> CMTime {
        let host = CMClockGetTime(CMClockGetHostTimeClock())
        if latestTime.isValid, CMTimeCompare(host, latestTime) <= 0 {
            let bumped = CMTimeAdd(latestTime, CMTime(value: 1, timescale: 1000))
            latestTime = bumped
            return bumped
        }
        latestTime = host
        return host
    }

    private func cancelSettleFlush() {
        settleWorkItem?.cancel()
        settleWorkItem = nil
    }

    /// ScreenCaptureKit stops emitting frames the instant a window becomes static.
    /// Flush the encoder and push one lightweight trailing frame 55ms after activity
    /// settles so neither VideoToolbox nor downstream WebKit/AV decoders hold the
    /// final UI state behind a 1-frame lookahead stall.
    private func scheduleSettleFlush() {
        cancelSettleFlush()
        let item = DispatchWorkItem { [weak self] in
            guard let self, self.streamID != nil, let size = self.expectedSize,
                  let buffer = self.latestBuffer, size.matches(buffer) else { return }
            self.settleWorkItem = nil
            let pts = self.nextPresentationTime()
            self.encoder?.encode(buffer, at: pts, forceKeyframe: false)
            self.encoder?.flush()
        }
        settleWorkItem = item
        frameQueue.asyncAfter(deadline: .now() + .milliseconds(55), execute: item)
    }

    public func start() async throws {
        try await withCheckedThrowingContinuation { ready in
            lock.withLock {
                guard worker == nil else {
                    ready.resume()
                    return
                }
                worker = Task { await self.run(ready) }
            }
        }
    }

    public func stop() async {
        let task = lock.withLock {
            target = nil
            return worker
        }
        task?.cancel()
        await task?.value
    }

    private struct Capture {
        let stream: SCStream
        let window: TargetWindowSnapshot
        let size: EncodedSize
        let events: AsyncStream<Void>
    }

    private func run(_ ready: CheckedContinuation<Void, Error>) async {
        defer { lock.withLock { worker = nil } }
        var capture: Capture
        do {
            capture = try await open(initialTarget)
        } catch {
            lock.withLock { target = nil }
            ready.resume(throwing: error)
            return
        }
        ready.resume()

        while true {
            await watch(capture)
            let deadline = ContinuousClock.now.advanced(by: .seconds(15))
            await close(capture.stream)
            guard !Task.isCancelled,
                  let next = await reconnect(excluding: capture.window.windowID, until: deadline) else { return }
            capture = next
        }
    }

    private func open(_ window: TargetWindowSnapshot) async throws -> Capture {
        try Task.checkCancellation()
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        try Task.checkCancellation()
        guard let scWindow = content.windows.first(where: { $0.windowID == window.windowID }),
              scWindow.owningApplication?.processID == window.pid else {
            throw CaptureError.windowUnavailable(window.windowID)
        }

        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
        let scale = CGFloat(filter.pointPixelScale)
        let live = window.updated(bounds: scWindow.frame, title: scWindow.title)
        let size = EncodedSize(bounds: live.bounds, scale: scale, limit: profile.maxDimension)
        let stream = SCStream(filter: filter, configuration: configuration(for: size), delegate: self)
        let (events, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: frameQueue)
        do {
            try frameQueue.sync {
                encoder = try H264Encoder(size: size, profile: profile, queue: frameQueue, sink: sink)
                streamID = ObjectIdentifier(stream)
                expectedSize = size
                pixelScale = scale
                changes = continuation
            }
            try await stream.startCapture()
            try Task.checkCancellation()
            lock.withLock { target = live }
            return Capture(stream: stream, window: live, size: size, events: events)
        } catch {
            await close(stream)
            throw error
        }
    }

    private func close(_ stream: SCStream) async {
        lock.withLock { target = nil }
        frameQueue.sync {
            streamID = nil
            changes?.finish()
            changes = nil
            expectedSize = nil
            encoder = nil
        }
        try? stream.removeStreamOutput(self, type: .screen)
        try? await stream.stopCapture()
    }

    private func configuration(for size: EncodedSize) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = size.width
        config.height = size.height
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(profile.targetFPS))
        config.showsCursor = false
        config.scalesToFit = true
        config.preservesAspectRatio = true
        config.ignoreShadowsSingleWindow = true
        config.queueDepth = 2
        config.capturesAudio = false
        return config
    }

    private func watch(_ capture: Capture) async {
        // A closed or idle window may never produce another complete frame.
        let timer = DispatchSource.makeTimerSource(queue: frameQueue)
        timer.schedule(deadline: .now() + .milliseconds(1500), repeating: .milliseconds(1500))
        timer.setEventHandler { [weak self] in self?.changes?.yield() }
        timer.resume()
        defer { timer.cancel() }

        var size = capture.size
        for await _ in capture.events {
            guard !Task.isCancelled else { return }
            let window = capture.window
            guard let list = CGWindowListCopyWindowInfo(.optionIncludingWindow, window.windowID)
                as? [[String: Any]] else { continue }
            guard let info = list.first, info[kCGWindowNumber as String] as? UInt32 == window.windowID,
                  info[kCGWindowOwnerPID as String] as? Int32 == window.pid else { return }
            guard let rect = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: rect), !bounds.isEmpty else { continue }
            let live = window.updated(bounds: bounds, title: info[kCGWindowName as String] as? String)
            lock.withLock { target = live }

            let scale = frameQueue.sync { pixelScale }
            let newSize = EncodedSize(bounds: bounds, scale: scale, limit: profile.maxDimension)
            guard abs(newSize.width - size.width) >= 4 || abs(newSize.height - size.height) >= 4 else { continue }
            // A new-size frame can arrive before updateConfiguration returns.
            // Switch encoders on that frame and ignore old-size buffers in transit.
            frameQueue.sync { expectedSize = newSize }
            do {
                try await capture.stream.updateConfiguration(configuration(for: newSize))
                size = newSize
            } catch {
                frameQueue.sync { expectedSize = size }
            }
        }
    }

    private func reconnect(excluding windowID: UInt32, until deadline: ContinuousClock.Instant) async -> Capture? {
        while !Task.isCancelled, .now < deadline {
            let nextPoll = ContinuousClock.now.advanced(by: .milliseconds(500))
            if let window = await WindowCatalog.findReplacementWindow(
                bundleID: initialTarget.bundleID, appName: initialTarget.appName, excluding: windowID
            ), .now < deadline, let capture = try? await open(window) {
                return capture
            }
            try? await Task.sleep(until: min(deadline, nextPoll), clock: .continuous)
        }
        return nil
    }
}

extension CaptureEngine: SCStreamOutput, SCStreamDelegate {
    public func stream(_ stream: SCStream, didStopWithError error: Error) {
        let id = ObjectIdentifier(stream)
        frameQueue.async { [weak self] in
            guard let self, self.streamID == id else { return }
            self.changes?.finish()
        }
    }

    public func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
                       of type: SCStreamOutputType) {
        guard type == .screen, streamID == ObjectIdentifier(stream),
              sampleBuffer.isValid, CMSampleBufferDataIsReady(sampleBuffer),
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first, let status = info[.status] as? Int,
              SCFrameStatus(rawValue: status) == .complete,
              let image = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        if let scale = info[.scaleFactor] as? CGFloat, scale >= 1 { pixelScale = scale }
        // Coalesce geometry checks, including the last frame before the window
        // goes idle. contentRect is relative to the buffer, not global Quartz.
        if !boundsCheckScheduled {
            boundsCheckScheduled = true
            frameQueue.asyncAfter(deadline: .now() + .milliseconds(250)) { [weak self] in
                self?.boundsCheckScheduled = false
                self?.changes?.yield()
            }
        }

        guard let size = expectedSize, size.matches(image) else { return }
        if let encoder, encoder.size != size { self.encoder = nil }
        if encoder == nil, .now() >= nextEncoderAttempt {
            do {
                encoder = try H264Encoder(size: size, profile: profile, queue: frameQueue, sink: sink)
            } catch {
                // A busy hardware encoder should not stall JPEG during a resize.
                nextEncoderAttempt = .now() + .milliseconds(500)
            }
        }
        latestBuffer = image
        let pts = sampleBuffer.presentationTimeStamp.isValid ? sampleBuffer.presentationTimeStamp : nextPresentationTime()
        if latestTime.isValid, CMTimeCompare(pts, latestTime) <= 0 {
            let bumped = nextPresentationTime()
            encoder?.encode(image, at: bumped, forceKeyframe: false)
        } else {
            latestTime = pts
            encoder?.encode(image, at: pts, forceKeyframe: false)
        }
        scheduleSettleFlush()
        if sink.hasMJPEGClients {
            pendingJPEG = image
            scheduleJPEG()
        }
    }

    // Retain only the latest input while a JPEG is encoding or rate limited.
    private func scheduleJPEG() {
        guard !jpegScheduled, pendingJPEG != nil else { return }
        jpegScheduled = true
        frameQueue.asyncAfter(deadline: nextJPEG) { [weak self] in self?.encodeJPEG() }
    }

    private func encodeJPEG() {
        guard let buffer = pendingJPEG, let id = streamID, let size = expectedSize else {
            jpegScheduled = false
            return
        }
        pendingJPEG = nil
        let fps = min(10, profile.targetFPS)
        nextJPEG = .now() + .nanoseconds((1_000_000_000 + fps - 1) / fps)
        let input = CIImage(cvPixelBuffer: buffer)
        jpegQueue.async { [weak self, context, profile, frameQueue] in
            let jpeg = autoreleasepool { Self.jpeg(input, context: context, quality: profile.jpegQuality) }
            frameQueue.async { [weak self] in
                guard let self else { return }
                self.jpegScheduled = false
                self.scheduleJPEG()
                guard self.streamID == id, self.expectedSize == size, let jpeg else { return }
                self.sink.didReceiveJPEGFrame(jpeg)
            }
        }
    }

    private static func jpeg(_ image: CIImage, context: CIContext, quality: Double) -> Data? {
        let bytes = NSMutableData()
        guard let cgImage = context.createCGImage(image, from: image.extent),
              let destination = CGImageDestinationCreateWithData(bytes, UTType.jpeg.identifier as CFString, 1, nil)
        else { return nil }
        let options = [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary
        CGImageDestinationAddImage(destination, cgImage, options)
        return CGImageDestinationFinalize(destination) ? bytes as Data : nil
    }
}

private extension TargetWindowSnapshot {
    func updated(bounds: CGRect, title: String?) -> TargetWindowSnapshot {
        TargetWindowSnapshot(windowID: windowID, pid: pid, appName: appName,
                             windowTitle: title ?? windowTitle, bundleID: bundleID, bounds: bounds, cdpPort: cdpPort)
    }
}

private struct EncodedSize: Equatable {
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

private enum CaptureError: LocalizedError {
    case windowUnavailable(UInt32)
    case encoder(OSStatus)

    var errorDescription: String? {
        switch self {
        case .windowUnavailable(let id): return "Window \(id) is no longer available for capture."
        case .encoder(let status): return "Failed to configure the hardware H.264 encoder (\(status))."
        }
    }
}

// Each instance owns one configuration. VideoToolbox callbacks copy out the
// compressed bytes, then rejoin the frame queue through a weak session reference.
// Replacing the encoder discards late output, including same-size reconnects.
private final class H264Encoder: @unchecked Sendable {
    let size: EncodedSize
    private let queue: DispatchQueue
    private let sink: CaptureStreamSink
    private let session: VTCompressionSession
    private var lastDescription: Data?
    private var forceKeyframe = true

    init(size: EncodedSize, profile: CaptureProfile, queue: DispatchQueue, sink: CaptureStreamSink) throws {
        self.size = size
        self.queue = queue
        self.sink = sink
        let lowLatencySpec: [CFString: Any] = [
            kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true,
            kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true
        ]
        let fallbackSpec: [CFString: Any] = [
            kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true
        ]
        var created: VTCompressionSession?
        var status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault, width: Int32(size.width), height: Int32(size.height),
            codecType: kCMVideoCodecType_H264, encoderSpecification: lowLatencySpec as CFDictionary,
            imageBufferAttributes: nil, compressedDataAllocator: nil,
            outputCallback: nil, refcon: nil, compressionSessionOut: &created
        )
        if status != noErr || created == nil {
            created = nil
            status = VTCompressionSessionCreate(
                allocator: kCFAllocatorDefault, width: Int32(size.width), height: Int32(size.height),
                codecType: kCMVideoCodecType_H264, encoderSpecification: fallbackSpec as CFDictionary,
                imageBufferAttributes: nil, compressedDataAllocator: nil,
                outputCallback: nil, refcon: nil, compressionSessionOut: &created
            )
        }
        guard status == noErr, let created else { throw CaptureError.encoder(status) }
        session = created
        let properties: [CFString: Any] = [
            kVTCompressionPropertyKey_RealTime: true,
            kVTCompressionPropertyKey_AllowFrameReordering: false,
            kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality: true,
            kVTCompressionPropertyKey_ProfileLevel: kVTProfileLevel_H264_Baseline_AutoLevel,
            kVTCompressionPropertyKey_AverageBitRate: profile.bitrate,
            kVTCompressionPropertyKey_DataRateLimits: [max(100_000, profile.bitrate / 8), 1.0] as CFArray,
            kVTCompressionPropertyKey_MaxKeyFrameInterval: profile.targetFPS,
            kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: 1.0,
            kVTCompressionPropertyKey_ExpectedFrameRate: profile.targetFPS
        ]
        let configured = VTSessionSetProperties(session, propertyDictionary: properties as CFDictionary)
        guard configured == noErr else { throw CaptureError.encoder(configured) }
        _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxFrameDelayCount, value: 0 as CFNumber)
        let prepared = VTCompressionSessionPrepareToEncodeFrames(session)
        guard prepared == noErr else { throw CaptureError.encoder(prepared) }
    }

    deinit {
        VTCompressionSessionInvalidate(session)
    }

    func markNextKeyframe() {
        forceKeyframe = true
    }

    func flush() {
        VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
    }

    func encode(_ image: CVPixelBuffer, at time: CMTime, forceKeyframe explicitKey: Bool = false) {
        let shouldForce = forceKeyframe || explicitKey
        let options = shouldForce ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        let status = VTCompressionSessionEncodeFrame(
            session, imageBuffer: image, presentationTimeStamp: time, duration: .invalid,
            frameProperties: options, infoFlagsOut: nil
        ) { [weak self, queue] status, flags, sample in
            let unit = status == noErr && !flags.contains(.frameDropped) ? sample.flatMap(AccessUnit.init) : nil
            queue.async { [weak self] in self?.deliver(unit) }
        }
        forceKeyframe = status != noErr
    }

    private func deliver(_ unit: AccessUnit?) {
        guard let unit else {
            lastDescription = nil
            forceKeyframe = true
            return
        }
        if lastDescription != unit.avcC {
            // Both consumers require a sync frame immediately after a description.
            guard unit.isKeyframe else {
                forceKeyframe = true
                return
            }
            let record = AVCCWireFraming.encode(payload: unit.avcC, width: size.width, height: size.height,
                                                flags: AVCCFrameFlags.description)
            sink.didReceiveAVCCRecord(record, isDescription: true, isKeyframe: false)
            lastDescription = unit.avcC
        }
        let record = AVCCWireFraming.encode(payload: unit.data, width: size.width, height: size.height,
                                            flags: unit.isKeyframe ? AVCCFrameFlags.keyframe : 0)
        sink.didReceiveAVCCRecord(record, isDescription: false, isKeyframe: unit.isKeyframe)
    }

    private struct AccessUnit: Sendable {
        let avcC: Data
        let data: Data
        let isKeyframe: Bool

        init?(_ sample: CMSampleBuffer) {
            guard CMSampleBufferDataIsReady(sample),
                  let format = CMSampleBufferGetFormatDescription(sample),
                  let atoms = CMFormatDescriptionGetExtension(
                    format, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms
                  ) as? [String: Any],
                  let description = atoms["avcC"] as? Data, !description.isEmpty,
                  let block = CMSampleBufferGetDataBuffer(sample) else { return nil }
            let length = CMBlockBufferGetDataLength(block)
            // AVCCRecordParser and WebCodecs' stream reader share this payload cap.
            guard (1...4_000_000).contains(length), description.count <= 4_000_000 else { return nil }
            var bytes = Data(count: length)
            let status = bytes.withUnsafeMutableBytes { storage in
                CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: storage.baseAddress!)
            }
            guard status == noErr else { return nil }
            let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[String: Any]]
            isKeyframe = (attachments?.first?[kCMSampleAttachmentKey_NotSync as String] as? Bool) != true
            avcC = description
            data = bytes
        }
    }
}

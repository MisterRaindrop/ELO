import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers
import VideoToolbox

/// All calls run on the capture frame queue. A WebRTC adapter consumes the
/// original pixel buffers here, without constructing an AVCC or JPEG encoder.
/// stop() must invalidate outstanding output before returning.
protocol VideoFrameConsumer: AnyObject, Sendable {
    func configure(_ format: VideoFormat, queue: DispatchQueue) throws
    func consume(_ image: CVPixelBuffer, at time: CMTime)
    func requestKeyframe()
    func stop()
}

/// Owned exclusively by the capture queue. Keep one original frame so an
/// idle window can paint immediately on a newly selected transport.
struct VideoPipeline {
    private var consumer: any VideoFrameConsumer
    private var format: VideoFormat?
    private var latest: CVPixelBuffer?

    init(_ consumer: any VideoFrameConsumer) { self.consumer = consumer }

    mutating func configure(_ next: VideoFormat, queue: DispatchQueue) throws {
        stop()
        do {
            try consumer.configure(next, queue: queue)
            format = next
        } catch {
            consumer.stop()
            throw error
        }
    }

    mutating func replace(with next: any VideoFrameConsumer, queue: DispatchQueue) throws {
        guard let format else { throw CancellationError() }
        let buffer = latest
        stop()
        consumer = next
        try configure(format, queue: queue)
        if let buffer { consume(buffer, at: CMClockGetTime(CMClockGetHostTimeClock())) }
    }

    mutating func consume(_ image: CVPixelBuffer, at time: CMTime) {
        guard let format, format.size.matches(image) else { return }
        latest = image
        consumer.consume(image, at: time)
    }

    func requestKeyframe() {
        if format != nil { consumer.requestKeyframe() }
    }

    mutating func stop() {
        if format != nil { consumer.stop() }
        latest = nil
        format = nil
    }
}

final class AVCCConsumer: VideoFrameConsumer, @unchecked Sendable {
    private let sink: CaptureStreamSink
    private var frameQueue: DispatchQueue?
    private var encoder: H264Encoder?
    private var latestBuffer: CVPixelBuffer?
    private var latestTime: CMTime = .invalid
    private var settleWorkItem: DispatchWorkItem?

    init(sink: CaptureStreamSink) { self.sink = sink }

    func configure(_ format: VideoFormat, queue: DispatchQueue) throws {
        frameQueue = queue
        encoder = try H264Encoder(format, queue: queue, sink: sink)
    }

    func stop() {
        cancelSettleFlush()
        latestBuffer = nil
        encoder = nil
    }

    func consume(_ image: CVPixelBuffer, at time: CMTime) {
        latestBuffer = image
        let pts = time.isValid && (!latestTime.isValid || time > latestTime) ? time : nextPresentationTime()
        latestTime = pts
        encoder?.encode(image, at: pts)
        scheduleSettleFlush()
    }

    func requestKeyframe() {
        guard let buffer = latestBuffer else { encoder?.markNextKeyframe(); return }
        encoder?.encode(buffer, at: nextPresentationTime(), forceKeyframe: true)
        encoder?.flush()
        scheduleSettleFlush()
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
            guard let self, let buffer = self.latestBuffer else { return }
            self.settleWorkItem = nil
            let pts = self.nextPresentationTime()
            self.encoder?.encode(buffer, at: pts, forceKeyframe: false)
            self.encoder?.flush()
        }
        settleWorkItem = item
        frameQueue?.asyncAfter(deadline: .now() + .milliseconds(55), execute: item)
    }
}

final class JPEGConsumer: VideoFrameConsumer, @unchecked Sendable {
    private let sink: CaptureStreamSink
    private let jpegQueue = DispatchQueue(label: "elo.capture.jpeg", qos: .utility)
    private let context = CIContext(options: [.cacheIntermediates: false])
    private var frameQueue: DispatchQueue?
    private var generation = 0
    private var format: VideoFormat?
    private var pendingJPEG: CVPixelBuffer?
    private var latest: CVPixelBuffer?
    private var jpegScheduled = false
    private var nextJPEG = DispatchTime.now()

    init(sink: CaptureStreamSink) { self.sink = sink }

    func configure(_ format: VideoFormat, queue: DispatchQueue) throws {
        frameQueue = queue
        self.format = format
    }

    func stop() {
        generation += 1
        format = nil
        latest = nil
        pendingJPEG = nil
    }

    func consume(_ image: CVPixelBuffer, at time: CMTime) {
        latest = image
        requestKeyframe()
    }

    func requestKeyframe() {
        pendingJPEG = latest
        scheduleJPEG()
    }

    // Retain only the latest input while a JPEG is encoding or rate limited.
    private func scheduleJPEG() {
        guard !jpegScheduled, pendingJPEG != nil else { return }
        jpegScheduled = true
        frameQueue?.asyncAfter(deadline: nextJPEG) { [weak self] in self?.encodeJPEG() }
    }

    private func encodeJPEG() {
        guard let buffer = pendingJPEG, let format, let frameQueue else {
            jpegScheduled = false
            return
        }
        pendingJPEG = nil
        let id = generation
        let fps = min(10, Int(format.maxFramerate))
        nextJPEG = .now() + .nanoseconds((1_000_000_000 + fps - 1) / fps)
        let input = CIImage(cvPixelBuffer: buffer)
        jpegQueue.async { [weak self, context] in
            let jpeg = autoreleasepool { Self.jpeg(input, context: context, quality: format.profile.jpegQuality) }
            frameQueue.async { [weak self] in
                guard let self else { return }
                self.jpegScheduled = false
                self.scheduleJPEG()
                guard self.generation == id, let jpeg else { return }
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

// Each instance owns one configuration. VideoToolbox callbacks copy out the
// compressed bytes, then rejoin the frame queue through a weak session reference.
// Replacing the encoder discards late output, including same-size transport changes.
private final class H264Encoder: @unchecked Sendable {
    let size: EncodedSize
    private let queue: DispatchQueue
    private let sink: CaptureStreamSink
    private let session: VTCompressionSession
    private var lastDescription: Data?
    private var forceKeyframe = true

    init(_ format: VideoFormat, queue: DispatchQueue, sink: CaptureStreamSink) throws {
        let size = format.size
        let profile = format.profile
        let fps = format.maxFramerate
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
            kVTCompressionPropertyKey_ProfileLevel: format.level.property,
            kVTCompressionPropertyKey_AverageBitRate: profile.bitrate,
            kVTCompressionPropertyKey_DataRateLimits: [max(100_000, profile.bitrate / 8), 1.0] as CFArray,
            kVTCompressionPropertyKey_MaxKeyFrameInterval: Int(ceil(fps)),
            kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: 1.0,
            kVTCompressionPropertyKey_ExpectedFrameRate: fps
        ]
        if #available(macOS 15, *) {
            // Optional on some hardware. SCStream enforces the same limit.
            _ = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaximumRealTimeFrameRate,
                                     value: fps as CFNumber)
        }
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

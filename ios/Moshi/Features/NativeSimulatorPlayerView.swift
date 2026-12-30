import AVFoundation
import AVKit
import CoreImage
import MoshiCore
import SwiftUI
import Synchronization
import UIKit
import VideoToolbox

private extension CGPoint {
    var normalizedVideoPoint: CGPoint {
        CGPoint(x: min(1, max(0, x)), y: min(1, max(0, y)))
    }
}

@Observable @MainActor
final class NativeSimulatorPlayer: NSObject {
    @ObservationIgnored private let display = SimulatorVideoDisplay()
    var displayLayer: AVSampleBufferDisplayLayer { display.layer }
    private(set) var transport: SimulatorTransport
    @ObservationIgnored private var canRestartLegacyStream = false
    private nonisolated let receivedL3 = Mutex(0)
    let sessionInput: SimulatorSessionInput
    private(set) var metrics: SimulatorMetrics.Snapshot?
    @ObservationIgnored private var webHandoff: (() -> Void)?
    @ObservationIgnored private var started = false
    let isDesktopMode: Bool
    let usesOverlayViewport: Bool
    private(set) var videoAspect: CGFloat = 360.0 / 760.0
    var pointerMode: LiveScreenPointerMode = .direct {
        didSet {
            if isDesktopMode { surface.pointerMode = pointerMode }
        }
    }
    private var scale: CGFloat = 1.0
    private var offset: CGSize = .zero
    private var cursor = CGPoint(x: 0.5, y: 0.5)
    var zoomScale: CGFloat {
        get { scale }
        set { setViewport(scale: newValue, offset: offset) }
    }
    var panOffset: CGSize {
        get { offset }
        set { setViewport(scale: scale, offset: newValue) }
    }
    var cursorPosition: CGPoint {
        get { cursor }
        set {
            let point = newValue.normalizedVideoPoint
            guard point != cursor else { return }
            cursor = point
            if isDesktopMode, pointerMode == .trackpad { surface.setNeedsLayout() }
        }
    }
    private(set) var inputError: String?
    private(set) var hasFrame = false
    private(set) var isPiPActive = false
    private(set) var isPiPPossible = false
    private(set) var isPiPStarting = false
    var keepsStreamInBackground: Bool { hasActivePiP || hasPendingPiPStart }
    var hasActivePiP: Bool { isPiPActive || pipController?.isPictureInPictureActive == true }
    var hasPendingPiPStart: Bool { isPiPStarting || playback.withLock { $0.startPending } }
    var isRestoringFromPiP: Bool { playback.withLock { $0.restoring } }

    private let client: MacClient
    private let simulatorID: String
    @ObservationIgnored var onFatalError: ((String) -> Void)?
    @ObservationIgnored var onPiPLifecycleChange: (() -> Void)?
    @ObservationIgnored var onPiPRestore: ((@escaping @Sendable (Bool) -> Void) -> Void)?
    @ObservationIgnored private var videoTask: Task<Void, Never>?
    @ObservationIgnored private var inputTask: Task<Void, Never>?
    @ObservationIgnored private var pendingInput: [SimulatorInputPacket] = []
    @ObservationIgnored private var needsFlush = false
    @ObservationIgnored private var pipController: AVPictureInPictureController?
    @ObservationIgnored private var pipObservation: NSKeyValueObservation?
    @ObservationIgnored private var pipStartTimeout: Task<Void, Never>?
    @ObservationIgnored private var previousAudio: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
    @ObservationIgnored private var inlineVisible = false
    @ObservationIgnored private weak var inlineHost: UIView?
    @ObservationIgnored private weak var parkingHost: UIView?
    @ObservationIgnored private lazy var surface: NativeSimulatorPlayerView.Surface = {
        let view = NativeSimulatorPlayerView.Surface(displayLayer: displayLayer, desktopPlayer: isDesktopMode ? self : nil)
        view.onInput = { [weak self] event in self?.sendInput(event) ?? false }
        return view
    }()
    @ObservationIgnored private lazy var snapshotContext = CIContext(options: [.cacheIntermediates: false])
    @ObservationIgnored private var latestDesktopFrame: CVPixelBuffer?

    private struct PiPPlaybackState {
        var controller: ObjectIdentifier?
        var hasFrame = false
        var paused = false
        var decodeRevision = 0
        var startPending = false
        var restoring = false
    }
    // A fresh sample owns its data and attachments. The builder retains only
    // the immutable format description and never accesses the sample again.
    private struct RenderSample: @unchecked Sendable {
        let buffer: CMSampleBuffer
    }

    // Decode desktop frames once on the stream task. The display layer and pick mode
    // share the pixel buffer, so taking a snapshot never pauses the playback clock.
    private final class DesktopDecoder {
        let format: CMVideoFormatDescription
        private let session: VTDecompressionSession

        init?(format: CMVideoFormatDescription) {
            var decoder: VTDecompressionSession?
            guard VTDecompressionSessionCreate(allocator: kCFAllocatorDefault, formatDescription: format,
                                                decoderSpecification: nil, imageBufferAttributes: nil,
                                                outputCallback: nil, decompressionSessionOut: &decoder) == noErr,
                  let decoder else { return nil }
            VTSessionSetProperty(decoder, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue)
            self.format = format
            session = decoder
        }

        deinit { VTDecompressionSessionInvalidate(session) }

        func decode(_ sample: CMSampleBuffer) throws -> RenderSample {
            // The Mac encoder disables frame reordering. With both async and temporal
            // processing off, VideoToolbox completes this callback before returning.
            let output = Mutex<RenderSample?>(nil)
            let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [], infoFlagsOut: nil) {
                status, _, image, pts, duration in
                guard status == noErr, let image else { return }
                var format: CMVideoFormatDescription?
                var frame: CMSampleBuffer?
                var timing = CMSampleTimingInfo(duration: duration, presentationTimeStamp: pts, decodeTimeStamp: .invalid)
                guard CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: image,
                                                                   formatDescriptionOut: &format) == noErr, let format,
                      CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: image,
                                                               formatDescription: format, sampleTiming: &timing,
                                                               sampleBufferOut: &frame) == noErr, let frame else { return }
                if let attachments = CMSampleBufferGetSampleAttachmentsArray(frame, createIfNecessary: true) {
                    let values = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
                    CFDictionarySetValue(values, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                                         Unmanaged.passUnretained(kCFBooleanTrue!).toOpaque())
                }
                output.withLock { $0 = RenderSample(buffer: frame) }
            }
            guard status == noErr, let frame = output.withLock({ $0 }) else { throw MacError.invalidResponse }
            return frame
        }
    }

    // AVKit's synchronous playback queries can read this without entering the main actor.
    private nonisolated let playback = Mutex(PiPPlaybackState())

    init(client: MacClient, simulatorID: String, isDesktopMode: Bool = false,
         peer: (any SimulatorVideoPeer)? = nil, sessionInput: SimulatorSessionInput? = nil,
         usesOverlayViewport: Bool = false) {
        self.usesOverlayViewport = usesOverlayViewport
        self.transport = SimulatorTransport(simulatorID: simulatorID, client: client, peer: peer)
        self.sessionInput = sessionInput ?? SimulatorSessionInput(desktop: isDesktopMode, legacy: peer == nil)
        self.client = client
        self.simulatorID = simulatorID
        self.isDesktopMode = isDesktopMode
        super.init()
        transport.onChange = { [weak self] in self?.transportChanged($0) }
        transport.onSourceFPS = { [weak self] in self?.display.metrics.reportSource(captureFPS: $0, encodeFPS: $1) }
        transport.onAcknowledgement = { [weak self] in
            self?.display.metrics.acknowledged(opId: $0, hostReceived: $1, hostSent: $2)
        }
        peer?.onVideoReceived = { [weak self] generation in
            guard let self, transport.state.isRTC, transport.generation == generation else { return }
            display.metrics.record(.receive)
        }
        peer?.onVideoDecoded = { [weak self] generation, sample in
            guard let self, transport.state.isRTC, transport.generation == generation,
                  let image = CMSampleBufferGetImageBuffer(sample) else { return }
            transport.receivedFrame(generation: generation)
            display.metrics.record(.decode)
            guard !playback.withLock({ $0.paused }) else { return }
            let size = CGSize(width: CVPixelBufferGetWidth(image), height: CVPixelBufferGetHeight(image))
            if surface.videoSize != size {
                surface.videoSize = size
                videoAspect = size.width / size.height
            }
            display.submitDecoded(sample, pip: keepsStreamInBackground)
        }
        display.onDisplay = { [weak self] in self?.didEnqueue($0) }
        display.onFailure = { [weak self] in
            guard let self else { return }
            if transport.state == .l3 { flushDecoder() }
            else { transport.failed(SimulatorRTCError.transportFailed) }
        }
        display.beforeSample = { [weak self] in
            guard let self else { return }
            let received = receivedL3.withLock { count in
                defer { count = 0 }
                return count
            }
            display.metrics.record(.receive, count: received)
        }
        display.onMetrics = { [weak self] in self?.metrics = $0 }
    }

    deinit {
        videoTask?.cancel()
        inputTask?.cancel()
        pipStartTimeout?.cancel()
    }

    func start() {
        guard !started else { return }
        // Legacy callers may explicitly start a stopped inline decoder again.
        // Never revive a failed, revoked or previously negotiated RTC transport.
        if canRestartLegacyStream {
            transport = SimulatorTransport(simulatorID: simulatorID, client: client, peer: nil)
            transport.onChange = { [weak self] in self?.transportChanged($0) }
            canRestartLegacyStream = false
        }
        guard transport.state != .closed else { return }
        started = true
        let clock = CMClockGetHostTimeClock()
        var timebase: CMTimebase?
        guard CMTimebaseCreateWithSourceClock(allocator: kCFAllocatorDefault, sourceClock: clock,
                                               timebaseOut: &timebase) == noErr, let timebase,
              CMTimebaseSetTime(timebase, time: CMClockGetTime(clock)) == noErr,
              CMTimebaseSetRate(timebase, rate: 1) == noErr else {
            onFatalError?("无法启动原生画面时钟")
            return
        }
        displayLayer.controlTimebase = timebase
        // The chat overlay already has its own in-app PiP and zoom gestures.
        if !usesOverlayViewport, AVPictureInPictureController.isPictureInPictureSupported() {
            let source = AVPictureInPictureController.ContentSource(sampleBufferDisplayLayer: displayLayer,
                                                                    playbackDelegate: self)
            let controller = AVPictureInPictureController(contentSource: source)
            playback.withLock { $0.controller = ObjectIdentifier(controller) }
            controller.delegate = self
            controller.requiresLinearPlayback = true
            pipController = controller
            pipObservation = controller.observe(\.isPictureInPicturePossible, options: [.initial, .new]) { [weak self] _, _ in
                Task { @MainActor in
                    guard let self else { return }
                    self.isPiPPossible = self.pipController?.isPictureInPicturePossible == true
                }
            }
        }
        display.start()
        transport.start(preferredFPS: min(120, UIScreen.main.maximumFramesPerSecond))
    }

    func prepareWebHandoff(_ ready: @escaping () -> Void) {
        guard started, transport.state != .closed else { return }
        if transport.state == .l3 { ready(); return }
        webHandoff = ready
        transport.requestL3()
    }

    private func transportChanged(_ state: SimulatorTransportState) {
        switch state {
        case .closed:
            stop()
            onFatalError?(isDesktopMode ? "Mac 窗口画面已断开，请重新打开预览。" : "模拟器画面已断开，请重新打开预览。")
        case .switching, .negotiating:
            videoTask?.cancel()
            videoTask = nil
            freezeInput()
            flushDecoder()
        case .l1, .l2, .l3:
            sessionInput.generation = transport.generation
            if state == .l3 {
                if let ready = webHandoff {
                    webHandoff = nil
                    ready()
                    return
                }
                startL3()
            }
            if let release = sessionInput.release {
                sessionInput.release = nil
                dispatchInput(release)
            }
        }
    }

    private func startL3() {
        guard videoTask == nil else { return }
        videoTask = Task.detached(priority: .userInitiated) { [weak self, client, simulatorID, isDesktopMode] in
            do {
                let stream = try await client.openSimulatorStream(simulatorID: simulatorID, codec: "h264", preservingHTTPStatus: true)
                defer { stream.cancel() }
                try Task.checkCancellation()
                guard ["application/octet-stream", "video/h264"].contains(stream.contentType.lowercased()) else {
                    throw MacError.invalidResponse
                }
                var parser = AVCCRecordParser()
                var builder = AVCCSampleBufferBuilder()
                var desktopDecoder: DesktopDecoder?
                var previousRevision: Int?
                var consecutiveErrors = 0
                var enqueuedSample = false
                for try await chunk in stream.chunks {
                    try Task.checkCancellation()
                    for record in try parser.append(chunk) {
                        try Task.checkCancellation()
                        guard let self else { return }
                        if !record.isConfig { self.receivedL3.withLock { $0 += 1 } }
                        do {
                            // A paused player or a decoder waiting for IDR does not need
                            // a main-actor hop or a sample buffer for each delta frame.
                            guard let revision = self.playback.withLock({ state in
                                state.paused && !record.isConfig ? nil : state.decodeRevision
                            }) else { continue }
                            // Count a sample as successful once the renderer has had a chance to decode it.
                            if enqueuedSample && previousRevision == revision { consecutiveErrors = 0 }
                            enqueuedSample = false
                            if previousRevision != revision {
                                builder.reset()
                                previousRevision = revision
                            }
                            if builder.awaitingKeyframe && !record.isConfig && !record.isKeyframe { continue }
                            let sample = try builder.sampleBuffer(for: record)
                            if record.isConfig {
                                await self.applyConfiguration(record)
                            } else if let sample {
                                if isDesktopMode, record.isKeyframe, let format = builder.formatDescription,
                                   desktopDecoder?.format !== format {
                                    desktopDecoder = DesktopDecoder(format: format)
                                }
                                let frame = try desktopDecoder?.decode(sample) ?? RenderSample(buffer: sample)
                                enqueuedSample = try await self.enqueue(frame, revision: revision)
                            }
                        } catch {
                            enqueuedSample = false
                            desktopDecoder = nil
                            builder.reset()
                            await self.flushDecoder()
                            consecutiveErrors += 1
                            if consecutiveErrors >= 5 { throw error }
                        }
                    }
                }
                try parser.finish()
                throw MacError.disconnected
            } catch {
                guard !Task.isCancelled, let self else { return }
                await self.reportStreamFailure(error)
            }
        }
    }

    func stop() {
        guard started else { return }
        started = false
        canRestartLegacyStream = transport.state == .l3 && transport.generation == 0
        transport.onChange = nil
        transport.close()
        webHandoff = nil
        videoTask?.cancel()
        videoTask = nil
        freezeInput()
        display.clear()
        receivedL3.withLock { $0 = 0 }
        metrics = nil
        playback.withLock { $0 = PiPPlaybackState() }
        pipController?.invalidatePlaybackState()
        pipObservation = nil
        pipController?.delegate = nil
        pipController?.stopPictureInPicture()
        pipController = nil
        releasePiPAudio()
        isPiPActive = false
        clearPiPStart()
        isPiPPossible = false
        needsFlush = false
        hasFrame = false
        latestDesktopFrame = nil
        surface.videoSize = .zero
    }

    func togglePiP() {
        guard let pipController, !hasPendingPiPStart else { return }
        if isPiPActive {
            pipController.stopPictureInPicture()
        } else if isPiPPossible && hasFrame {
            do {
                try preparePiPAudio()
                inputError = nil
                beginPiPStart()
                pipController.startPictureInPicture()
            } catch {
                releasePiPAudio()
                inputError = "无法启动画中画：\(error.localizedDescription)"
            }
        }
    }

    func prepareForBackground() {
        guard !keepsStreamInBackground, !isRestoringFromPiP, inlineVisible, hasFrame,
              pipController?.isPictureInPicturePossible == true else { return }
        // AVKit may report willStart after the scene has already changed.
        beginPiPStart()
    }

    func finishPiPRestore() { playback.withLock { $0.restoring = false } }

    func setInlineVisible(_ visible: Bool) {
        guard inlineVisible != visible else { return }
        inlineVisible = visible
        updateSurfaceHost()
        updateAutomaticPiP()
    }

    func attachSurface(to host: UIView, inline: Bool) {
        if inline { inlineHost = host } else { parkingHost = host }
        updateSurfaceHost()
    }

    func detachSurface(from host: UIView) {
        if inlineHost === host { inlineHost = nil }
        if parkingHost === host { parkingHost = nil }
        updateSurfaceHost()
    }

    private func updateSurfaceHost() {
        let host = (inlineVisible ? inlineHost : nil) ?? parkingHost
        guard surface.superview !== host else { return }
        surface.removeFromSuperview()
        if let host {
            host.addSubview(surface)
            surface.frame = host.bounds
            surface.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        }
    }

    fileprivate func setViewport(scale: CGFloat, offset: CGSize) {
        let zoom = min(4, max(1, scale))
        let pan = isDesktopMode ? surface.clampedOffset(offset, scale: zoom) : .zero
        if self.scale != zoom { self.scale = zoom }
        if self.offset != pan { self.offset = pan }
        if isDesktopMode { surface.setNeedsLayout() }
    }

    func resetZoom() {
        setViewport(scale: 1, offset: .zero)
    }

    func sendText(_ text: String) {
        sendInput(["type": .string("text"), "text": .string(text)])
    }

    func sendKey(_ key: String, modifiers: [String] = []) {
        sendInput(["type": .string("key"), "key": .string(key), "modifiers": .array(modifiers.map(JSONValue.string))])
    }

    func sendRightClick(at point: CGPoint? = nil) {
        let position = (point ?? cursorPosition).normalizedVideoPoint
        sendInput(["type": .string("rightClick"), "x": .number(Double(position.x)), "y": .number(Double(position.y))])
    }

    func sendScroll(at point: CGPoint? = nil, dx: Double, dy: Double) {
        let position = (point ?? cursorPosition).normalizedVideoPoint
        sendInput(["type": .string("scroll"), "x": .number(Double(position.x)), "y": .number(Double(position.y)),
                   "dx": .number(dx), "dy": .number(dy)])
    }

    func captureCurrentFrameImage() -> UIImage? {
        guard hasFrame else { return nil }
        // Capture the full decoded window, independent of inline zoom, letterboxing and the local cursor.
        if let buffer = latestDesktopFrame {
            let image = CIImage(cvPixelBuffer: buffer)
            if let frame = snapshotContext.createCGImage(image, from: image.extent) {
                return UIImage(cgImage: frame)
            }
        }
        return surface.snapshot()
    }

    private func freezeInput() {
        inputTask?.cancel()
        inputTask = nil
        sessionInput.freeze()
        if let last = pendingInput.last(where: { $0.kind == .end || $0.kind == .cancel }),
           sessionInput.release == nil { sessionInput.release = last }
        pendingInput.removeAll()
    }

    @discardableResult func sendInput(_ event: [String: JSONValue]) -> Bool {
        guard transport.state.acceptsInput, let kind = SimulatorInputKind.validate(event, desktop: isDesktopMode) else { return false }
        var event = event
        let last = pendingInput.last
        let mergeScroll = kind == .scroll && last?.kind == .scroll
            && last?.event["x"] == event["x"] && last?.event["y"] == event["y"]
        let replace = mergeScroll || (kind.channel == .realtime && last?.kind == kind)
        if !replace, pendingInput.count >= (kind == .end || kind == .cancel ? 64 : 63) {
            inputError = isDesktopMode ? "Mac 窗口操作积压，请稍后重试。" : "模拟器操作积压，请稍后重试。"
            return false
        }
        if mergeScroll {
            for axis in ["dx", "dy"] {
                let delta = (last?.event[axis]?.number ?? 0) + (event[axis]?.number ?? 0)
                event[axis] = .number(min(4000, max(-4000, delta)))
            }
        }
        guard let packet = sessionInput.sequencer.make(event) else { return false }
        if replace { pendingInput.removeLast() }
        return dispatchInput(packet)
    }

    @discardableResult private func dispatchInput(_ packet: SimulatorInputPacket) -> Bool {
        if transport.state.isRTC {
            do {
                display.metrics.sent(opId: packet.opId)
                try transport.send(packet, generation: sessionInput.generation)
                inputError = nil
                return true
            } catch {
                if packet.kind == .end || packet.kind == .cancel { sessionInput.release = packet }
                transport.failed(error)
                return false
            }
        }
        guard transport.state == .l3 else { return false }
        pendingInput.append(packet)
        guard inputTask == nil else { return true }
        inputTask = Task { [weak self] in
            while !Task.isCancelled, let self, transport.state == .l3, !pendingInput.isEmpty {
                let packets = Array(pendingInput.prefix(32))
                pendingInput.removeFirst(packets.count)
                let events = packets.map(sessionInput.payload)
                for packet in packets { display.metrics.sent(opId: packet.opId) }
                do {
                    var request: [String: JSONValue] = ["simulatorID": .string(simulatorID),
                        "requestId": .string(UUID().uuidString), "events": .array(events)]
                    if sessionInput.generation > 0 { request["generation"] = .number(Double(sessionInput.generation)) }
                    _ = try await client.mobileFeature(.simulatorInput, input: .object(request))
                    guard !Task.isCancelled else { return }
                    for packet in packets { display.metrics.acknowledged(opId: packet.opId) }
                    inputError = nil
                } catch {
                    guard !Task.isCancelled else { return }
                    if SimulatorRTCError.isTerminal(error) { transport.close(); return }
                    inputError = isDesktopMode ? "Mac 窗口操作未送达。" : "模拟器操作未送达。"
                }
            }
            if !Task.isCancelled { self?.inputTask = nil }
        }
        return true
    }

    private func applyConfiguration(_ record: AVCCVideoRecord) {
        guard !Task.isCancelled else { return }
        // A repeated avcC also signals recovery after a Mac-side drop.
        flushDecoder()
        if record.width > 0, record.height > 0 {
            videoAspect = CGFloat(record.width) / CGFloat(record.height)
        }
        let size = CGSize(width: CGFloat(record.width), height: CGFloat(record.height))
        if surface.videoSize != size { latestDesktopFrame = nil }
        surface.videoSize = size
    }

    private func enqueue(_ sample: RenderSample, revision: Int) throws -> Bool {
        guard !Task.isCancelled, playback.withLock({ !$0.paused && revision == $0.decodeRevision }) else { return false }
        if CMSampleBufferGetImageBuffer(sample.buffer) != nil {
            display.metrics.record(.decode)
            display.submitDecoded(sample.buffer, pip: keepsStreamInBackground)
            return true
        }
        let renderer = displayLayer.sampleBufferRenderer
        if renderer.requiresFlushToResumeDecoding || renderer.status == .failed { throw MacError.invalidResponse }
        guard renderer.isReadyForMoreMediaData else {
            // Dropping a compressed frame invalidates subsequent deltas until the next IDR.
            playback.withLock { $0.decodeRevision += 1 }
            needsFlush = true
            return false
        }
        if needsFlush {
            // The builder waited for an IDR after the render queue backed up.
            renderer.flush()
            needsFlush = false
        }
        renderer.enqueue(sample.buffer)
        didEnqueue(sample.buffer)
        return true
    }

    private func didEnqueue(_ sample: CMSampleBuffer) {
        guard started, transport.state.acceptsInput else { return }
        if isDesktopMode { latestDesktopFrame = CMSampleBufferGetImageBuffer(sample) }
        if !hasFrame {
            hasFrame = true
            playback.withLock { $0.hasFrame = true }
            updateAutomaticPiP()
            pipController?.invalidatePlaybackState()
        }
    }

    private func flushDecoder() {
        guard !Task.isCancelled else { return }
        display.dropPending()
        displayLayer.sampleBufferRenderer.flush()
        playback.withLock { $0.decodeRevision += 1 }
        needsFlush = false
    }

    private func reportStreamFailure(_ error: any Error) {
        guard !Task.isCancelled, transport.state == .l3 else { return }
        transport.failed(error)
    }

    private func setPaused(_ value: Bool) {
        let changed = playback.withLock { state in
            guard state.paused != value else { return false }
            state.paused = value
            return true
        }
        guard changed else { return }
        flushDecoder()
        pipController?.invalidatePlaybackState()
    }

    private func beginPiPStart() {
        guard pipStartTimeout == nil else { return }
        isPiPStarting = true
        pipStartTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            guard let self else { return }
            isPiPActive = pipController?.isPictureInPictureActive == true
            clearPiPStart()
            onPiPLifecycleChange?()
        }
    }

    private func clearPiPStart() {
        pipStartTimeout?.cancel()
        pipStartTimeout = nil
        playback.withLock { $0.startPending = false }
        isPiPStarting = false
    }

    private func updateAutomaticPiP() {
        guard let pipController else { return }
        let canStartInline = inlineVisible && hasFrame
        pipController.canStartPictureInPictureAutomaticallyFromInline = canStartInline
        if canStartInline { try? preparePiPAudio() }
    }

    private func preparePiPAudio() throws {
        guard previousAudio == nil else { return }
        let audio = AVAudioSession.sharedInstance()
        previousAudio = (audio.category, audio.mode, audio.categoryOptions)
        do {
            try audio.setCategory(.playback, mode: .default, options: .mixWithOthers)
            try audio.setActive(true)
        } catch {
            releasePiPAudio()
            throw error
        }
    }

    private func releasePiPAudio() {
        guard let previousAudio else { return }
        self.previousAudio = nil
        let audio = AVAudioSession.sharedInstance()
        guard audio.category == .playback, audio.mode == .default, audio.categoryOptions == .mixWithOthers else { return }
        try? audio.setActive(false, options: .notifyOthersOnDeactivation)
        try? audio.setCategory(previousAudio.0, mode: previousAudio.1, options: previousAudio.2)
    }

    private nonisolated func ownsPiP(_ id: ObjectIdentifier) -> Bool { playback.withLock { $0.controller == id } }
}

extension NativeSimulatorPlayer: AVPictureInPictureControllerDelegate, AVPictureInPictureSampleBufferPlaybackDelegate {
    nonisolated func pictureInPictureControllerWillStartPictureInPicture(_ controller: AVPictureInPictureController) {
        let id = ObjectIdentifier(controller)
        playback.withLock { state in
            if state.controller == id { state.startPending = true }
        }
        Task { @MainActor [weak self] in
            guard let self, ownsPiP(id), playback.withLock({ $0.startPending }) else { return }
            beginPiPStart()
        }
    }

    nonisolated func pictureInPictureControllerDidStartPictureInPicture(_ controller: AVPictureInPictureController) {
        let id = ObjectIdentifier(controller)
        Task { @MainActor [weak self] in
            guard let self, ownsPiP(id) else { return }
            isPiPActive = true
            clearPiPStart()
        }
    }

    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController,
                                                failedToStartPictureInPictureWithError error: any Error) {
        let id = ObjectIdentifier(controller)
        let message = error.localizedDescription
        Task { @MainActor [weak self] in
            guard let self, ownsPiP(id) else { return }
            clearPiPStart()
            inputError = "无法启动画中画：\(message)"
            onPiPLifecycleChange?()
        }
    }

    nonisolated func pictureInPictureControllerDidStopPictureInPicture(_ controller: AVPictureInPictureController) {
        let id = ObjectIdentifier(controller)
        Task { @MainActor [weak self] in
            guard let self, ownsPiP(id) else { return }
            setPaused(false)
            isPiPActive = false
            clearPiPStart()
            onPiPLifecycleChange?()
        }
    }

    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController,
                                                restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping @Sendable (Bool) -> Void) {
        let id = ObjectIdentifier(controller)
        let shouldRestore = playback.withLock { state in
            guard state.controller == id else { return false }
            state.restoring = true
            return true
        }
        guard shouldRestore else { completionHandler(false); return }
        Task { @MainActor [weak self] in
            guard let self, ownsPiP(id), let onPiPRestore else { completionHandler(false); return }
            onPiPRestore(completionHandler)
        }
    }

    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController, setPlaying playing: Bool) {
        let id = ObjectIdentifier(controller)
        Task { @MainActor [weak self] in
            guard let self, ownsPiP(id) else { return }
            setPaused(!playing)
        }
    }
    nonisolated func pictureInPictureControllerTimeRangeForPlayback(_ controller: AVPictureInPictureController) -> CMTimeRange {
        playback.withLock { $0.hasFrame } ? CMTimeRange(start: .negativeInfinity, duration: .positiveInfinity) : .invalid
    }
    nonisolated func pictureInPictureControllerIsPlaybackPaused(_ controller: AVPictureInPictureController) -> Bool {
        playback.withLock { $0.paused }
    }
    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController,
                                                 didTransitionToRenderSize newRenderSize: CMVideoDimensions) {}
    nonisolated func pictureInPictureController(_ controller: AVPictureInPictureController, skipByInterval interval: CMTime,
                                                 completion: @escaping () -> Void) { completion() }
}

struct NativeSimulatorPlayerView: UIViewRepresentable {
    let player: NativeSimulatorPlayer
    var isInline = true

    func makeUIView(context: Context) -> Host {
        let view = Host()
        updateUIView(view, context: context)
        return view
    }

    func updateUIView(_ view: Host, context: Context) {
        guard view.player !== player || view.isInline != isInline else { return }
        view.player?.detachSurface(from: view)
        view.player = player
        view.isInline = isInline
        player.attachSurface(to: view, inline: isInline)
    }

    static func dismantleUIView(_ view: Host, coordinator: ()) {
        view.player?.detachSurface(from: view)
    }

    final class Host: UIView {
        weak var player: NativeSimulatorPlayer?
        var isInline = true
    }

    final class Surface: UIView, UIGestureRecognizerDelegate {
        let displayLayer: AVSampleBufferDisplayLayer
        var onInput: (([String: JSONValue]) -> Bool)?
        private weak var player: NativeSimulatorPlayer?
        private let isDesktopMode: Bool
        var videoSize = CGSize.zero {
            didSet { if isDesktopMode, videoSize != oldValue { setNeedsLayout() } }
        }
        private weak var touch: UITouch?

        var pointerMode: LiveScreenPointerMode = .direct {
            didSet {
                guard pointerMode != oldValue else { return }
                endDrag(cancelled: true)
                // Drop pending taps and translations from the previous mode.
                for gesture in gestureRecognizers ?? [] where gesture.isEnabled {
                    gesture.isEnabled = false
                    gesture.isEnabled = true
                }
                longPress.isEnabled = pointerMode == .direct
                twoFingerTap.isEnabled = pointerMode == .trackpad
                setNeedsLayout()
            }
        }
        private lazy var cursorLayer = CAShapeLayer()
        private lazy var pinch = UIPinchGestureRecognizer(target: self, action: #selector(handlePinch))
        private lazy var twoFingerPan = UIPanGestureRecognizer(target: self, action: #selector(handleTwoFingerPan))
        private lazy var longPress = UILongPressGestureRecognizer(target: self, action: #selector(handleRightClick))
        private lazy var twoFingerTap = UITapGestureRecognizer(target: self, action: #selector(handleRightClick))
        private var dragPoint: CGPoint?
        private var scrollPoint: CGPoint?
        private var lastHoverTime: CFTimeInterval = 0

        init(displayLayer: AVSampleBufferDisplayLayer, desktopPlayer: NativeSimulatorPlayer? = nil) {
            self.displayLayer = displayLayer
            player = desktopPlayer
            isDesktopMode = desktopPlayer != nil
            super.init(frame: .zero)
            backgroundColor = .black
            isMultipleTouchEnabled = isDesktopMode
            layer.addSublayer(displayLayer)
            if isDesktopMode { installDesktopControls() }
        }

        required init?(coder: NSCoder) { nil }

        override func willMove(toSuperview newSuperview: UIView?) {
            if newSuperview == nil {
                endDrag(cancelled: true)
                if let touch { send("cancel", touch); self.touch = nil }
            }
            super.willMove(toSuperview: newSuperview)
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard isDesktopMode || displayLayer.frame != bounds else { return }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            defer { CATransaction.commit() }
            guard isDesktopMode, let player else {
                displayLayer.frame = bounds
                return
            }
            // The PiP parking host is 1x1. Preserve the inline viewport and cursor while parked.
            let isInline = bounds.width > 1 && bounds.height > 1
            if isInline, videoSize != .zero {
                let pan = clampedOffset(player.panOffset, scale: player.zoomScale)
                if pan != player.panOffset { player.panOffset = pan }
            }
            let rect = videoBounds
            let frame = rect ?? bounds
            if displayLayer.frame != frame { displayLayer.frame = frame }
            cursorLayer.isHidden = !isInline || pointerMode != .trackpad || rect == nil
            if let rect, !cursorLayer.isHidden {
                let point = visibleCursor(player.cursorPosition, in: rect)
                if point != player.cursorPosition { player.cursorPosition = point }
                cursorLayer.contentsScale = traitCollection.displayScale
                cursorLayer.position = CGPoint(x: rect.minX + point.x * rect.width, y: rect.minY + point.y * rect.height)
            }
        }

        private var fittedBounds: CGRect? {
            guard videoSize.width > 0, videoSize.height > 0, bounds.width > 0, bounds.height > 0 else { return nil }
            return AVMakeRect(aspectRatio: videoSize, insideRect: bounds)
        }

        fileprivate func clampedOffset(_ offset: CGSize, scale: CGFloat) -> CGSize {
            guard scale > 1, let rect = fittedBounds else { return .zero }
            let x = max(0, (rect.width * scale - bounds.width) / 2)
            let y = max(0, (rect.height * scale - bounds.height) / 2)
            return CGSize(width: min(x, max(-x, offset.width)), height: min(y, max(-y, offset.height)))
        }

        // Rendering, hit-testing and the local cursor share the same uncut video rectangle.
        private var videoBounds: CGRect? {
            guard let rect = fittedBounds else { return nil }
            guard isDesktopMode, let player else { return rect }
            let extra = (player.zoomScale - 1) / 2
            let pan = clampedOffset(player.panOffset, scale: player.zoomScale)
            return rect.insetBy(dx: -rect.width * extra, dy: -rect.height * extra)
                .offsetBy(dx: pan.width, dy: pan.height)
        }

        fileprivate func snapshot() -> UIImage? {
            layoutIfNeeded()
            guard window != nil, displayLayer.isReadyForDisplay, bounds.width > 1, bounds.height > 1, let rect = videoBounds,
                  bounds.contains(rect) else { return nil }
            let hideCursor = isDesktopMode && !cursorLayer.isHidden
            if hideCursor { cursorLayer.isHidden = true }
            defer { if hideCursor { cursorLayer.isHidden = false } }
            var captured = false
            let image = UIGraphicsImageRenderer(bounds: rect).image { _ in
                captured = drawHierarchy(in: bounds, afterScreenUpdates: false)
            }
            return captured ? image : nil
        }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
            guard !isDesktopMode, touch == nil, let first = touches.first, let rect = videoBounds,
                  rect.contains(first.location(in: self)) else { return }
            if send("begin", first) { touch = first }
        }

        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
            if let touch, touches.contains(touch) { send("move", touch) }
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
            if let touch, touches.contains(touch) { send("end", touch); self.touch = nil }
        }

        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
            if let touch, touches.contains(touch) { send("cancel", touch); self.touch = nil }
        }

        @discardableResult private func send(_ type: String, _ touch: UITouch) -> Bool {
            guard let rect = videoBounds else {
                if type == "cancel" || type == "end" { return onInput?(["type": "cancel"]) ?? false }
                return false
            }
            let point = touch.location(in: self)
            let x = Double(min(1, max(0, (point.x - rect.minX) / rect.width)))
            let y = Double(min(1, max(0, (point.y - rect.minY) / rect.height)))
            return onInput?(["type": .string(type), "x": .number(x), "y": .number(y)]) ?? false
        }

        // MARK: - Desktop interaction

        private func installDesktopControls() {
            clipsToBounds = true
            let circle = CGRect(x: 0, y: 0, width: 18, height: 18)
            let ring = UIBezierPath(ovalIn: circle)
            ring.append(UIBezierPath(ovalIn: circle.insetBy(dx: 3, dy: 3)))
            ring.append(UIBezierPath(ovalIn: circle.insetBy(dx: 7, dy: 7)))
            cursorLayer.bounds = circle
            cursorLayer.path = ring.cgPath
            cursorLayer.fillRule = .evenOdd
            cursorLayer.fillColor = UIColor.white.cgColor
            cursorLayer.strokeColor = UIColor.black.cgColor
            cursorLayer.lineWidth = 1.25
            cursorLayer.isHidden = true
            layer.addSublayer(cursorLayer)

            let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap))
            let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleTap))
            doubleTap.numberOfTapsRequired = 2
            tap.require(toFail: doubleTap)
            let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePointerPan))
            pan.maximumNumberOfTouches = 1
            longPress.minimumPressDuration = 0.45
            twoFingerTap.numberOfTouchesRequired = 2
            twoFingerTap.isEnabled = false
            twoFingerPan.minimumNumberOfTouches = 2
            twoFingerPan.maximumNumberOfTouches = 2
            pinch.delegate = self
            pinch.isEnabled = player?.usesOverlayViewport != true
            for gesture in [tap, doubleTap, pan, longPress, twoFingerTap, twoFingerPan, pinch] {
                addGestureRecognizer(gesture)
            }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            gestureRecognizer === pinch && otherGestureRecognizer === twoFingerPan
        }

        @objc private func handlePinch(_ gesture: UIPinchGestureRecognizer) {
            guard let player, videoBounds != nil, gesture.state == .began || gesture.state == .changed else { return }
            scrollPoint = nil
            let scale = min(4, max(1, player.zoomScale * gesture.scale))
            gesture.scale = 1
            // Keep the video point under the pinch centroid stationary as the scale changes.
            let ratio = scale / player.zoomScale
            let anchor = gesture.location(in: self)
            let offset = CGSize(width: player.panOffset.width * ratio + (anchor.x - bounds.midX) * (1 - ratio),
                                height: player.panOffset.height * ratio + (anchor.y - bounds.midY) * (1 - ratio))
            player.setViewport(scale: scale, offset: offset)
        }

        @objc private func handleTwoFingerPan(_ gesture: UIPanGestureRecognizer) {
            guard let player, let rect = videoBounds, gesture.state != .cancelled, gesture.state != .failed else { return }
            let delta = gesture.translation(in: self)
            gesture.setTranslation(.zero, in: self)
            if player.zoomScale > 1.02 {
                scrollPoint = nil
                player.panOffset = CGSize(width: player.panOffset.width + delta.x, height: player.panOffset.height + delta.y)
            } else if pinch.state != .began, pinch.state != .changed {
                // Keep scrolling the original target even when fingers cross a pane boundary.
                if gesture.state == .began {
                    scrollPoint = pointerMode == .trackpad ? player.cursorPosition : normalized(gesture.location(in: self), in: rect)
                }
                if let scrollPoint, delta != .zero {
                    player.sendScroll(at: scrollPoint, dx: Double(delta.x), dy: Double(delta.y))
                }
            }
        }

        private func normalized(_ point: CGPoint, in rect: CGRect) -> CGPoint {
            CGPoint(x: (point.x - rect.minX) / rect.width, y: (point.y - rect.minY) / rect.height).normalizedVideoPoint
        }

        // Panning a magnified window can move the old cursor outside the viewport.
        // Keep the visible indicator and the remote click target at the same point.
        private func visibleCursor(_ point: CGPoint, in rect: CGRect) -> CGPoint {
            let lower = normalized(CGPoint(x: bounds.minX, y: bounds.minY), in: rect)
            let upper = normalized(CGPoint(x: bounds.maxX, y: bounds.maxY), in: rect)
            return CGPoint(x: min(upper.x, max(lower.x, point.x)), y: min(upper.y, max(lower.y, point.y)))
        }

        private func clickPosition(_ gesture: UIGestureRecognizer) -> CGPoint? {
            guard let player, let rect = videoBounds else { return nil }
            if pointerMode == .trackpad { return player.cursorPosition }
            let point = gesture.location(in: self)
            guard rect.contains(point) else { return nil }
            player.cursorPosition = normalized(point, in: rect)
            return player.cursorPosition
        }

        @objc private func handleTap(_ gesture: UITapGestureRecognizer) {
            guard let point = clickPosition(gesture) else { return }
            if gesture.numberOfTapsRequired == 2 {
                send("doubleTap", at: point)
            } else if pointerMode == .trackpad {
                send("tap", at: point)
            } else if send("begin", at: point) {
                send("end", at: point)
            }
        }

        @objc private func handleRightClick(_ gesture: UIGestureRecognizer) {
            if gesture === longPress {
                guard gesture.state == .began, gesture.numberOfTouches == 1 else { return }
            }
            guard let point = clickPosition(gesture) else { return }
            Haptics.tap()
            player?.sendRightClick(at: point)
        }

        @objc private func handlePointerPan(_ gesture: UIPanGestureRecognizer) {
            guard let player, let rect = videoBounds, gesture.numberOfTouches <= 1,
                  gesture.state != .cancelled, gesture.state != .failed else {
                endDrag(cancelled: true)
                return
            }
            let delta = gesture.translation(in: self)
            if pointerMode == .trackpad {
                gesture.setTranslation(.zero, in: self)
                let next = CGPoint(x: player.cursorPosition.x + delta.x / rect.width,
                                   y: player.cursorPosition.y + delta.y / rect.height)
                player.cursorPosition = visibleCursor(next, in: rect)
                let now = CACurrentMediaTime()
                if now - lastHoverTime >= (player.transport.state == .l1 ? 1.0 / 120 : 1.0 / 30) || gesture.state == .ended {
                    lastHoverTime = now
                    send("hover", at: player.cursorPosition)
                }
                return
            }

            // Wait for a drag or a confirmed single tap before sending mouse-down. A pinch,
            // long press or double tap must never send a stray left click.
            let point = gesture.location(in: self)
            if gesture.state == .began {
                let start = CGPoint(x: point.x - delta.x, y: point.y - delta.y)
                guard rect.contains(start), send("begin", at: normalized(start, in: rect)) else { return }
            } else if dragPoint == nil { return }
            player.cursorPosition = normalized(point, in: rect)
            dragPoint = player.cursorPosition
            if gesture.state == .ended { endDrag(cancelled: false) }
            else { send("move", at: player.cursorPosition) }
        }

        private func endDrag(cancelled: Bool) {
            guard let dragPoint else { return }
            send(cancelled ? "cancel" : "end", at: dragPoint)
            self.dragPoint = nil
        }

        @discardableResult private func send(_ type: String, at point: CGPoint) -> Bool {
            onInput?(["type": .string(type), "x": .number(Double(point.x)), "y": .number(Double(point.y))]) ?? false
        }
    }
}

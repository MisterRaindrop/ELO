import AVFoundation
import AVKit
import MoshiCore
import SwiftUI
import Synchronization
import UIKit

@Observable @MainActor
final class NativeSimulatorPlayer: NSObject {
    let displayLayer = AVSampleBufferDisplayLayer()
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
    @ObservationIgnored private var pendingInput: [[String: JSONValue]] = []
    @ObservationIgnored private var needsFlush = false
    @ObservationIgnored private var pipController: AVPictureInPictureController?
    @ObservationIgnored private var pipObservation: NSKeyValueObservation?
    @ObservationIgnored private var pipStartTimeout: Task<Void, Never>?
    @ObservationIgnored private var previousAudio: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
    @ObservationIgnored private var inlineVisible = false
    @ObservationIgnored private weak var inlineHost: UIView?
    @ObservationIgnored private weak var parkingHost: UIView?
    @ObservationIgnored private lazy var surface: NativeSimulatorPlayerView.Surface = {
        let view = NativeSimulatorPlayerView.Surface(displayLayer: displayLayer)
        view.onInput = { [weak self] event in self?.sendInput(event) ?? false }
        return view
    }()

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
    // AVKit's synchronous playback queries can read this without entering the main actor.
    private nonisolated let playback = Mutex(PiPPlaybackState())

    init(client: MacClient, simulatorID: String) {
        self.client = client
        self.simulatorID = simulatorID
        super.init()
        displayLayer.videoGravity = .resizeAspect
    }

    deinit {
        videoTask?.cancel()
        inputTask?.cancel()
        pipStartTimeout?.cancel()
    }

    func start() {
        guard videoTask == nil else { return }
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
        if AVPictureInPictureController.isPictureInPictureSupported() {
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
        videoTask = Task.detached(priority: .userInitiated) { [weak self, client, simulatorID] in
            do {
                let stream = try await client.openSimulatorStream(simulatorID: simulatorID, codec: "h264")
                defer { stream.cancel() }
                try Task.checkCancellation()
                guard ["application/octet-stream", "video/h264"].contains(stream.contentType.lowercased()) else {
                    throw MacError.invalidResponse
                }
                var parser = AVCCRecordParser()
                var builder = AVCCSampleBufferBuilder()
                var previousRevision: Int?
                var consecutiveErrors = 0
                var enqueuedSample = false
                for try await chunk in stream.chunks {
                    try Task.checkCancellation()
                    for record in try parser.append(chunk) {
                        try Task.checkCancellation()
                        guard let self else { return }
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
                                enqueuedSample = try await self.enqueue(RenderSample(buffer: sample), revision: revision)
                            }
                        } catch {
                            enqueuedSample = false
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
                await self.reportStreamFailure()
            }
        }
    }

    func stop() {
        videoTask?.cancel()
        videoTask = nil
        inputTask?.cancel()
        inputTask = nil
        pendingInput.removeAll()
        pipObservation = nil
        pipController?.delegate = nil
        pipController?.stopPictureInPicture()
        pipController = nil
        releasePiPAudio()
        isPiPActive = false
        clearPiPStart()
        isPiPPossible = false
        displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
        playback.withLock { $0 = PiPPlaybackState() }
        displayLayer.controlTimebase = nil
        needsFlush = false
        hasFrame = false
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

    @discardableResult func sendInput(_ event: [String: JSONValue]) -> Bool {
        guard videoTask != nil else { return false }
        if event["type"]?.string == "move", pendingInput.last?["type"]?.string == "move" {
            pendingInput[pendingInput.count - 1] = event
        } else {
            // Leave one slot for the end of an already queued gesture.
            let limit = event["type"]?.string == "end" ? 64 : 63
            guard pendingInput.count < limit else {
                inputError = "模拟器操作积压，请稍后重试。"
                return false
            }
            pendingInput.append(event)
        }
        guard inputTask == nil else { return true }
        inputTask = Task { [weak self] in
            while !Task.isCancelled, let self, !pendingInput.isEmpty {
                let events = pendingInput.prefix(32).map(JSONValue.object)
                pendingInput.removeFirst(events.count)
                do {
                    _ = try await client.mobileFeature(.simulatorInput, input: ["simulatorID": .string(simulatorID),
                        "requestId": .string(UUID().uuidString), "events": .array(events)])
                    if !Task.isCancelled { inputError = nil }
                } catch {
                    if !Task.isCancelled { inputError = "模拟器操作未送达。" }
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
        surface.videoSize = CGSize(width: CGFloat(record.width), height: CGFloat(record.height))
    }

    private func enqueue(_ sample: RenderSample, revision: Int) throws -> Bool {
        guard !Task.isCancelled, playback.withLock({ !$0.paused && revision == $0.decodeRevision }) else { return false }
        let renderer = displayLayer.sampleBufferRenderer
        if renderer.requiresFlushToResumeDecoding || renderer.status == .failed { throw MacError.invalidResponse }
        guard renderer.isReadyForMoreMediaData else {
            // A dropped frame invalidates subsequent deltas until the next IDR.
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
        if !hasFrame {
            hasFrame = true
            playback.withLock { $0.hasFrame = true }
            updateAutomaticPiP()
            pipController?.invalidatePlaybackState()
        }
        return true
    }

    private func flushDecoder() {
        guard !Task.isCancelled else { return }
        displayLayer.sampleBufferRenderer.flush()
        playback.withLock { $0.decodeRevision += 1 }
        needsFlush = false
    }

    private func reportStreamFailure() {
        guard !Task.isCancelled else { return }
        onFatalError?("模拟器画面已断开，请重新打开预览。")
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

    final class Surface: UIView {
        let displayLayer: AVSampleBufferDisplayLayer
        var videoSize = CGSize.zero
        var onInput: (([String: JSONValue]) -> Bool)?
        private weak var touch: UITouch?

        init(displayLayer: AVSampleBufferDisplayLayer) {
            self.displayLayer = displayLayer
            super.init(frame: .zero)
            backgroundColor = .black
            isMultipleTouchEnabled = false
            layer.addSublayer(displayLayer)
        }

        required init?(coder: NSCoder) { nil }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard displayLayer.frame != bounds else { return }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            displayLayer.frame = bounds
            CATransaction.commit()
        }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
            guard touch == nil, let first = touches.first, let rect = videoBounds,
                  rect.contains(first.location(in: self)) else { return }
            if send("begin", first) { touch = first }
        }

        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
            if let touch, touches.contains(touch) { send("move", touch) }
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
            if let touch, touches.contains(touch) { send("end", touch); self.touch = nil }
        }

        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) { touchesEnded(touches, with: event) }

        private var videoBounds: CGRect? {
            guard videoSize.width > 0, videoSize.height > 0, bounds.width > 0, bounds.height > 0 else { return nil }
            return AVMakeRect(aspectRatio: videoSize, insideRect: bounds)
        }

        @discardableResult private func send(_ type: String, _ touch: UITouch) -> Bool {
            guard let rect = videoBounds else { return false }
            let point = touch.location(in: self)
            let x = Double(min(1, max(0, (point.x - rect.minX) / rect.width)))
            let y = Double(min(1, max(0, (point.y - rect.minY) / rect.height)))
            return onInput?(["type": .string(type), "x": .number(x), "y": .number(y)]) ?? false
        }
    }
}

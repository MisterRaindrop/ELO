import Accelerate
import AVFoundation
import Foundation
import Observation
import Speech
import Synchronization
import UIKit

/// Accumulates one utterance using monotonic timestamps supplied by the caller.
struct ContinuousVoiceTurnAccumulator: Sendable {
    static let defaultTimeout: TimeInterval = 1.6

    var silenceTimeoutSeconds: TimeInterval
    private(set) var transcript = ""
    private var segmentPrefix = ""
    private var lastChangeAt: TimeInterval?
    private var pausedAt: TimeInterval?

    init(silenceTimeoutSeconds: TimeInterval = Self.defaultTimeout) {
        self.silenceTimeoutSeconds = silenceTimeoutSeconds
    }

    mutating func updatePartial(_ text: String, at now: TimeInterval) {
        guard pausedAt == nil else { return }
        let partial = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let next = segmentPrefix.isEmpty ? partial : partial.isEmpty ? segmentPrefix : segmentPrefix + " " + partial
        guard next != transcript else { return }
        transcript = next
        lastChangeAt = next.isEmpty ? nil : now
    }

    func silenceCountdownProgress(at now: TimeInterval) -> Double {
        guard let lastChangeAt else { return 0 }
        let elapsed = (pausedAt ?? now) - lastChangeAt
        let timeout = silenceTimeoutSeconds.isFinite && silenceTimeoutSeconds > 0
            ? silenceTimeoutSeconds : Self.defaultTimeout
        return min(1, max(0, elapsed / timeout))
    }

    mutating func commitIfSilent(at now: TimeInterval) -> String? {
        guard pausedAt == nil, silenceCountdownProgress(at: now) >= 1 else { return nil }
        return commitNow()
    }

    mutating func commitNow() -> String? {
        let text = transcript
        transcript = ""
        segmentPrefix = ""
        lastChangeAt = nil
        return text.isEmpty ? nil : text
    }

    mutating func pause(at now: TimeInterval) {
        guard pausedAt == nil else { return }
        pausedAt = now
    }

    mutating func resume(at now: TimeInterval) {
        guard let pausedAt else { return }
        if let lastChangeAt { self.lastChangeAt = lastChangeAt + (now - pausedAt) }
        beginRecognitionSegment()
        self.pausedAt = nil
    }

    mutating func beginRecognitionSegment() {
        // A new request's partials contain only the audio fed into that request.
        segmentPrefix = transcript
    }
}

@Observable @MainActor
public final class ContinuousVoiceController {
    public enum State: Equatable, Sendable {
        case idle
        case listening
        case committing
        case paused
        case error(String)
    }

    public private(set) var state: State = .idle
    public private(set) var liveTranscript = ""
    public private(set) var audioLevel: Double = 0
    /// Increases from zero to one as the silence deadline approaches.
    public private(set) var silenceCountdownProgress: Double = 0
    /// True during permission checks, capture, and pauses.
    public private(set) var isActive = false
    public private(set) var inputRouteLabel: String = ""
    public private(set) var isBluetoothRoute: Bool = false
    public private(set) var pausedForPlayback: Bool = false

    public var silenceTimeoutSeconds: TimeInterval {
        get { turn.silenceTimeoutSeconds }
        set { turn.silenceTimeoutSeconds = newValue }
    }

    @ObservationIgnored private var turn: ContinuousVoiceTurnAccumulator
    @ObservationIgnored private var onCommit: (@MainActor (String) -> Void)?
    @ObservationIgnored private var locale = Locale(identifier: "zh_CN")
    @ObservationIgnored private var contextualStrings: [String] = []
    @ObservationIgnored private let capture = CaptureResources()
    @ObservationIgnored private let authorizeCapture: @MainActor () async throws -> Void
    @ObservationIgnored private let startCapture: @MainActor (ContinuousVoiceController) throws -> Void
    @ObservationIgnored private var recognizer: SFSpeechRecognizer?
    @ObservationIgnored private var recognitionID: UUID?
    @ObservationIgnored private var recognitionDeadline: TimeInterval?
    @ObservationIgnored private var captureID: UUID?

    public convenience init(silenceTimeoutSeconds: TimeInterval = 1.6) {
        self.init(silenceTimeoutSeconds: silenceTimeoutSeconds, authorizeCapture: {
            guard await VoiceRecorder.authorize() else { throw VoiceFailure.notAllowed("麦克风") }
            try Task.checkCancellation()
            guard await AppleRecognizer.authorize() else { throw VoiceFailure.notAllowed("语音识别") }
        }, startCapture: { try $0.beginCapture() })
    }

    init(
        silenceTimeoutSeconds: TimeInterval = 1.6,
        authorizeCapture: @escaping @MainActor () async throws -> Void,
        startCapture: @escaping @MainActor (ContinuousVoiceController) throws -> Void
    ) {
        turn = ContinuousVoiceTurnAccumulator(silenceTimeoutSeconds: silenceTimeoutSeconds)
        self.authorizeCapture = authorizeCapture
        self.startCapture = startCapture
        capture.backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { @Sendable [weak self] _ in
            MainActor.assumeIsolated {
                if let self, self.isActive { self.stop() }
            }
        }
        capture.playbackObserver = NotificationCenter.default.addObserver(
            forName: .moshiVoiceSummarySpeakingChanged, object: VoiceSummarySpeaker.shared, queue: .main
        ) { @Sendable [weak self] note in
            guard let speaking = note.userInfo?["speaking"] as? Bool else { return }
            MainActor.assumeIsolated {
                self?.handlePlaybackSpeakingChanged(speaking)
            }
        }
    }

    deinit {
        // Clean up without the isolated-deinit runtime back-deployment on iOS 18.
        let capture = capture
        if Thread.isMainThread {
            MainActor.assumeIsolated { capture.dispose() }
        } else {
            Task { @MainActor in capture.dispose() }
        }
    }

    public func start(
        locale: Locale = Locale(identifier: "zh_CN"),
        contextualStrings: [String] = [],
        onCommit: @escaping @MainActor (String) -> Void
    ) {
        guard !isActive, UIApplication.shared.applicationState != .background else { return }
        self.locale = locale
        self.contextualStrings = Array(contextualStrings.prefix(100))
        self.onCommit = onCommit
        state = .idle
        isActive = true
        authorizeAndCapture()
    }

    public func handlePlaybackSpeakingChanged(_ speaking: Bool) {
        if speaking {
            guard isActive, state == .listening, !pausedForPlayback else { return }
            pausedForPlayback = true
            pauseCapture()
        } else {
            guard isActive, pausedForPlayback else { return }
            pausedForPlayback = false
            if state == .paused, UIApplication.shared.applicationState != .background { resume() }
        }
    }

    public func pause() {
        pausedForPlayback = false
        guard isActive, state != .paused || capture.authorizationTask != nil else { return }
        pauseCapture()
    }

    private func pauseCapture() {
        turn.pause(at: ProcessInfo.processInfo.systemUptime)
        endCapture()
        state = .paused
        audioLevel = 0
        publishTurn()
    }

    public func resume() {
        guard state == .paused, !pausedForPlayback, capture.authorizationTask == nil,
              UIApplication.shared.applicationState != .background else { return }
        authorizeAndCapture()
    }

    public func commitNow() {
        guard state == .listening || state == .paused, let text = turn.commitNow() else { return }
        finishTurn(text)
    }

    public func stop() {
        guard isActive || state != .idle else { return }
        endSession(in: .idle)
    }

    private func authorizeAndCapture() {
        capture.authorizationTask = Task { @MainActor [weak self, authorizeCapture] in
            guard !Task.isCancelled else { return }
            do {
                try await authorizeCapture()
                guard let self, !Task.isCancelled else { return }
                capture.authorizationTask = nil
                guard UIApplication.shared.applicationState != .background else { stop(); return }

                if VoiceSummarySpeaker.shared.isSpeaking {
                    pausedForPlayback = true
                    pauseCapture()
                    return
                }
                try startCapture(self)
                turn.resume(at: ProcessInfo.processInfo.systemUptime)
                state = .listening
            } catch {
                guard !Task.isCancelled else { return }
                self?.endSession(in: .error(error.localizedDescription))
            }
        }
    }

    private func beginCapture() throws {
        guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else {
            throw VoiceFailure.unavailable
        }
        self.recognizer = recognizer

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default,
                                options: [.allowBluetoothHFP, .allowBluetoothA2DP, .defaultToSpeaker])
        try session.setActive(true)
        capture.audioSessionActive = true

        let engine = AVAudioEngine()
        capture.engine = engine
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw VoiceFailure.unavailable }

        beginRecognition(using: recognizer)
        // Use the input's native format even if the route changed after the check above.
        input.installTap(onBus: 0, bufferSize: 1_024, format: nil) { @Sendable [audioFeed = capture.audioFeed] buffer, _ in
            audioFeed.append(buffer)
        }
        capture.hasInputTap = true
        engine.prepare()
        try engine.start()
        observeCapture(engine: engine, session: session)
        refreshAudioRoute()

        capture.refreshTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
                guard let self else { return }
                refresh()
            }
        }
    }

    private func refreshAudioRoute() {
        let input = AVAudioSession.sharedInstance().currentRoute.inputs.first
        let portName = input?.portName ?? ""
        switch input?.portType {
        case .bluetoothHFP, .bluetoothA2DP, .bluetoothLE:
            isBluetoothRoute = true
            inputRouteLabel = portName.isEmpty ? "蓝牙耳机" : portName
        case .headsetMic:
            isBluetoothRoute = false
            inputRouteLabel = portName.isEmpty ? "有线耳机" : portName
        case .builtInMic:
            isBluetoothRoute = false
            inputRouteLabel = "iPhone 麦克风"
        default:
            isBluetoothRoute = false
            inputRouteLabel = portName
        }
    }

    private func observeCapture(engine: AVAudioEngine, session: AVAudioSession) {
        let id = UUID()
        captureID = id
        let center = NotificationCenter.default
        capture.routeObservers = [
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: nil) {
                @Sendable [weak self] _ in
                Task { @MainActor in
                    if let self, self.captureID == id { self.refreshAudioRoute() }
                }
            },
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: nil) {
                @Sendable [weak self] note in
                guard note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue else { return }
                Task { @MainActor in
                    if let self, self.captureID == id { self.pause() }
                }
            },
            center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) {
                @Sendable [weak self] _ in
                Task { @MainActor in
                    guard let self, self.captureID == id, self.capture.engine?.isRunning == false else { return }
                    // Reinstall the tap with the new headset or microphone format.
                    self.pause()
                    self.resume()
                }
            }
        ]
    }

    private func beginRecognition(using recognizer: SFSpeechRecognizer) {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        request.addsPunctuation = VoiceSettings.shared.preferences.punctuation
        request.contextualStrings = contextualStrings

        // Rotate server-backed requests before Apple's one-minute limit.
        recognitionDeadline = request.requiresOnDeviceRecognition ? nil : ProcessInfo.processInfo.systemUptime + 55
        let id = UUID()
        recognitionID = id
        capture.recognitionTask = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal == true
            let failure = error.map { $0 as NSError }
            let noSpeech = failure?.domain == "kAFAssistantErrorDomain" && failure?.code == 1110
            let message = noSpeech ? nil : failure?.localizedDescription
            Task { @MainActor in
                self?.receive(text: text, completed: isFinal || noSpeech, error: message, recognitionID: id)
            }
        }
        capture.audioFeed.setRequest(request)
    }

    private func receive(text: String?, completed: Bool, error: String?, recognitionID: UUID) {
        guard state == .listening, self.recognitionID == recognitionID else { return }
        if let text {
            turn.updatePartial(text, at: ProcessInfo.processInfo.systemUptime)
        }
        if completed {
            finishTurn(turn.commitNow())
        } else if let error {
            endSession(in: .error(error))
        } else {
            publishTurn()
        }
    }

    private func refresh() {
        guard state == .listening else { return }
        let level = capture.audioFeed.level
        if audioLevel != level { audioLevel = level }
        let now = ProcessInfo.processInfo.systemUptime
        if let text = turn.commitIfSilent(at: now) {
            finishTurn(text)
        } else {
            if let recognitionDeadline, now >= recognitionDeadline {
                turn.beginRecognitionSegment()
                endRecognition()
                continueRecognition()
            }
            if !turn.transcript.isEmpty { publishProgress(at: now) }
        }
    }

    private func finishTurn(_ text: String?) {
        let nextState = state
        if nextState == .listening { endRecognition() }
        publishTurn()
        if let text {
            state = .committing
            onCommit?(text)
            guard state == .committing else { return }
            state = nextState
        }
        if nextState == .listening { continueRecognition() }
    }

    private func continueRecognition() {
        guard let recognizer, recognizer.isAvailable else {
            endSession(in: .error(VoiceFailure.unavailable.localizedDescription))
            return
        }
        // Each request's partials are cumulative. Rotate requests while the input tap stays installed.
        beginRecognition(using: recognizer)
    }

    private func publishTurn(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        if liveTranscript != turn.transcript { liveTranscript = turn.transcript }
        publishProgress(at: now)
    }

    private func publishProgress(at now: TimeInterval) {
        let progress = turn.silenceCountdownProgress(at: now)
        if silenceCountdownProgress != progress { silenceCountdownProgress = progress }
    }

    private func endRecognition() {
        recognitionID = nil
        recognitionDeadline = nil
        capture.endRecognition()
    }

    private func endCapture() {
        captureID = nil
        recognitionID = nil
        recognitionDeadline = nil
        capture.stop()
        recognizer = nil
    }

    private func endSession(in state: State) {
        endCapture()
        turn = ContinuousVoiceTurnAccumulator(silenceTimeoutSeconds: silenceTimeoutSeconds)
        onCommit = nil
        contextualStrings.removeAll()
        isActive = false
        audioLevel = 0
        inputRouteLabel = ""
        isBluetoothRoute = false
        pausedForPlayback = false
        publishTurn()
        self.state = state
    }
}

@MainActor
private final class CaptureResources {
    let audioFeed = AudioFeed()
    var engine: AVAudioEngine?
    var hasInputTap = false
    var audioSessionActive = false
    var recognitionTask: SFSpeechRecognitionTask?
    var authorizationTask: Task<Void, Never>?
    var refreshTask: Task<Void, Never>?
    var backgroundObserver: (any NSObjectProtocol)?
    var playbackObserver: (any NSObjectProtocol)?
    var routeObservers: [any NSObjectProtocol] = []

    func endRecognition() {
        audioFeed.endRequest()
        recognitionTask?.cancel()
        recognitionTask = nil
    }

    func stop() {
        authorizationTask?.cancel()
        authorizationTask = nil
        refreshTask?.cancel()
        refreshTask = nil
        for observer in routeObservers { NotificationCenter.default.removeObserver(observer) }
        routeObservers.removeAll()

        if hasInputTap { engine?.inputNode.removeTap(onBus: 0) }
        hasInputTap = false
        engine?.stop()
        engine = nil
        endRecognition()

        if audioSessionActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            audioSessionActive = false
        }
    }

    func dispose() {
        stop()
        if let backgroundObserver { NotificationCenter.default.removeObserver(backgroundObserver) }
        if let playbackObserver { NotificationCenter.default.removeObserver(playbackObserver) }
    }
}

enum ContinuousVoiceMeter {
    static func level(_ buffer: AVAudioPCMBuffer) -> Double {
        guard buffer.frameLength > 0, let samples = buffer.floatChannelData?[0] else { return 0 }
        var rms: Float = 0
        vDSP_rmsqv(samples, vDSP_Stride(buffer.stride), &rms, vDSP_Length(buffer.frameLength))
        return rms.isFinite ? min(1, Double(rms) * 12) : 0
    }
}

/// Serializes access to the current Speech request between the audio tap and the controller.
private final class AudioFeed: Sendable {
    /// The framework's request is configured before publication. The tap and
    /// controller call its audio input methods only while holding the same lock.
    private struct Request: @unchecked Sendable {
        let value: SFSpeechAudioBufferRecognitionRequest
    }

    private struct State {
        var request: Request?
        var level: Double = 0
    }

    private let state = Mutex(State())

    var level: Double { state.withLock { $0.level } }

    func setRequest(_ request: SFSpeechAudioBufferRecognitionRequest) {
        state.withLock { $0.request = Request(value: request) }
    }

    func endRequest() {
        state.withLock {
            $0.request?.value.endAudio()
            $0.request = nil
            $0.level = 0
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        let level = ContinuousVoiceMeter.level(buffer)
        state.withLock {
            guard let request = $0.request else { return }
            $0.level = level
            request.value.append(buffer)
        }
    }
}

@preconcurrency import AVFoundation
import Network
import Observation
import Speech
import SwiftUI
import UIKit
import os
import MoshiCore

private let log = Logger(subsystem: "com.misterraindrop.moshi", category: "voice")

/// Voice settings, kept on this iPhone apart from any Mac's workspace.
@MainActor @Observable final class VoiceSettings {
    static let shared = VoiceSettings()
    private static let key = "voiceInput.preferences"
    var preferences: VoicePreferences { didSet { save() } }
    /// Mirrors the Keychain so views redraw when the key changes.
    private(set) var hasKey = VoiceKey.load() != nil

    private init() {
        preferences = UserDefaults.standard.data(forKey: Self.key).flatMap { try? JSONDecoder().decode(VoicePreferences.self, from: $0) } ?? VoicePreferences()
    }
    private func save() { UserDefaults.standard.set(try? JSONEncoder().encode(preferences), forKey: Self.key) }
    /// UI tests start from the defaults: the keyboard bar, no words, no key.
    static func resetForTesting() {
        UserDefaults.standard.removeObject(forKey: key)
        VoiceKey.remove()
    }

    func setKey(_ value: String?) {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty { VoiceKey.remove() } else { VoiceKey.save(trimmed) }
        hasKey = !trimmed.isEmpty
    }
    func addOnline(seconds: Double) {
        let month = Date().formatted(.iso8601.year().month())
        preferences.onlineSeconds[month, default: 0] += seconds
    }
    var onlineSecondsThisMonth: Double { preferences.onlineSeconds[Date().formatted(.iso8601.year().month())] ?? 0 }
}

/// The Volcano API key, in this iPhone's Keychain only.
enum VoiceKey {
    private static var query: [String: Any] { [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.misterraindrop.moshi.ios.voice", kSecAttrAccount as String: "volcano-api-key"] }
    static func load() -> String? {
        var q = query; q[kSecReturnData as String] = true
        var data: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &data) == errSecSuccess, let data = data as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }
    static func save(_ value: String) {
        let data = Data(value.utf8)
        if SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary) == errSecItemNotFound {
            var add = query; add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(add as CFDictionary, nil)
        }
    }
    static func remove() { SecItemDelete(query as CFDictionary) }
}

/// Whether the phone has a usable path to the internet right now. The terminal watches it too.
@MainActor @Observable final class VoiceNetwork {
    static let shared = VoiceNetwork()
    private(set) var online = true
    private(set) var expensive = false
    /// Goes up when the network comes back or moves to another interface (Wi-Fi to cellular):
    /// connections made over the old path may be dead without knowing it yet.
    private(set) var changes = 0
    @ObservationIgnored private var interface: NWInterface.InterfaceType?
    private let monitor = NWPathMonitor()
    private init() {
        monitor.pathUpdateHandler = { @Sendable path in
            let online = path.status == .satisfied, expensive = path.isExpensive || path.isConstrained
            let interface = [NWInterface.InterfaceType.wifi, .cellular, .wiredEthernet, .other].first { path.usesInterfaceType($0) }
            Task { @MainActor in
                let network = VoiceNetwork.shared
                if online, !network.online || (network.interface != nil && network.interface != interface) { network.changes += 1 }
                if online { network.interface = interface }
                network.online = online; network.expensive = expensive
            }
        }
        monitor.start(queue: DispatchQueue(label: "voice.network"))
    }
}

// MARK: - Recognizers

/// One press's recognition: audio goes in as it is recorded, text comes out as it is heard.
@MainActor protocol SpeechRecognizing: AnyObject {
    var onText: ((VolcanoFrame.Response) -> Void)? { get set }
    var onFailure: ((Error) -> Void)? { get set }
    /// Whether the service has answered anything yet; online hands over when it stays silent.
    var heardBack: Bool { get }
    func start(plan: HotwordPlan) async throws
    func append(_ samples: [Float])
    /// Ends the audio and waits for the last word.
    func finish() async -> String
    func cancel()
}

enum VoiceFailure: LocalizedError {
    case noKey, offlineUnsupported, notAllowed(String), unavailable
    var errorDescription: String? {
        switch self {
        case .noKey: EloL10n.t("Volcano API Key is not configured yet", zh: "还没填火山的 API Key")
        case .offlineUnsupported: EloL10n.t("On-device speech recognition is not supported for this language on this iPhone", zh: "这台手机不支持当前语言的离线语音识别")
        case .notAllowed(let what): EloL10n.t("\(what) permission is disabled. Enable it in Settings → ELO.", zh: "没有\(what)权限，请到 系统设置 → ELO 里打开")
        case .unavailable: EloL10n.t("Speech recognition is currently unavailable", zh: "语音识别暂时不可用")
        }
    }
}

/// Apple's recognizer, kept on the phone so it works without a network.
@MainActor final class AppleRecognizer: SpeechRecognizing {
    var onText: ((VolcanoFrame.Response) -> Void)?
    var onFailure: ((Error) -> Void)?
    private(set) var heardBack = false
    private static var recognitionLocale: Locale {
        EloL10n.override == .system ? .autoupdatingCurrent : EloL10n.currentLanguage.locale
    }
    private var recognizer: SFSpeechRecognizer? { SFSpeechRecognizer(locale: Self.recognitionLocale) }
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var latest = ""
    private var transcript = SegmentedTranscript()
    private var finalWaiter: CheckedContinuation<String, Never>?
    private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
    private let punctuation: Bool

    init(punctuation: Bool) { self.punctuation = punctuation }

    static var supportsOffline: Bool { SFSpeechRecognizer(locale: recognitionLocale)?.supportsOnDeviceRecognition == true }

    // Callbacks from Apple's frameworks below arrive on their own queues, so every one
    // is @Sendable: an inferred main-actor closure traps when called off the main thread.
    nonisolated static func authorize() async -> Bool {
        if SFSpeechRecognizer.authorizationStatus() == .authorized { return true }
        return await withCheckedContinuation { done in SFSpeechRecognizer.requestAuthorization { @Sendable status in done.resume(returning: status == .authorized) } }
    }

    func start(plan: HotwordPlan) async throws {
        guard await Self.authorize() else { throw VoiceFailure.notAllowed(EloL10n.t("Speech Recognition", zh: "语音识别")) }
        guard let recognizer, recognizer.isAvailable else { throw VoiceFailure.unavailable }
        guard recognizer.supportsOnDeviceRecognition else { throw VoiceFailure.offlineUnsupported }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.addsPunctuation = punctuation
        request.taskHint = .dictation
        // Apple's own hint list: the same words Volcano gets as hotwords.
        request.contextualStrings = Array(plan.words.map(\.text).prefix(100))
        self.request = request
        task = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let failed = error.map { $0 as NSError }
            Task { @MainActor in self?.handle(text: text, isFinal: isFinal, error: failed) }
        }
    }

    private func handle(text: String?, isFinal: Bool, error: NSError?) {
        if let text {
            heardBack = true
            latest = transcript.update(text)
            onText?(.init(text: latest, settled: String(latest.dropLast(min(text.count, 4))), isFinal: isFinal))
        }
        if isFinal || error != nil {
            // 1110 is "no speech detected": an empty result, not a failure.
            if let error, finalWaiter == nil, error.code != 1110, error.code != 216 { onFailure?(error) }
            finalWaiter?.resume(returning: latest); finalWaiter = nil
        }
    }

    func append(_ samples: [Float]) {
        guard let request, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)) else { return }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
        request.append(buffer)
    }

    func finish() async -> String {
        guard let request else { return latest }
        request.endAudio()
        let text = await withCheckedContinuation { (done: CheckedContinuation<String, Never>) in
            finalWaiter = done
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(3))
                self?.finalWaiter?.resume(returning: self?.latest ?? ""); self?.finalWaiter = nil
            }
        }
        self.request = nil; task = nil
        return text
    }

    func cancel() {
        task?.cancel(); task = nil; request = nil
        finalWaiter?.resume(returning: latest); finalWaiter = nil
    }
}

/// Volcano's streaming recognition (Doubao), straight from the phone.
@MainActor final class VolcanoRecognizer: SpeechRecognizing {
    var onText: ((VolcanoFrame.Response) -> Void)?
    var onFailure: ((Error) -> Void)?
    private(set) var heardBack = false
    private let key: String
    private let preferences: VoicePreferences
    private var socket: URLSessionWebSocketTask?
    private var session: URLSession?
    private var pending = Data()
    private var latest = VolcanoFrame.Response(text: "", settled: "", isFinal: false)
    private var finalWaiter: CheckedContinuation<String, Never>?
    private var closed = false
    private(set) var sentSeconds: Double = 0
    static let endpoint = URL(string: "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async")!
    /// 200 ms of 16 kHz mono 16-bit audio, the packet size Volcano's samples use.
    private static let packetBytes = 6_400

    init(key: String, preferences: VoicePreferences) { self.key = key; self.preferences = preferences }

    func start(plan: HotwordPlan) async throws {
        var request = URLRequest(url: Self.endpoint, timeoutInterval: 6)
        let id = UUID().uuidString
        request.setValue(key, forHTTPHeaderField: "X-Api-Key")
        request.setValue(preferences.resourceID, forHTTPHeaderField: "X-Api-Resource-Id")
        request.setValue(id, forHTTPHeaderField: "X-Api-Request-Id")
        request.setValue(id, forHTTPHeaderField: "X-Api-Connect-Id")
        let session = URLSession(configuration: .ephemeral)
        let socket = session.webSocketTask(with: request)
        self.session = session; self.socket = socket
        socket.resume()
        let uid = UIDevice.current.identifierForVendor?.uuidString ?? "moshi-ios"
        let payload = VolcanoFrame.requestPayload(uid: uid, preferences: preferences, plan: plan)
        log.info("volcano start model=\(self.preferences.resourceID, privacy: .public) words=\(plan.sent.count) context=\(plan.context != nil)")
        try await socket.send(.data(VolcanoFrame.request(payload)))
        receive()
    }

    private func receive() {
        socket?.receive { @Sendable [weak self] result in
            Task { @MainActor in self?.handle(result) }
        }
    }

    private func handle(_ result: Result<URLSessionWebSocketTask.Message, Error>) {
        guard !closed else { return }
        switch result {
        case .failure(let error):
            log.error("volcano receive failed: \(error.localizedDescription, privacy: .public)")
            fail(error)
        case .success(.data(let data)):
            do {
                let response = try VolcanoFrame.decode(data)
                heardBack = true
                if !response.text.isEmpty || response.isFinal { latest = response; onText?(response) }
                if response.isFinal { complete(); return }
                receive()
            } catch {
                log.error("volcano frame error: \(error.localizedDescription, privacy: .public)")
                fail(error)
            }
        case .success:
            receive()
        }
    }

    private func fail(_ error: Error) {
        if let finalWaiter { finalWaiter.resume(returning: latest.text); self.finalWaiter = nil; close(); return }
        close()
        onFailure?(error)
    }

    private func complete() {
        finalWaiter?.resume(returning: latest.text); finalWaiter = nil
        close()
    }

    func append(_ samples: [Float]) {
        for sample in samples {
            let value = Int16(max(-1, min(1, sample)) * Float(Int16.max))
            withUnsafeBytes(of: value.littleEndian) { pending.append(contentsOf: $0) }
        }
        while pending.count >= Self.packetBytes {
            send(pending.prefix(Self.packetBytes), last: false)
            pending.removeFirst(Self.packetBytes)
        }
    }

    private func send(_ pcm: Data, last: Bool) {
        guard let socket, !closed else { return }
        sentSeconds += Double(pcm.count) / 32_000
        socket.send(.data(VolcanoFrame.audio(Data(pcm), last: last))) { @Sendable [weak self] error in
            guard let error else { return }
            Task { @MainActor in self?.fail(error) }
        }
    }

    func finish() async -> String {
        guard socket != nil, !closed else { return latest.text }
        send(pending, last: true); pending.removeAll()
        // Two-pass recognition re-reads the whole thing after the last packet; give it a moment.
        return await withCheckedContinuation { (done: CheckedContinuation<String, Never>) in
            finalWaiter = done
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(4))
                if let self, let waiter = self.finalWaiter {
                    log.info("volcano final timed out; using the last partial")
                    waiter.resume(returning: self.latest.text); self.finalWaiter = nil; self.close()
                }
            }
        }
    }

    func cancel() {
        finalWaiter?.resume(returning: latest.text); finalWaiter = nil
        close()
    }

    private func close() {
        guard !closed else { return }
        closed = true
        socket?.cancel(with: .normalClosure, reason: nil); socket = nil
        session?.invalidateAndCancel(); session = nil
    }

    /// Connects with the key, sends a moment of silence and waits for Volcano's verdict.
    static func test(key: String, preferences: VoicePreferences) async -> Result<Duration, Error> {
        let recognizer = VolcanoRecognizer(key: key, preferences: preferences)
        let clock = ContinuousClock(), started = clock.now
        var failure: Error?
        recognizer.onFailure = { failure = $0 }
        do {
            try await recognizer.start(plan: HotwordPlan(preferences: preferences, context: VoiceContext()))
            recognizer.append([Float](repeating: 0, count: 3_200))
            for _ in 0..<25 where failure == nil && !recognizer.heardBack { try? await Task.sleep(for: .milliseconds(100)) }
        } catch { failure = error }
        recognizer.cancel()
        if let failure { return .failure(failure) }
        return recognizer.heardBack ? .success(clock.now - started) : .failure(VoiceFailure.unavailable)
    }
}

// MARK: - Recording

/// The microphone, as 16 kHz mono samples and a level for the waveform.
@MainActor final class VoiceRecorder {
    private let engine = AVAudioEngine()
    var onSamples: (([Float], Float) -> Void)?

    static func authorize() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
    }

    private var feeder: Task<Void, Never>?

    func start() throws {
        #if DEBUG
        // UI tests speak from a file: the simulator's microphone hears nothing useful.
        if let path = ProcessInfo.processInfo.environment["MOSHI_VOICE_TEST_AUDIO"] { try play(URL(fileURLWithPath: path)); return }
        #endif
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.playAndRecord, mode: .default, options: [.duckOthers, .defaultToSpeaker, .allowBluetoothHFP])
        try audio.setActive(true)
        let input = engine.inputNode
        let source = input.outputFormat(forBus: 0)
        let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
        guard let converter = AVAudioConverter(from: source, to: target) else { throw VoiceFailure.unavailable }
        let box = ConverterBox(converter: converter, target: target)
        let deliver: @Sendable ([Float], Float) -> Void = { [weak self] samples, level in
            Task { @MainActor in self?.onSamples?(samples, level) }
        }
        input.installTap(onBus: 0, bufferSize: 1_600, format: source) { @Sendable buffer, _ in
            guard let (samples, level) = box.convert(buffer) else { return }
            deliver(samples, level)
        }
        engine.prepare()
        try engine.start()
    }

    func stop() {
        if let feeder { feeder.cancel(); self.feeder = nil; return }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

#if DEBUG
extension VoiceRecorder {
    /// Feeds a recorded file in real time, 100 ms at a time, then silence until stopped.
    fileprivate func play(_ url: URL) throws {
        let file = try AVAudioFile(forReading: url)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else { throw VoiceFailure.unavailable }
        try file.read(into: buffer)
        let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
        guard let converter = AVAudioConverter(from: file.processingFormat, to: target),
              let (samples, _) = ConverterBox(converter: converter, target: target).convert(buffer) else { throw VoiceFailure.unavailable }
        feeder = Task { @MainActor [weak self] in
            var at = 0
            while !Task.isCancelled {
                let chunk = at < samples.count ? Array(samples[at..<min(samples.count, at + 1_600)]) : [Float](repeating: 0, count: 1_600)
                at += 1_600
                let rms = sqrt(chunk.reduce(0) { $0 + $1 * $1 } / Float(chunk.count))
                self?.onSamples?(chunk, min(1, rms * 12))
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }
}
#endif

/// Hands the converter one buffer, then says there is no more for now.
private final class OneBuffer: @unchecked Sendable {
    private var buffer: AVAudioPCMBuffer?
    init(_ buffer: AVAudioPCMBuffer) { self.buffer = buffer }
    func next(_ status: UnsafeMutablePointer<AVAudioConverterInputStatus>) -> AVAudioBuffer? {
        guard let buffer else { status.pointee = .noDataNow; return nil }
        self.buffer = nil
        status.pointee = .haveData
        return buffer
    }
}

/// Used only on the audio thread that runs the tap.
private final class ConverterBox: @unchecked Sendable {
    let converter: AVAudioConverter
    let target: AVAudioFormat
    init(converter: AVAudioConverter, target: AVAudioFormat) { self.converter = converter; self.target = target }
    func convert(_ buffer: AVAudioPCMBuffer) -> ([Float], Float)? {
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * target.sampleRate / buffer.format.sampleRate) + 16
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return nil }
        // The converter calls back synchronously, on this thread, inside `convert`.
        let input = OneBuffer(buffer)
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in input.next(status) }
        guard error == nil, let channel = out.floatChannelData?[0], out.frameLength > 0 else { return nil }
        let samples = Array(UnsafeBufferPointer(start: channel, count: Int(out.frameLength)))
        let rms = sqrt(samples.reduce(0) { $0 + $1 * $1 } / Float(samples.count))
        return (samples, min(1, rms * 12))
    }
}

// MARK: - One press, start to finish

/// The talk button's whole life: which recognizer, the text as it comes in, handing over
/// to the phone's own recognizer when online stalls, and the finger's zone for the overlay.
@MainActor @Observable final class VoiceInput {
    static let shared = VoiceInput()
    enum Phase: Equatable { case idle, starting, listening, finishing }
    enum InteractionMode: Equatable { case hold, tap }
    enum Engine: Equatable {
        case volcano, apple
        var label: String { self == .volcano ? "在线 · 豆包" : "离线 · 苹果设备端" }
    }

    private(set) var phase: Phase = .idle
    private(set) var interactionMode: InteractionMode = .hold
    private(set) var text = ""
    private(set) var settled = ""
    private(set) var engine: Engine = .apple
    /// Why this press is not using the first choice, shown above the bubble.
    private(set) var note: String?
    private(set) var levels: [Float] = Array(repeating: 0, count: 28)
    private(set) var startedAt = Date()
    var zone: VoiceZone = .send
    /// Whether the right-hand "改一改" zone exists for this press.
    private(set) var canEdit = true
    private(set) var releaseTitle = "松手 发送"
    private(set) var lastError: String?

    private var recorder: VoiceRecorder?
    private var recognizer: SpeechRecognizing?
    /// Bounded pre-connect / online-fallback PCM ring (max 30s at 16kHz mono = ~1.92 MB).
    private static let maxFallbackSamples = 16_000 * 30
    private var audio: [Float] = []
    private var fallbackAvailable = false
    /// False while the recognizer connects; audio piles up in `audio` and goes in once it is ready.
    private var ready = false
    private var watchdog: Task<Void, Never>?
    private var releasedEarly = false
    private var cancelledEarly = false

    var active: Bool { phase != .idle }

    /// What would be used right now, and why not online — for the settings status card.
    static func choice(_ p: VoicePreferences, hasKey: Bool, online: Bool) -> (engine: Engine?, why: String?) {
        let offline: (Engine?, String?) = AppleRecognizer.supportsOffline ? (.apple, nil) : (nil, VoiceFailure.offlineUnsupported.localizedDescription)
        switch p.mode {
        case .offline: return offline
        case .online:
            if !hasKey { return (nil, "还没填火山的 API Key") }
            return online ? (.volcano, nil) : (nil, "没网，识别不了。设成「自动」就会换成离线")
        case .auto:
            if hasKey && online { return (.volcano, nil) }
            let why = !hasKey ? "还没填火山的 API Key，这次用离线识别" : "没网，这次用离线识别"
            return (offline.0, offline.0 == nil ? offline.1 : why)
        }
    }

    func begin(context: VoiceContext, canEdit: Bool, releaseTitle: String, interactionMode: InteractionMode = .hold) {
        guard phase == .idle else { return }
        phase = .starting; self.interactionMode = interactionMode
        text = ""; settled = ""; note = nil; lastError = nil; zone = .send
        self.canEdit = canEdit; self.releaseTitle = releaseTitle
        audio = []; ready = false; releasedEarly = false; cancelledEarly = false; startedAt = Date()
        levels = Array(repeating: 0, count: levels.count)
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task { await start(context: context) }
    }

    private func start(context: VoiceContext) async {
        guard await VoiceRecorder.authorize() else { stop(error: VoiceFailure.notAllowed("麦克风").localizedDescription); return }
        let settings = VoiceSettings.shared
        let p = settings.preferences
        // Ask for speech recognition now, not when online stalls mid-press: the prompt would end the press.
        if p.mode != .online { _ = await AppleRecognizer.authorize() }
        let plan = HotwordPlan(preferences: p, context: context)
        let key = VoiceKey.load()
        let pick = Self.choice(p, hasKey: key != nil, online: VoiceNetwork.shared.online)
        guard let first = pick.engine else { stop(error: pick.why ?? VoiceFailure.unavailable.localizedDescription); return }
        note = pick.why
        let recorder = VoiceRecorder()
        recorder.onSamples = { [weak self] samples, level in self?.take(samples, level: level) }
        do { try recorder.start() } catch { stop(error: "麦克风打不开：\(error.localizedDescription)"); return }
        self.recorder = recorder
        if cancelledEarly { stop(error: nil); return }
        if releasedEarly { stop(error: "说话时间太短"); return }
        phase = .listening
        log.info("voice press engine=\(first == .volcano ? "volcano" : "apple", privacy: .public) mode=\(p.mode.rawValue, privacy: .public)")
        if first == .volcano, let key {
            await use(VolcanoRecognizer(key: key, preferences: p), engine: .volcano, plan: plan, fallback: p.mode == .auto)
        } else {
            await use(AppleRecognizer(punctuation: p.punctuation), engine: .apple, plan: plan, fallback: false)
        }
    }

    private func use(_ next: SpeechRecognizing, engine: Engine, plan: HotwordPlan, fallback: Bool) async {
        self.engine = engine
        self.fallbackAvailable = fallback
        recognizer = next; ready = false
        next.onText = { [weak self, weak next] response in
            guard let self, let next, self.recognizer === next else { return }
            self.text = response.text
            self.settled = response.settled
        }
        next.onFailure = { [weak self, weak next] error in
            guard let self, let next, self.recognizer === next else { return }
            log.error("voice \(engine == .volcano ? "volcano" : "apple", privacy: .public) failed: \(error.localizedDescription, privacy: .public)")
            if fallback { Task { await self.handOver(plan: plan, why: "在线识别出错，后面改用离线识别") } }
            else { self.lastError = error.localizedDescription }
        }
        do {
            try await next.start(plan: plan)
            guard recognizer === next, phase != .idle else {
                next.onText = nil; next.onFailure = nil; next.cancel(); return
            }
            // Everything recorded while connecting goes in first, then the live audio.
            // (A release while connecting has already handed it everything.)
            if !ready {
                next.append(audio)
                ready = true
                if !fallback { audio.removeAll(keepingCapacity: false) }
            }
        } catch {
            log.error("voice start failed: \(error.localizedDescription, privacy: .public)")
            next.onText = nil; next.onFailure = nil
            if fallback { await handOver(plan: plan, why: "火山连不上，这次用离线识别"); return }
            stop(error: error.localizedDescription); return
        }
        watchdog?.cancel()
        if fallback, VoiceSettings.shared.preferences.quickSwitch {
            // Volcano answers every packet; silence for a moment after audio started means a bad line.
            watchdog = Task { [weak self, weak next] in
                try? await Task.sleep(for: .seconds(1.5))
                guard let self, let next, !Task.isCancelled, self.recognizer === next, !next.heardBack, self.phase == .listening else { return }
                await self.handOver(plan: plan, why: "在线没响应，改用离线识别，录好的音不丢")
            }
        }
    }

    /// Online stalled or failed: the phone's recognizer takes over and hears the whole press again.
    private func handOver(plan: HotwordPlan, why: String) async {
        guard engine == .volcano, phase == .listening || phase == .starting else { return }
        recognizer?.onText = nil
        recognizer?.onFailure = nil
        recognizer?.cancel()
        guard AppleRecognizer.supportsOffline else { lastError = VoiceFailure.offlineUnsupported.localizedDescription; return }
        note = why
        MoshiHaptics.play(.errorOrAbort)
        await use(AppleRecognizer(punctuation: VoiceSettings.shared.preferences.punctuation), engine: .apple, plan: plan, fallback: false)
    }

    private func take(_ samples: [Float], level: Float) {
        guard phase == .listening || phase == .starting else { return }
        if !ready || fallbackAvailable {
            audio += samples
            if audio.count > Self.maxFallbackSamples {
                audio.removeFirst(audio.count - Self.maxFallbackSamples)
            }
        }
        if ready { recognizer?.append(samples) }
        levels.removeFirst(); levels.append(level)
    }

    /// The finger lifted. Returns the text to use, or nil when cancelled or nothing was heard.
    @discardableResult func release(as zone: VoiceZone) async -> String? {
        if phase == .starting {
            if zone == .cancel { cancelledEarly = true } else { releasedEarly = true }
            return nil
        }
        guard phase == .listening else { return nil }
        // Still connecting: what was recorded has not reached the recognizer yet.
        if !ready, let recognizer { ready = true; recognizer.append(audio) }
        audio.removeAll(keepingCapacity: false)
        fallbackAvailable = false
        watchdog?.cancel()
        recorder?.onSamples = nil
        recorder?.stop(); recorder = nil
        guard zone != .cancel else {
            recognizer?.onText = nil
            recognizer?.onFailure = nil
            recognizer?.cancel(); recognizer = nil
            phase = .idle
            return nil
        }
        phase = .finishing
        let activeRecognizer = recognizer
        let final = await activeRecognizer?.finish() ?? text
        if let volcano = activeRecognizer as? VolcanoRecognizer { VoiceSettings.shared.addOnline(seconds: volcano.sentSeconds) }
        activeRecognizer?.onText = nil
        activeRecognizer?.onFailure = nil
        recognizer = nil
        phase = .idle
        let trimmed = final.trimmingCharacters(in: .whitespacesAndNewlines)
        log.info("voice done chars=\(trimmed.count) zone=\(String(describing: zone), privacy: .public)")
        if trimmed.isEmpty { lastError = lastError ?? "没听清，再说一次" }
        return trimmed.isEmpty ? nil : trimmed
    }

    private func stop(error: String?) {
        watchdog?.cancel()
        audio.removeAll(keepingCapacity: false)
        fallbackAvailable = false
        recorder?.onSamples = nil
        recorder?.stop(); recorder = nil
        recognizer?.onText = nil
        recognizer?.onFailure = nil
        recognizer?.cancel(); recognizer = nil
        if let error {
            lastError = error
            log.error("voice stopped: \(error, privacy: .public)")
        }
        phase = .idle
    }

    func clearError() { lastError = nil }
}

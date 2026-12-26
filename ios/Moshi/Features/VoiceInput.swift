@preconcurrency import AVFoundation
import Accelerate
import Synchronization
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

/// An audio producer may only enqueue. The consumer serializes recognition
/// and socket writes and is drained before endAudio / the final packet.
typealias VoiceSampleSink = @Sendable ([Float]) -> Bool

final class VoiceSampleWriter: Sendable {
    private let input: AsyncStream<[Float]>.Continuation
    private let worker: Task<Void, Never>

    init(capacity: Int = 24, write: @escaping @Sendable ([Float]) async -> Void) {
        let channel = AsyncStream<[Float]>.makeStream(bufferingPolicy: .bufferingOldest(capacity))
        input = channel.continuation
        worker = Task.detached(priority: .userInitiated) {
            for await samples in channel.stream {
                guard !Task.isCancelled else { break }
                await write(samples)
            }
        }
    }

    func enqueue(_ samples: [Float]) -> Bool {
        if case .enqueued = input.yield(samples) { return true }
        return false
    }

    func drain() async { input.finish(); await worker.value }
    func cancel() { input.finish(); worker.cancel() }
    deinit { cancel() }
}

/// One per press, shared by the tap and startup/handoff. The sink only
/// enqueues immutable buffers. No framework calls while holding the lock.
final class VoiceSampleBuffer: Sendable {
    private struct State {
        var replay: [Float]? = []
        var sink: VoiceSampleSink?
        var level: Float?
        var failed = false
        var closed = false
    }
    private let state: Mutex<State>
    init() {
        var initial = State()
        initial.replay?.reserveCapacity(VoiceInput.replaySampleLimit)
        state = Mutex(initial)
    }

    var count: Int { state.withLock { $0.replay?.count ?? 0 } }
    var failed: Bool { state.withLock { $0.failed } }
    func takeLevel() -> Float? {
        state.withLock { value in
            defer { value.level = nil }
            return value.level
        }
    }

    @discardableResult func push(_ samples: [Float], level: Float) -> Bool {
        guard !samples.isEmpty else { return true }
        return state.withLock { value in
            guard !value.closed, !value.failed else { return false }
            value.level = level
            if let count = value.replay?.count {
                if samples.count > VoiceInput.replaySampleLimit - count {
                    value.replay = nil
                    if value.sink == nil { value.failed = true; return false }
                } else { value.replay?.append(contentsOf: samples) }
            }
            if let sink = value.sink, !sink(samples) { value.failed = true }
            return !value.failed
        }
    }

    func activate(_ sink: @escaping VoiceSampleSink, keepReplay: Bool) -> Bool {
        state.withLock { value in
            guard !value.closed, !value.failed, let replay = value.replay else { return false }
            if !replay.isEmpty, !sink(replay) { value.failed = true; return false }
            if !keepReplay { value.replay = nil }
            value.sink = sink
            return true
        }
    }

    func pauseForReplay() -> Bool {
        state.withLock { value in
            value.sink = nil
            return value.replay != nil && !value.failed && !value.closed
        }
    }

    func close() {
        state.withLock { $0.closed = true; $0.replay = nil; $0.sink = nil }
    }
}

/// One press's recognition: audio goes in as it is recorded, text comes out as it is heard.
@MainActor protocol SpeechRecognizing: AnyObject {
    var onText: ((VolcanoFrame.Response) -> Void)? { get set }
    var onFailure: ((Error) -> Void)? { get set }
    /// Whether the service has answered anything yet; online hands over when it stays silent.
    var heardBack: Bool { get }
    func start(plan: HotwordPlan) async throws
    var audioSink: VoiceSampleSink { get }
    /// Ends the audio and waits for the last word.
    func finish() async -> String
    /// A best-effort transcript may be edited but must never trigger Send.
    var incompleteReason: String? { get }
    func cancel()
}

extension SpeechRecognizing {
    var incompleteReason: String? { nil }

    func dispose() {
        onText = nil
        onFailure = nil
        cancel()
    }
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
    private var timeout: Task<Void, Never>?
    private var closed = false
    private var writer: VoiceSampleWriter?
    var audioSink: VoiceSampleSink { { [writer] in writer?.enqueue($0) == true } }

    /// Configured before use, written by a single consumer. endAudio runs
    /// only after drain(), and cancellation invalidates the recognition task.
    private final class AudioRequest: @unchecked Sendable {
        let request: SFSpeechAudioBufferRecognitionRequest
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
        init(_ request: SFSpeechAudioBufferRecognitionRequest) { self.request = request }
        func append(_ samples: [Float]) {
            guard !samples.isEmpty,
                  let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)) else { return }
            buffer.frameLength = AVAudioFrameCount(samples.count)
            samples.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
            request.append(buffer)
        }
    }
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
        guard !closed, !Task.isCancelled else { throw CancellationError() }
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
        let audio = AudioRequest(request)
        writer = VoiceSampleWriter { audio.append($0) }
        task = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let failed = error.map { $0 as NSError }
            Task { @MainActor in self?.handle(text: text, isFinal: isFinal, error: failed) }
        }
    }

    private func handle(text: String?, isFinal: Bool, error: NSError?) {
        guard !closed else { return }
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

    func finish() async -> String {
        await writer?.drain()
        guard !closed, let request else { return latest }
        request.endAudio()
        return await withCheckedContinuation { (done: CheckedContinuation<String, Never>) in
            finalWaiter = done
            timeout = Task { @MainActor [weak self] in
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                self?.finalWaiter?.resume(returning: self?.latest ?? ""); self?.finalWaiter = nil
            }
        }
    }

    func cancel() {
        closed = true
        timeout?.cancel(); timeout = nil
        writer?.cancel(); writer = nil
        task?.cancel(); task = nil; request = nil
        finalWaiter?.resume(returning: latest); finalWaiter = nil
    }
}

/// Mono Int16 packets for Volcano. Apple platforms are little endian.
struct VoicePCMPackets {
    private var pending = Data()
    private(set) var sentBytes = 0
    static let packetBytes = 6_400

    mutating func append(_ samples: [Float]) -> [Data] {
        guard !samples.isEmpty else { return [] }
        let clipped = vDSP.clip(samples, to: -1 ... 1)
        let scaled = vDSP.multiply(Float(Int16.max), clipped)
        let pcm = vDSP.floatingPointToInteger(scaled, integerType: Int16.self, rounding: .towardZero)
        pcm.withUnsafeBytes { pending.append(contentsOf: $0) }
        var packets: [Data] = []
        while pending.count >= Self.packetBytes {
            packets.append(Data(pending.prefix(Self.packetBytes)))
            pending.removeFirst(Self.packetBytes)
            sentBytes += Self.packetBytes
        }
        return packets
    }

    mutating func finish() -> Data {
        defer { sentBytes += pending.count; pending = Data() }
        return pending
    }
}

private actor VolcanoAudio {
    typealias Sender = @Sendable (Data, Bool) async throws -> Void
    let send: Sender
    let report: @MainActor @Sendable (Double) -> Void
    private var packets = VoicePCMPackets()
    private var acknowledgedBytes = 0
    private var closed = false

    init(send: @escaping Sender, report: @escaping @MainActor @Sendable (Double) -> Void) {
        self.send = send
        self.report = report
    }

    func append(_ samples: [Float]) async throws {
        for packet in packets.append(samples) { try await write(packet, last: false) }
    }

    func finish() async throws { try await write(packets.finish(), last: true) }

    private func write(_ packet: Data, last: Bool) async throws {
        try Task.checkCancellation()
        guard !closed else { throw CancellationError() }
        try await send(packet, last)
        acknowledgedBytes += packet.count
        // A successful socket write can return after cancellation.
        if closed { await close() }
    }

    func close() async {
        closed = true
        let bytes = acknowledgedBytes
        acknowledgedBytes = 0
        if bytes > 0 { await report(Double(bytes) / 32_000) }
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
    private var audio: VolcanoAudio?
    private let finishTimeout: Duration
    private let reportUsage: @MainActor @Sendable (Double) -> Void
    private var writer: VoiceSampleWriter?
    var audioSink: VoiceSampleSink { { [writer] in writer?.enqueue($0) == true } }
    private var latest = VolcanoFrame.Response(text: "", settled: "", isFinal: false)
    private var finalWaiter: CheckedContinuation<String, Never>?
    private var timeout: Task<Void, Never>?
    private var closed = false
    private enum Stage { case uploading, sendingEnd, waitingForFinal, confirmed }
    private var stage: Stage = .uploading
    var incompleteReason: String? {
        switch stage {
        case .uploading: "录音未完整上传"
        case .sendingEnd: "录音结束包未确认送达"
        case .waitingForFinal: "未收到最终识别结果"
        case .confirmed: nil
        }
    }
    static let endpoint = URL(string: "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async")!

    init(key: String, preferences: VoicePreferences, finishTimeout: Duration = .seconds(4),
         reportUsage: @escaping @MainActor @Sendable (Double) -> Void = { VoiceSettings.shared.addOnline(seconds: $0) }) {
        self.key = key
        self.preferences = preferences
        self.finishTimeout = finishTimeout
        self.reportUsage = reportUsage
    }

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
        guard !closed, !Task.isCancelled else { throw CancellationError() }
        beginAudio { packet, last in
            try await socket.send(.data(VolcanoFrame.audio(packet, last: last)))
        }
        receive()
    }

    func beginAudio(send: @escaping @Sendable (Data, Bool) async throws -> Void) {
        let audio = VolcanoAudio(send: send, report: reportUsage)
        self.audio = audio
        writer = VoiceSampleWriter { [weak self, audio] samples in
            do { try await audio.append(samples) }
            catch { if !Task.isCancelled { await self?.fail(error) } }
        }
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
                accept(response)
                if !response.isFinal { receive() }
            } catch {
                log.error("volcano frame error: \(error.localizedDescription, privacy: .public)")
                fail(error)
            }
        case .success:
            receive()
        }
    }

    func accept(_ response: VolcanoFrame.Response) {
        guard !closed else { return }
        heardBack = true
        if !response.text.isEmpty || response.isFinal { latest = response; onText?(response) }
        guard response.isFinal else { return }
        switch stage {
        case .uploading:
            // An early final cannot cover audio still queued on the phone.
            fail(VoiceFailure.unavailable)
        case .sendingEnd:
            // A receive callback can win the race with the last send callback.
            break
        case .waitingForFinal, .confirmed:
            stage = .confirmed
            complete()
        }
    }

    private func fail(_ error: Error) {
        guard !closed else { return }
        if let finalWaiter { finalWaiter.resume(returning: latest.text); self.finalWaiter = nil; close(); return }
        close()
        onFailure?(error)
    }

    private func complete() {
        finalWaiter?.resume(returning: latest.text); finalWaiter = nil
        close()
    }

    func finish() async -> String {
        guard !closed, let audio, let writer else { return latest.text }
        // The same deadline covers the queued audio writes and the final reply.
        // A stalled WebSocket must not leave the press stuck in .finishing.
        return await withCheckedContinuation { done in
            finalWaiter = done
            timeout = Task { [weak self, finishTimeout] in
                do { try await Task.sleep(for: finishTimeout) } catch { return }
                log.info("volcano finish timed out; retaining draft only")
                self?.complete()
            }
            Task { [weak self] in
                await writer.drain()
                guard let self, !self.closed else { return }
                self.stage = .sendingEnd
                do {
                    try await audio.finish()
                    guard !self.closed else { return }
                    if self.latest.isFinal {
                        self.stage = .confirmed
                        self.complete()
                    } else { self.stage = .waitingForFinal }
                } catch { self.fail(error) }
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
        timeout?.cancel(); timeout = nil
        writer?.cancel(); writer = nil
        if let audio { Task { await audio.close() }; self.audio = nil }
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
            _ = recognizer.audioSink([Float](repeating: 0, count: 3_200))
            for _ in 0..<25 where failure == nil && !recognizer.heardBack { try? await Task.sleep(for: .milliseconds(100)) }
        } catch { failure = error }
        recognizer.dispose()
        if let failure { return .failure(failure) }
        return recognizer.heardBack ? .success(clock.now - started) : .failure(VoiceFailure.unavailable)
    }
}

// MARK: - Recording

/// The microphone, as 16 kHz mono samples and a level for the waveform.
@MainActor final class VoiceRecorder {
    private let engine = AVAudioEngine()
    let samples: VoiceSampleBuffer
    init(samples: VoiceSampleBuffer) { self.samples = samples }

    static func authorize() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
    }

    private var feeder: Task<Void, Never>?
    private var tapInstalled = false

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
        let feed = samples
        input.installTap(onBus: 0, bufferSize: 1_600, format: source) { @Sendable buffer, _ in
            guard let (samples, level) = box.convert(buffer) else { return }
            feed.push(samples, level: level)
        }
        tapInstalled = true
        engine.prepare()
        try engine.start()
    }

    func stop() {
        if let feeder { feeder.cancel(); self.feeder = nil; return }
        if tapInstalled { engine.inputNode.removeTap(onBus: 0); tapInstalled = false }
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
                self?.samples.push(chunk, level: min(1, rms * 12))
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
        let rms = vDSP.rootMeanSquare(samples)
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
    private(set) var pressID = UUID()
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

    /// At most 10 seconds of mono Float32 audio (640 KB). A nil buffer means
    /// replay is disabled, or the press outgrew the complete replay window.
    nonisolated static let replaySampleLimit = 10 * 16_000
    @ObservationIgnored private var samples: VoiceSampleBuffer?
    @ObservationIgnored private var meter: Task<Void, Never>?
    var bufferedSampleCount: Int { samples?.count ?? 0 }
    @ObservationIgnored private var recorder: VoiceRecorder?
    @ObservationIgnored private var recognizer: SpeechRecognizing?
    @ObservationIgnored private var ready = false
    @ObservationIgnored private var startup: Task<Void, Never>?
    @ObservationIgnored private var watchdog: Task<Void, Never>?
    private let offlineRecognizer: () -> SpeechRecognizing?

    init(offlineRecognizer: @escaping () -> SpeechRecognizing? = {
        guard AppleRecognizer.supportsOffline else { return nil }
        return AppleRecognizer(punctuation: VoiceSettings.shared.preferences.punctuation)
    }) {
        self.offlineRecognizer = offlineRecognizer
    }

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
        pressID = UUID()
        phase = .starting; self.interactionMode = interactionMode
        text = ""; settled = ""; note = nil; lastError = nil; zone = .send
        self.canEdit = canEdit; self.releaseTitle = releaseTitle
        startedAt = Date()
        levels = Array(repeating: 0, count: levels.count)
        Haptics.tap()
        startup = Task { await start(context: context) }
    }

    private func start(context: VoiceContext) async {
        guard !Task.isCancelled else { return }
        let authorized = await VoiceRecorder.authorize()
        guard !Task.isCancelled else { return }
        guard authorized else { stop(error: VoiceFailure.notAllowed("麦克风").localizedDescription); return }
        let settings = VoiceSettings.shared
        let p = settings.preferences
        // Ask for speech recognition now, not when online stalls mid-press: the prompt would end the press.
        if p.mode != .online { _ = await AppleRecognizer.authorize() }
        guard !Task.isCancelled else { return }
        let plan = HotwordPlan(preferences: p, context: context)
        let key = VoiceKey.load()
        let pick = Self.choice(p, hasKey: key != nil, online: VoiceNetwork.shared.online)
        guard let first = pick.engine else { stop(error: pick.why ?? VoiceFailure.unavailable.localizedDescription); return }
        note = pick.why
        let feed = VoiceSampleBuffer()
        samples = feed
        let recorder = VoiceRecorder(samples: feed)
        self.recorder = recorder
        meter = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
                guard let self, self.samples === feed else { return }
                if feed.failed { self.stop(error: "音频处理超时，请重新录音"); return }
                if let level = feed.takeLevel() { self.levels.removeFirst(); self.levels.append(level) }
            }
        }
        do { try recorder.start() } catch { stop(error: "麦克风打不开：\(error.localizedDescription)"); return }
        log.info("voice press engine=\(first == .volcano ? "volcano" : "apple", privacy: .public) mode=\(p.mode.rawValue, privacy: .public)")
        if first == .volcano, let key {
            use(VolcanoRecognizer(key: key, preferences: p), engine: .volcano, plan: plan,
                fallback: p.mode == .auto, quickSwitch: p.quickSwitch)
        } else {
            use(AppleRecognizer(punctuation: p.punctuation), engine: .apple, plan: plan, fallback: false)
        }
    }

    func use(_ next: SpeechRecognizing, engine: Engine, plan: HotwordPlan, fallback: Bool,
             quickSwitch: Bool = false) {
        phase = .listening
        self.engine = engine
        if samples == nil { samples = VoiceSampleBuffer() }
        recognizer = next; ready = false
        next.onText = { [weak self, weak next] response in
            guard let self, let next, self.recognizer === next else { return }
            if self.text != response.text { self.text = response.text }
            if self.settled != response.settled { self.settled = response.settled }
        }
        next.onFailure = { [weak self, weak next] error in
            guard let self, let next, self.recognizer === next else { return }
            log.error("voice \(engine == .volcano ? "volcano" : "apple", privacy: .public) failed: \(error.localizedDescription, privacy: .public)")
            if fallback, self.phase == .listening {
                self.handOver(plan: plan, why: "在线识别出错，后面改用离线识别")
            } else if let reason = next.incompleteReason, !self.text.isEmpty {
                // Keep the result available for release or cancellation, but
                // stop the tap now that the recognizer can no longer accept PCM.
                self.recorder?.stop(); self.recorder = nil
                self.meter?.cancel(); self.meter = nil
                self.samples?.close()
                self.note = reason + "，仅保留文字"
            } else { self.stop(error: error.localizedDescription) }
        }
        startup = Task { [weak self, weak next] in
            guard !Task.isCancelled, let next else { return }
            do {
                try await next.start(plan: plan)
            } catch {
                guard let self, self.recognizer === next else { return }
                if fallback, self.phase == .listening { self.handOver(plan: plan, why: "火山连不上，这次用离线识别") }
                else { self.stop(error: error.localizedDescription) }
                return
            }
            guard let self, self.recognizer === next else {
                // Startup may complete after cancellation or an offline handoff.
                next.dispose()
                return
            }
            guard self.samples?.activate(next.audioSink, keepReplay: fallback && self.phase != .finishing) == true else {
                self.stop(error: "音频处理超时，请重新录音")
                return
            }
            self.ready = true
            guard fallback, quickSwitch, self.phase == .listening else { return }
            self.watchdog = Task { [weak self, weak next] in
                do { try await Task.sleep(for: .seconds(1.5)) } catch { return }
                guard let self, let next, self.recognizer === next, !next.heardBack, self.phase == .listening else { return }
                self.handOver(plan: plan, why: "在线没响应，改用离线识别，录好的音不丢")
            }
        }
    }

    func waitForStartup() async { await startup?.value }

    private func handOver(plan: HotwordPlan, why: String) {
        guard samples?.pauseForReplay() == true else {
            stop(error: "录音已超过 10 秒，无法完整离线重认，请重试")
            return
        }
        guard let offline = offlineRecognizer() else { stop(error: VoiceFailure.offlineUnsupported.localizedDescription); return }
        disposeRecognizer()
        note = why
        Haptics.warning()
        use(offline, engine: .apple, plan: plan, fallback: false)
    }

    #if DEBUG
    func take(_ samples: [Float], level: Float) {
        guard phase == .listening else { return }
        if self.samples?.push(samples, level: level) == false { stop(error: "音频处理超时，请重新录音") }
    }
    #endif

    /// A caller without an editable fallback must never receive partial text for Send.
    @discardableResult func release(as zone: VoiceZone) async -> String? {
        guard let result = await releaseResult(as: zone), result.zone == zone else { return nil }
        return result.text
    }

    /// The disposition travels with the text, even if another press starts immediately.
    func releaseResult(as zone: VoiceZone) async -> (text: String, zone: VoiceZone)? {
        // The tap-mode pill still offers cancellation while awaiting the final transcript.
        if zone == .cancel {
            if active { dispose() }
            return nil
        }
        guard phase == .starting || phase == .listening else { return nil }
        guard let current = recognizer else { stop(error: "说话时间太短"); return nil }
        phase = .finishing
        recorder?.stop(); recorder = nil
        watchdog?.cancel(); watchdog = nil
        // A short press may end while connecting. Flush it only once the
        // recognizer can accept samples, then drop PCM before the final wait.
        if !ready { await waitForStartup() }
        guard recognizer === current else { return nil }
        meter?.cancel(); meter = nil
        samples?.close()
        guard samples?.failed != true else { stop(error: "音频处理超时，请重新录音"); return nil }
        let final = await current.finish()
        guard recognizer === current else { return nil }
        let incomplete = current.incompleteReason
        dispose()
        let trimmed = final.trimmingCharacters(in: .whitespacesAndNewlines)
        log.info("voice done chars=\(trimmed.count) zone=\(String(describing: zone), privacy: .public)")
        guard !trimmed.isEmpty else { lastError = incomplete ?? "没听清，再说一次"; return nil }
        if let incomplete {
            lastError = incomplete + "，请核对草稿后手动发送"
            return (trimmed, .edit)
        }
        return (trimmed, zone)
    }

    private func disposeRecognizer() {
        startup?.cancel(); startup = nil
        watchdog?.cancel(); watchdog = nil
        ready = false
        recognizer?.dispose(); recognizer = nil
    }

    private func dispose() {
        meter?.cancel(); meter = nil
        recorder?.stop(); recorder = nil
        samples?.close(); samples = nil
        disposeRecognizer()
        phase = .idle
    }

    private func stop(error: String) {
        dispose()
        lastError = error
        log.error("voice stopped: \(error, privacy: .public)")
    }

    func clearError() { lastError = nil }
}

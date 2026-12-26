import Compression
import Foundation

/// How the phone picks a recognizer: online (Volcano) when it can, the phone's own otherwise.
public enum VoiceMode: String, Codable, CaseIterable, Identifiable, Sendable {
    case auto, online, offline
    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .auto: "自动"
        case .online: "只用在线"
        case .offline: "只用离线"
        }
    }
}

/// What letting go of the talk button does, in Bot chats and the terminal alike.
public enum VoiceRelease: String, Codable, Sendable { case send, draft }

/// How the capsule voice button triggers recording: WeChat-style hold-to-talk (default) or tap-to-toggle dictation.
public enum VoiceTriggerStyle: String, Codable, CaseIterable, Identifiable, Sendable {
    case hold, tap
    public var id: String { rawValue }
}

/// Voice settings kept on this iPhone. The Volcano API key is not here; it lives in the Keychain.
public struct VoicePreferences: Codable, Equatable, Sendable {
    public var mode: VoiceMode = .auto
    /// "2.0" (Doubao streaming 2.0) or "1.0".
    public var model = "2.0"
    public var twoPass = true
    public var punctuation = true
    public var arabicNumbers = true
    /// Named apart from the first version's `release` (which defaulted to sending), so that stored choice is dropped.
    public var afterRelease: VoiceRelease = .draft
    /// How the capsule voice button starts/stops recording.
    public var triggerStyle: VoiceTriggerStyle = .hold
    public var myWords: [String] = []
    public var autoNames = true
    public var autoRecent = true
    public var autoCommands = true
    public var agentContext = true
    /// A boosting table made in the Volcano console; nil when the user has none.
    public var boostingTableID: String?
    /// Online that has not answered within a moment hands over to offline.
    public var quickSwitch = true
    /// The input bar opens on "按住 说话" rather than the keyboard.
    public var talkBar = false
    /// Seconds of audio sent online, by "yyyy-MM".
    public var onlineSeconds: [String: Double] = [:]
    public init() {}

    public var resourceID: String { model == "1.0" ? "volc.bigasr.sauc.duration" : "volc.seedasr.sauc.duration" }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = VoicePreferences()
        mode = try c.decodeIfPresent(VoiceMode.self, forKey: .mode) ?? d.mode
        model = try c.decodeIfPresent(String.self, forKey: .model) ?? d.model
        twoPass = try c.decodeIfPresent(Bool.self, forKey: .twoPass) ?? d.twoPass
        punctuation = try c.decodeIfPresent(Bool.self, forKey: .punctuation) ?? d.punctuation
        arabicNumbers = try c.decodeIfPresent(Bool.self, forKey: .arabicNumbers) ?? d.arabicNumbers
        afterRelease = try c.decodeIfPresent(VoiceRelease.self, forKey: .afterRelease) ?? d.afterRelease
        triggerStyle = try c.decodeIfPresent(VoiceTriggerStyle.self, forKey: .triggerStyle) ?? d.triggerStyle
        myWords = try c.decodeIfPresent([String].self, forKey: .myWords) ?? d.myWords
        autoNames = try c.decodeIfPresent(Bool.self, forKey: .autoNames) ?? d.autoNames
        autoRecent = try c.decodeIfPresent(Bool.self, forKey: .autoRecent) ?? d.autoRecent
        autoCommands = try c.decodeIfPresent(Bool.self, forKey: .autoCommands) ?? d.autoCommands
        agentContext = try c.decodeIfPresent(Bool.self, forKey: .agentContext) ?? d.agentContext
        boostingTableID = try c.decodeIfPresent(String.self, forKey: .boostingTableID)
        quickSwitch = try c.decodeIfPresent(Bool.self, forKey: .quickSwitch) ?? d.quickSwitch
        talkBar = try c.decodeIfPresent(Bool.self, forKey: .talkBar) ?? d.talkBar
        onlineSeconds = try c.decodeIfPresent([String: Double].self, forKey: .onlineSeconds) ?? d.onlineSeconds
    }
}

/// Where the words come from on the screen the user is talking on.
public struct VoiceContext: Equatable, Sendable {
    /// Bot, conversation, session and host names.
    public var names: [String]
    /// Recent text on screen (messages, terminal lines), mined for code-like words.
    public var recentText: String
    /// What the Agent said last; sent as dialog context so its words are expected next.
    public var agentLine: String?
    public init(names: [String] = [], recentText: String = "", agentLine: String? = nil) {
        self.names = names; self.recentText = recentText; self.agentLine = agentLine
    }
}

/// The words handed to a recognizer for one press, in priority order, and what did not fit.
public struct HotwordPlan: Equatable, Sendable {
    public enum Source: String, Sendable { case mine, name, recent, command }
    public struct Word: Equatable, Sendable {
        public let text: String
        public let source: Source
        public let fits: Bool
    }
    /// Volcano's documented limit for hotwords plus dialog context in one request.
    public static let budget = 100
    public static let commands = ["git", "npm", "cargo", "tmux", "claude", "codex", "ssh", "vim", "pnpm", "xcodebuild"]

    public let words: [Word]
    /// The Agent's line as sent (trimmed to fit), or nil.
    public let context: String?
    public let used: Int

    public var sent: [String] { words.compactMap { $0.fits ? $0.text : nil } }
    public var overflowed: Bool { words.contains { !$0.fits } }

    public init(preferences p: VoicePreferences, context: VoiceContext) {
        var candidates: [(String, Source)] = p.myWords.map { ($0, .mine) }
        if p.autoNames { candidates += context.names.map { ($0, .name) } }
        if p.autoRecent { candidates += Self.codeWords(in: context.recentText).map { ($0, .recent) } }
        if p.autoCommands { candidates += Self.commands.map { ($0, .command) } }

        var used = 0
        var line: String?
        if p.agentContext, let agent = context.agentLine?.trimmingCharacters(in: .whitespacesAndNewlines), !agent.isEmpty {
            // At most a third of the budget, from the end: the last thing said matters most.
            var kept = ""
            for ch in agent.reversed() {
                let next = String(ch) + kept
                if Self.tokens(next) > Self.budget / 3 { break }
                kept = next
            }
            if !kept.isEmpty { line = kept; used = Self.tokens(kept) }
        }
        var seen = Set<String>()
        var words: [Word] = []
        for (raw, source) in candidates {
            let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty, text.count <= 64, seen.insert(text.lowercased()).inserted else { continue }
            let cost = Self.tokens(text)
            let fits = used + cost <= Self.budget
            if fits { used += cost }
            words.append(Word(text: text, source: source, fits: fits))
        }
        self.words = words; self.context = line; self.used = used
    }

    /// One token per CJK character, one per three letters or digits in a run.
    public static func tokens(_ text: String) -> Int {
        var count = 0, run = 0
        for scalar in text.unicodeScalars {
            if scalar.properties.isIdeographic { count += (run + 2) / 3 + 1; run = 0 }
            else if CharacterSet.alphanumerics.contains(scalar) { run += 1 }
            else { count += (run + 2) / 3; run = 0 }
        }
        return max(1, count + (run + 2) / 3)
    }

    /// Words a speech model gets wrong: identifiers with `_ . - /` or camelCase, newest first.
    public static func codeWords(in text: String, limit: Int = 24) -> [String] {
        let pattern = /[A-Za-z][A-Za-z0-9]*(?:[_.\-\/:][A-Za-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*/
        var found: [String] = []
        var seen = Set<String>()
        for match in text.matches(of: pattern).reversed() {
            let word = String(match.output)
            guard word.count >= 4, word.count <= 40, seen.insert(word.lowercased()).inserted else { continue }
            found.append(word)
            if found.count == limit { break }
        }
        return found
    }
}

// MARK: - Volcano streaming ASR frames

/// The binary framing of Volcano's streaming speech recognition (sauc, v3):
/// a 4-byte header, an optional sequence number, a 4-byte big-endian size, the payload.
public enum VolcanoFrame {
    public enum Kind: UInt8, Sendable { case fullRequest = 0b0001, audio = 0b0010, response = 0b1001, error = 0b1111 }

    public struct Response: Equatable, Sendable {
        public var text: String
        /// Text of the utterances the server will not change any more.
        public var settled: String
        public var isFinal: Bool
        public init(text: String, settled: String, isFinal: Bool) { self.text = text; self.settled = settled; self.isFinal = isFinal }
    }
    public enum DecodeError: LocalizedError, Equatable {
        case short, server(code: Int?, message: String)
        public var errorDescription: String? {
            switch self {
            case .short: "火山返回的数据不完整"
            case .server(let code, let message): code.map { "\(message)（\($0)）" } ?? message
            }
        }
    }

    public static func request(_ payload: Data) -> Data { frame(.fullRequest, flags: 0, json: true, payload: payload) }
    /// Audio is raw 16 kHz mono 16-bit PCM; the last packet carries the "last" flag.
    public static func audio(_ pcm: Data, last: Bool) -> Data { frame(.audio, flags: last ? 0b0010 : 0, json: false, payload: pcm) }

    static func frame(_ kind: Kind, flags: UInt8, json: Bool, payload: Data) -> Data {
        var data = Data([0b0001_0001, kind.rawValue << 4 | flags, (json ? 1 : 0) << 4, 0])
        var size = UInt32(payload.count).bigEndian
        withUnsafeBytes(of: &size) { data.append(contentsOf: $0) }
        data.append(payload)
        return data
    }

    public static func decode(_ data: Data) throws -> Response {
        let bytes = [UInt8](data)
        guard bytes.count >= 4 else { throw DecodeError.short }
        let headerSize = Int(bytes[0] & 0x0F) * 4
        let kind = bytes[1] >> 4, flags = bytes[1] & 0x0F
        let gzip = bytes[2] & 0x0F == 1
        var offset = headerSize
        if kind == Kind.error.rawValue {
            // Error code, then size, then the message.
            let code = bytes.count >= offset + 4 ? Int(readUInt32(bytes, offset)) : nil
            var body = Data(bytes.dropFirst(min(bytes.count, offset + 8)))
            if gzip, let inflated = gunzip(body) { body = inflated }
            let text = String(data: body, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
            let message = (object?["message"] as? String) ?? (object?["error"] as? String) ?? (text.isEmpty ? "火山返回了错误" : String(text.prefix(200)))
            throw DecodeError.server(code: code, message: message)
        }
        if flags & 0b0001 != 0 { offset += 4 }
        guard bytes.count >= offset + 4 else { throw DecodeError.short }
        let size = Int(readUInt32(bytes, offset)); offset += 4
        guard bytes.count >= offset + size else { throw DecodeError.short }
        var payload = Data(bytes[offset..<offset + size])
        if gzip { guard let inflated = gunzip(payload) else { throw DecodeError.short }; payload = inflated }
        let json = (try? JSONSerialization.jsonObject(with: payload) as? [String: Any]) ?? [:]
        // The docs show `result` both as an object and as a one-element list.
        let result = (json["result"] as? [String: Any]) ?? (json["result"] as? [[String: Any]])?.first ?? [:]
        let utterances = result["utterances"] as? [[String: Any]] ?? []
        let settled = utterances.filter { $0["definite"] as? Bool == true }.compactMap { $0["text"] as? String }.joined()
        // 0b0011: last response with a sequence number; 0b0010 / 0b0100: last without.
        return Response(text: result["text"] as? String ?? "", settled: settled, isFinal: flags == 0b0011 || flags == 0b0010 || flags == 0b0100)
    }

    /// The first request: audio format, recognition switches and words to expect.
    public static func requestPayload(uid: String, preferences p: VoicePreferences, plan: HotwordPlan) -> Data {
        var request: [String: Any] = [
            "model_name": "bigmodel", "show_utterances": true, "result_type": "full",
            "enable_punc": p.punctuation, "enable_itn": p.arabicNumbers, "enable_nonstream": p.twoPass
        ]
        var corpus: [String: Any] = [:]
        if let table = p.boostingTableID?.trimmingCharacters(in: .whitespaces), !table.isEmpty { corpus["boosting_table_id"] = table }
        var context: [String: Any] = [:]
        let words = plan.sent
        if !words.isEmpty { context["hotwords"] = words.map { ["word": $0] } }
        if let line = plan.context {
            context["context_type"] = "dialog_ctx"
            context["context_data"] = [["speaker": "bot", "text": line]]
        }
        if !context.isEmpty, let data = try? JSONSerialization.data(withJSONObject: context, options: [.sortedKeys]) {
            corpus["context"] = String(decoding: data, as: UTF8.self)
        }
        if !corpus.isEmpty { request["corpus"] = corpus }
        let body: [String: Any] = [
            "user": ["uid": uid],
            "audio": ["format": "pcm", "codec": "raw", "rate": 16000, "bits": 16, "channel": 1],
            "request": request
        ]
        return (try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])) ?? Data()
    }

    private static func readUInt32(_ bytes: [UInt8], _ at: Int) -> UInt32 {
        UInt32(bytes[at]) << 24 | UInt32(bytes[at + 1]) << 16 | UInt32(bytes[at + 2]) << 8 | UInt32(bytes[at + 3])
    }

    /// Inflates gzip (RFC 1952), zlib (RFC 1950) or raw deflate data.
    public static func gunzip(_ data: Data) -> Data? {
        data.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            guard !bytes.isEmpty else { return Data() }
            var at = 0
            if bytes.count >= 10, bytes[0] == 0x1f, bytes[1] == 0x8b {
                let flags = bytes[3]
                at = 10
                if flags & 0x04 != 0 {
                    guard at + 2 <= bytes.count else { return nil }
                    let length = Int(bytes[at]) | (Int(bytes[at + 1]) << 8)
                    at += 2 + length
                }
                // FNAME and FCOMMENT are consecutive zero-terminated fields.
                for flag: UInt8 in [0x08, 0x10] where flags & flag != 0 {
                    guard at < bytes.count, let end = bytes[at...].firstIndex(of: 0) else { return nil }
                    at = end + 1
                }
                if flags & 0x02 != 0 { at += 2 }
            } else if bytes.count >= 2, bytes[0] & 0x0F == 8, (UInt16(bytes[0]) << 8 | UInt16(bytes[1])) % 31 == 0 {
                at = 2
            }
            guard at < bytes.count else { return nil }
            return inflate(UnsafeBufferPointer(rebasing: bytes[at...]))
        }
    }

    private static func inflate(_ input: UnsafeBufferPointer<UInt8>) -> Data? {
        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else { return nil }
        defer { compression_stream_destroy(stream) }
        let page = 16_384
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: page)
        defer { buffer.deallocate() }
        var output = Data()
        stream.pointee.src_ptr = input.baseAddress!
        stream.pointee.src_size = input.count
        while true {
            let before = stream.pointee.src_size
            stream.pointee.dst_ptr = buffer
            stream.pointee.dst_size = page
            let status = compression_stream_process(stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
            guard status != COMPRESSION_STATUS_ERROR else { return nil }
            output.append(buffer, count: page - stream.pointee.dst_size)
            if status == COMPRESSION_STATUS_END { return output }
            // A stalled stream has no complete result. Never report a partial transcript.
            if stream.pointee.src_size == before && stream.pointee.dst_size == page { return nil }
        }
    }
}

/// Apple's recognizer starts over after a long pause: its next result holds only what came
/// after the pause, and the last result can be empty. This keeps every finished stretch.
public struct SegmentedTranscript: Equatable, Sendable {
    public private(set) var committed = ""
    private var segment = ""
    public init() {}
    public var text: String { Self.join(committed, segment) }

    @discardableResult public mutating func update(_ next: String) -> String {
        if !segment.isEmpty, next.isEmpty || (next.count < segment.count / 2 && next.first != segment.first) {
            committed = Self.join(committed, segment)
        }
        segment = next
        return text
    }

    private static let wordCharacters = CharacterSet.alphanumerics.subtracting(CharacterSet(charactersIn: "\u{3400}"..."\u{9fff}"))

    /// Two stretches of speech: a space only between two Latin words or numbers.
    public static func join(_ a: String, _ b: String) -> String {
        guard let last = a.unicodeScalars.last, let first = b.unicodeScalars.first else { return a + b }
        return wordCharacters.contains(last) && wordCharacters.contains(first) ? a + " " + b : a + b
    }
}

/// Where the finger is while holding the talk button.
public enum VoiceZone: Equatable, Sendable {
    case send, cancel, edit
    /// Above the arc at the bottom, the left half cancels and the right half turns
    /// the words into text in the input box (or cancels where there is no input box).
    public static func at(x: Double, y: Double, width: Double, height: Double, arcHeight: Double = 150, canEdit: Bool) -> VoiceZone {
        guard y < height - arcHeight else { return .send }
        if x < width / 2 || !canEdit { return .cancel }
        return .edit
    }
}

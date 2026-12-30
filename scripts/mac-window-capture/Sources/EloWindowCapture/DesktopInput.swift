import Foundation

enum DesktopInputError: Error, Equatable {
    case invalid
    case unavailable
    case accessibilityRequired
    case busy
    case closed
}

enum InputChannel: String, Sendable {
    case reliable = "input-reliable"
    case realtime = "input-realtime"
}

// MARK: - Input Events

public struct DesktopInputEvent: Codable, Sendable, Equatable {
    public let type: String?       // tap, doubleTap, rightClick, begin, move, end, cancel, hover, scroll, text, key
    public let button: String?     // "home" (ignored gracefully on macOS)
    public let x: Double?
    public let y: Double?
    public let dx: Double?
    public let dy: Double?
    public let text: String?
    public let key: String?
    public let keyCode: Int?
    public let modifiers: [String]?
    public let opId: String?
    public let inputSeq: Int?
    public let gestureId: String?

    public init(
        type: String? = nil,
        button: String? = nil,
        x: Double? = nil,
        y: Double? = nil,
        dx: Double? = nil,
        dy: Double? = nil,
        text: String? = nil,
        key: String? = nil,
        keyCode: Int? = nil,
        modifiers: [String]? = nil,
        opId: String? = nil,
        inputSeq: Int? = nil,
        gestureId: String? = nil
    ) {
        self.type = type
        self.button = button
        self.x = x
        self.y = y
        self.dx = dx
        self.dy = dy
        self.text = text
        self.key = key
        self.keyCode = keyCode
        self.modifiers = modifiers
        self.opId = opId
        self.inputSeq = inputSeq
        self.gestureId = gestureId
    }
}

extension DesktopInputEvent {
    private enum CodingKeys: String, CodingKey {
        case type, button, x, y, dx, dy, text, key, keyCode, modifiers, opId, inputSeq, gestureId
    }

    // Mirror sanitizeDesktopInput. Decode only fields in the selected branch.
    // A missing optional property is allowed, an explicit JSON null is not.
    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        func optional<T: Decodable>(_ key: CodingKeys) throws -> T? {
            fields.contains(key) ? try fields.decode(T.self, forKey: key) : nil
        }
        let type: String? = try optional(.type)
        let button: String? = try optional(.button)
        let pointer = button == nil && type != "text" && type != "key"
        try self.init(
            type: type, button: button,
            x: pointer ? optional(.x) : nil, y: pointer ? optional(.y) : nil,
            dx: type == "scroll" ? optional(.dx) : nil, dy: type == "scroll" ? optional(.dy) : nil,
            text: type == "text" ? optional(.text) : nil,
            key: type == "key" ? optional(.key) : nil,
            keyCode: type == "key" ? optional(.keyCode) : nil,
            modifiers: type == "key" ? optional(.modifiers) : nil,
            opId: optional(.opId), inputSeq: optional(.inputSeq), gestureId: optional(.gestureId)
        )
        try validate()
    }

    var realtime: Bool { type == "move" || type == "hover" }

    func validate(channel: InputChannel? = nil) throws {
        for id in [opId, gestureId].compactMap({ $0 }) {
            guard (1...64).contains(id.utf8.count), id.utf8.allSatisfy({
                (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0)
                    || [45, 46, 58, 95].contains($0)
            }) else { throw DesktopInputError.invalid }
        }
        if let inputSeq, !(0...9_007_199_254_740_991).contains(inputSeq) { throw DesktopInputError.invalid }
        if let channel {
            guard (channel == .realtime) == realtime, inputSeq != nil, opId != nil,
                  button == nil else { throw DesktopInputError.invalid }
            if ["begin", "move", "end", "cancel"].contains(type), gestureId == nil {
                throw DesktopInputError.invalid
            }
        }
        if let button {
            guard button == "home", type == nil else { throw DesktopInputError.invalid }
            return
        }
        switch type {
        case "text":
            guard let text, (1...512).contains(text.utf16.count) else { throw DesktopInputError.invalid }
        case "key":
            guard key != nil || keyCode != nil else { throw DesktopInputError.invalid }
            if let key, !(1...32).contains(key.utf16.count) { throw DesktopInputError.invalid }
            if let keyCode, !(0...255).contains(keyCode) { throw DesktopInputError.invalid }
            if let modifiers {
                var allowed: Set<String> = ["cmd", "shift", "opt", "ctrl"]
                guard modifiers.count <= 4, modifiers.allSatisfy({ allowed.remove($0) != nil })
                else { throw DesktopInputError.invalid }
            }
        case "cancel" where x == nil && y == nil: return
        case "scroll", "tap", "doubleTap", "rightClick", "begin", "move", "end", "cancel", "hover":
            guard let x, let y, (0...1).contains(x), (0...1).contains(y) else { throw DesktopInputError.invalid }
            if type == "scroll" {
                guard let dx, let dy, abs(dx) <= 4000, abs(dy) <= 4000 else { throw DesktopInputError.invalid }
            }
        default: throw DesktopInputError.invalid
        }
    }
}

struct DesktopInputEnvelope: Decodable, Sendable {
    static let maxBytes = 16 * 1024
    static let maxEvents = 32
    let events: [DesktopInputEvent]

    private enum CodingKeys: String, CodingKey { case events }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        if fields.contains(.events) {
            var batch = try fields.nestedUnkeyedContainer(forKey: .events)
            guard let count = batch.count, (1...Self.maxEvents).contains(count) else { throw DesktopInputError.invalid }
            var result = [DesktopInputEvent]()
            while !batch.isAtEnd { result.append(try batch.decode(DesktopInputEvent.self)) }
            events = result
        } else {
            events = [try DesktopInputEvent(from: decoder)]
        }
    }
}

struct InputBudget {
    static let maxPending = 64
    private(set) var pending = 0
    private var tokens = 120.0
    private var last: TimeInterval = 0

    mutating func admit(_ count: Int, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Bool {
        tokens = min(120, tokens + max(0, now - last) * 240)
        last = max(last, now)
        guard count > 0, count <= Self.maxPending - pending, Double(count) <= tokens else { return false }
        tokens -= Double(count)
        pending += count
        return true
    }

    mutating func complete(_ count: Int) { pending -= count }
}

/// One instance per authorized session, shared by both DataChannels and L3.
/// Reliable packets must still be accepted after a newer move arrived first.
struct InputSequencer {
    private var reliable = -1
    private var realtime = -1
    private var active: DesktopInputEvent?
    private var pending: DesktopInputEvent?
    private var recent = Set<String>()
    private var history = [String]()
    private var oldest = 0

    private mutating func remember(_ id: String) -> Bool {
        guard recent.insert(id).inserted else { return false }
        if history.count == 8192 {
            recent.remove(history[oldest])
            history[oldest] = id
            oldest = (oldest + 1) % history.count
        } else {
            history.append(id)
        }
        return true
    }

    mutating func resetGesture() {
        active = nil
        pending = nil
    }

    mutating func route(_ event: DesktopInputEvent) -> [DesktopInputEvent] {
        if let id = event.opId, !remember(id) { return [] }
        if let seq = event.inputSeq {
            guard seq > reliable, seq != realtime else { return [] }
            if event.realtime {
                guard seq > realtime else { return [] }
                realtime = seq
                if event.type == "hover" { pending = nil }
            } else {
                reliable = seq
                if let pending, (pending.inputSeq ?? -1) <= seq { self.pending = nil }
            }
        } else if reliable >= 0 || realtime >= 0 {
            // Once sequencing has started, legacy packets cannot bypass it.
            return []
        }
        switch event.type {
        case "move":
            guard let active, event.gestureId == active.gestureId else {
                pending = event
                return []
            }
        case "begin":
            active = event
            if let pending, pending.gestureId == event.gestureId {
                self.pending = nil
                if pending.inputSeq != nil { return [event, pending] }
            }
        case "end", "cancel":
            if pending?.gestureId == event.gestureId { pending = nil }
            guard let active, active.gestureId == event.gestureId else { return [] }
            self.active = nil
        case "tap", "doubleTap", "rightClick":
            active = nil
        default: break
        }
        return [event]
    }
}

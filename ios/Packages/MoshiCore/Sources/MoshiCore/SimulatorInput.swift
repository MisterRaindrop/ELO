import Foundation

public enum SimulatorInputChannel: String, Sendable {
    case reliable = "input-reliable"
    case realtime = "input-realtime"

    public var isOrdered: Bool { self == .reliable }
    public var maxRetransmits: Int? { self == .realtime ? 0 : nil }
}

public enum SimulatorInputKind: String, CaseIterable, Sendable {
    case begin, move, end, cancel, tap, doubleTap, rightClick, hover, scroll, key, text, home

    public var channel: SimulatorInputChannel {
        self == .move || self == .hover ? .realtime : .reliable
    }

    /// Validate the untrusted event before adding session-owned metadata.
    public static func validate(_ event: [String: JSONValue], desktop: Bool) -> Self? {
        if event["button"] != nil {
            return !desktop && event.count == 1 && event["button"] == "home" ? .home : nil
        }
        guard let type = event["type"]?.string, let kind = Self(rawValue: type) else { return nil }
        switch kind {
        case .home:
            guard !desktop, event.count == 1 else { return nil }
        case .cancel where event.count == 1: break
        case .text:
            guard event.count == 2, let text = event["text"]?.string, (1...512).contains(text.utf16.count) else { return nil }
        case .key:
            guard event.keys.allSatisfy({ ["type", "key", "keyCode", "modifiers"].contains($0) }),
                  event["key"] != nil || event["keyCode"] != nil else { return nil }
            if let key = event["key"] {
                guard let name = key.string, (1...32).contains(name.utf16.count) else { return nil }
            }
            if let code = event["keyCode"] {
                guard let number = code.number, UInt8(exactly: number) != nil else { return nil }
            }
            if let modifiers = event["modifiers"] {
                guard case let .array(values) = modifiers else { return nil }
                var allowed: Set<String> = ["cmd", "shift", "opt", "ctrl"]
                for value in values {
                    guard let name = value.string, allowed.remove(name) != nil else { return nil }
                }
            }
        default:
            guard let x = event["x"]?.number, let y = event["y"]?.number,
                  (0...1).contains(x), (0...1).contains(y) else { return nil }
            if kind == .scroll {
                guard event.count == 5, let dx = event["dx"]?.number, let dy = event["dy"]?.number,
                      abs(dx) <= 4000, abs(dy) <= 4000 else { return nil }
            } else if event.count != 3 { return nil }
        }
        return kind
    }
}

/// Immutable operation identity. Rebinding a pending release to another generation
/// must never mint a second opId or advance inputSeq.
public struct SimulatorInputPacket: Equatable, Sendable {
    public let kind: SimulatorInputKind
    public let inputSeq: UInt64
    public let opId: String
    public let gestureId: String?
    public let event: [String: JSONValue]
    public var channel: SimulatorInputChannel { kind.channel }

    public func payload(generation: Int, legacy: Bool = false) -> JSONValue {
        var body = event
        if legacy && kind == .cancel { body["type"] = "end" }
        body["inputSeq"] = .number(Double(inputSeq))
        body["opId"] = .string(opId)
        if let gestureId { body["gestureId"] = .string(gestureId) }
        if generation > 0 { body["generation"] = .number(Double(generation)) }
        return .object(body)
    }
}

/// One instance per simulatorID, retained across ICE restarts and transport switches.
public struct SimulatorInputSequencer: Sendable {
    private let desktop: Bool
    private var sequence: UInt64 = 0
    private var gesture: SimulatorInputPacket?
    private var recent: Set<String> = []
    private var history: [String] = []
    private var oldest = 0

    public init(desktop: Bool) { self.desktop = desktop }

    public mutating func make(_ event: [String: JSONValue], opId: String = UUID().uuidString) -> SimulatorInputPacket? {
        guard (1...64).contains(opId.utf8.count),
              opId.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
                  || [45, 46, 58, 95].contains($0) }), !recent.contains(opId),
              sequence < 9_007_199_254_740_991,
              let kind = SimulatorInputKind.validate(event, desktop: desktop) else { return nil }
        let gestureId: String?
        switch kind {
        case .begin:
            guard gesture == nil else { return nil }
            gestureId = UUID().uuidString
        case .move, .cancel, .end:
            guard let current = gesture else { return nil }
            gestureId = current.gestureId
        default: gestureId = nil
        }
        sequence += 1
        if history.count == 1024 {
            recent.remove(history[oldest])
            history[oldest] = opId
            oldest = (oldest + 1) % history.count
        } else {
            history.append(opId)
        }
        recent.insert(opId)
        var event = event
        if kind == .cancel, event["x"] == nil {
            event["x"] = gesture?.event["x"]
            event["y"] = gesture?.event["y"]
        }
        let packet = SimulatorInputPacket(kind: kind, inputSeq: sequence, opId: opId, gestureId: gestureId,
                                          event: kind == .home ? ["button": "home"] : event)
        if kind == .begin || kind == .move { gesture = packet }
        if kind == .cancel || kind == .end { gesture = nil }
        return packet
    }

    /// Drain once. Hold the returned release until the replacement path is confirmed.
    public mutating func disconnected() -> SimulatorInputPacket? {
        guard var event = gesture?.event else { return nil }
        event["type"] = "end"
        return make(event)
    }
}

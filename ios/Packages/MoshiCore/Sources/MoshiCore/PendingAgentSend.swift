import Foundation

/// An outgoing message waiting for its echo in the Agent transcript.
public struct PendingAgentSend: Codable, Equatable, Sendable {
    public let text: String
    /// Set when the Mac's response did not confirm delivery.
    public var unconfirmed = false
    public private(set) var reads = 0

    public static let unconfirmedReads = 10
    public static let confirmedReads = 4

    // The mobile bridge caps user transcript events at this many UTF-16 units.
    private static let transcriptTextLimit = 24_000
    private let earlierUserIDs: Set<String>
    private let normalizedText: String

    public init(text: String, before entries: [AgentTranscriptEntry]) {
        self.text = text
        earlierUserIDs = Set(entries.lazy.filter { $0.kind == "user" }.map(\.id))
        normalizedText = Self.normalized(text)
    }

    // Derive the comparison text again instead of persisting a second copy
    // or trusting a stale normalized value after an upgrade.
    private enum CodingKeys: CodingKey { case text, unconfirmed, reads, earlierUserIDs }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        text = try values.decode(String.self, forKey: .text)
        normalizedText = Self.normalized(text)
        earlierUserIDs = try values.decode(Set<String>.self, forKey: .earlierUserIDs)
        unconfirmed = try values.decode(Bool.self, forKey: .unconfirmed)
        reads = max(0, try values.decode(Int.self, forKey: .reads))
    }

    public enum Outcome: Equatable, Sendable {
        case waiting, arrived, handBack, drop
    }

    /// Call only after a successful read of the available transcript.
    public mutating func check(_ entries: [AgentTranscriptEntry]) -> Outcome {
        if reads < Int.max { reads += 1 }
        if !normalizedText.isEmpty && entries.reversed().contains(where: matches) { return .arrived }
        if unconfirmed { return reads >= Self.unconfirmedReads ? .handBack : .waiting }
        return reads >= Self.confirmedReads ? .drop : .waiting
    }

    private func matches(_ entry: AgentTranscriptEntry) -> Bool {
        guard entry.kind == "user", !entry.id.isEmpty, !earlierUserIDs.contains(entry.id) else { return false }
        if entry.text == text { return true }
        let echo = Self.normalized(entry.text)
        if echo == normalizedText { return true }

        let clipped = entry.text.utf16.count == Self.transcriptTextLimit
        if clipped && text.utf16.count > Self.transcriptTextLimit {
            let sentPrefix = String(decoding: text.utf16.prefix(Self.transcriptTextLimit), as: UTF16.self)
            if echo == Self.normalized(sentPrefix) { return true }
        }

        // Codex can echo the binding marker appended by the Mac. The bridge can clip the marker.
        guard echo.hasPrefix(normalizedText) else { return false }
        let suffix = echo.dropFirst(normalizedText.count).utf8
        let marker = "[moshi:############]".utf8
        let hexDigits = "0123456789abcdef".utf8
        guard suffix.count <= marker.count, clipped || suffix.count == marker.count else { return false }
        return zip(suffix, marker).allSatisfy { byte, pattern in
            pattern == UInt8(ascii: "#") ? hexDigits.contains(byte) : byte == pattern
        }
    }

    /// Transcript text may rewrap or trim the submitted text.
    static func normalized(_ text: String) -> String {
        String(text.unicodeScalars.filter { !CharacterSet.whitespacesAndNewlines.contains($0) })
    }
}

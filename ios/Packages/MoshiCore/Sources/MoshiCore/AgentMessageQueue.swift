import Foundation

public enum QueuePriority: String, Codable, Sendable {
    case normal, steer
}

public struct QueuedAgentMessage: Identifiable, Codable, Equatable, Sendable {
    public var id: String
    public var text: String
    public var createdAt: Date
    /// Set when delivery failed or was uncertain. A failed head stops the
    /// queue until the user retries, edits or removes it.
    public var failure: String?
    /// A durable transfer may have written its draft before the queue entry
    /// was removed. Only explicit completion or deletion is safe on restart.
    public var movingToDraft: Bool?
    /// Older queues omit this value. Nil has normal priority.
    public var priority: QueuePriority?
    /// A message approved for a particular Guest Link must stay on that transcript.
    public var transcriptIdentity: String?
    public var scope: ConversationScope?

    public func matches(_ target: ConversationScope) -> Bool {
        target.isAgent && scope == target && transcriptIdentity == target.transcriptIdentity
    }
    public init(id: String = UUID().uuidString, text: String, createdAt: Date = .now, transcriptIdentity: String? = nil) {
        self.id = id; self.text = text; self.createdAt = createdAt
        self.transcriptIdentity = transcriptIdentity
    }
}

/// Messages written while the Agent is busy, delivered one per turn. The Mac
/// rejects a send whose hook sequence is stale; this queue additionally waits
/// for the sequence to move after each delivery so two queued messages are
/// never typed into the same turn.
public struct AgentMessageQueue: Codable, Equatable, Sendable {
    public static let unconfirmedDelivery = "发送结果未确认，请查看原会话后决定重试或删除。"
    public var macFingerprint: String
    public var messages: [QueuedAgentMessage] = []
    public var lastSentSequence: Int?
    public var lastSentIdentity: String?
    public init(macFingerprint: String) { self.macFingerprint = macFingerprint }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        macFingerprint = try values.decode(String.self, forKey: .macFingerprint)
        lastSentSequence = try values.decodeIfPresent(Int.self, forKey: .lastSentSequence)
        lastSentIdentity = try values.decodeIfPresent(String.self, forKey: .lastSentIdentity)
        // A repeated record is the same operation. Two identical texts with
        // different IDs are intentional and must both survive a restart.
        let saved = try values.decode([QueuedAgentMessage].self, forKey: .messages)
        var indices: [String: Int] = [:]
        for var message in saved {
            if let index = indices[message.id] {
                if messages[index] == message { continue }
                // Conflicting records must not silently lose text or bypass a
                // failed send. Keep both for an explicit decision in the UI.
                let warning = "本地发送记录冲突，请先核对会话后再重试或删除。"
                messages[index].failure = warning
                message.failure = warning
                message.id = UUID().uuidString
            }
            indices[message.id] = messages.count
            messages.append(message)
        }
    }

    /// Never infer an original destination from the current pane.
    public func next(state: String, sequence: Int, in target: ConversationScope) -> QueuedAgentMessage? {
        guard state == "idle", let head = messages.first, head.failure == nil, head.movingToDraft != true, head.matches(target) else { return nil }
        if let last = lastSentSequence, lastSentIdentity == nil || lastSentIdentity == target.transcriptIdentity,
           sequence <= last { return nil }
        return head
    }

    public mutating func enqueue(_ text: String, in target: ConversationScope) {
        guard target.isAgent, text.contains(where: { !$0.isWhitespace }) else { return }
        var message = QueuedAgentMessage(text: text, transcriptIdentity: target.transcriptIdentity)
        message.scope = target
        messages.append(message)
    }

    public mutating func delivered(_ id: String, atSequence sequence: Int) {
        // A late duplicate acknowledgement must not reopen or block a newer turn.
        guard let item = messages.first(where: { $0.id == id }) else { return }
        lastSentIdentity = item.transcriptIdentity
        messages.removeAll { $0.id == id }
        lastSentSequence = sequence
    }
    public mutating func failed(_ id: String, reason: String) {
        if let index = messages.firstIndex(where: { $0.id == id }) { messages[index].failure = reason }
    }
    public mutating func beginDraftTransfer(_ id: String) {
        guard let index = messages.firstIndex(where: { $0.id == id }) else { return }
        messages[index].movingToDraft = true
        messages[index].failure = "已暂停，请核对草稿后完成转移或删除。"
    }

    public mutating func retry(_ id: String) {
        guard let index = messages.firstIndex(where: { $0.id == id }), messages[index].movingToDraft != true else { return }
        messages[index].failure = nil
    }
    /// An edited message is eligible for delivery again. Blank or unchanged edits are ignored.
    @discardableResult public mutating func edit(id: String, text: String) -> Bool {
        guard text.contains(where: { !$0.isWhitespace }),
              let index = messages.firstIndex(where: { $0.id == id }),
              messages[index].movingToDraft != true, messages[index].text != text else { return false }
        messages[index].text = text
        messages[index].failure = nil
        return true
    }

    /// Moves an item ahead of other queued items, keeping a failed or in-flight head in place.
    public mutating func promoteToNext(id: String, inFlightID: String? = nil) {
        guard let index = messages.firstIndex(where: { $0.id == id }) else { return }
        promote(at: index, inFlightID: inFlightID)
    }

    /// Marks an item for steering and promotes it for the next eligible idle turn.
    public mutating func markSteer(id: String, inFlightID: String? = nil) {
        guard let index = messages.firstIndex(where: { $0.id == id }) else { return }
        messages[index].priority = .steer
        promote(at: index, inFlightID: inFlightID)
    }

    private mutating func promote(at index: Int, inFlightID: String?) {
        let head = messages[0]
        let destination = head.failure != nil || head.id == inFlightID ? 1 : 0
        guard index > destination else { return }
        let message = messages.remove(at: index)
        messages.insert(message, at: destination)
    }

    @discardableResult public mutating func remove(id: String) -> QueuedAgentMessage? {
        remove(id)
    }

    @discardableResult public mutating func remove(_ id: String) -> QueuedAgentMessage? {
        guard let index = messages.firstIndex(where: { $0.id == id }) else { return nil }
        return messages.remove(at: index)
    }
}

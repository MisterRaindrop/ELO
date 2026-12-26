import Foundation

/// A retry can reuse both keys only for the same operation. Older bridges
/// deduplicate create-and-send by draftId before looking at clientMessageId.
public struct DailyChatSubmission: Equatable, Sendable {
    public let scope: ConversationScope
    public let revision: Int
    public let payload: [String: JSONValue]
    public let messageID: String
    public let draftID: String?

    public init(scope: ConversationScope, revision: Int, payload: [String: JSONValue], retry: Self?) {
        self.scope = scope
        self.revision = revision
        self.payload = payload
        if let retry, retry.scope == scope, retry.revision == revision, retry.payload == payload {
            messageID = retry.messageID
            draftID = retry.draftID
        } else {
            messageID = UUID().uuidString
            draftID = payload["chatId"] == nil ? UUID().uuidString.lowercased() : nil
        }
    }

    public var request: JSONValue {
        var input = payload
        input["clientMessageId"] = .string(messageID)
        if let draftID { input["draftId"] = .string(draftID) }
        return .object(input)
    }

    public func canClear(scope: ConversationScope, revision: Int, payload: [String: JSONValue],
                         echoedMessageID: String?) -> Bool {
        self.scope == scope && self.revision == revision && self.payload == payload
            && (echoedMessageID == nil || echoedMessageID == messageID)
    }
}

import Foundation

/// Immutable until the Mac confirms the result, and cached per paired Mac.
public struct TaskCreationDraft: Codable, Equatable, Sendable {
    public let operationID: String
    public let deviceID: String
    public let title: String
    public let note: String
    public let stageID: String
    public let priority: String
    public let repo: String
    public let completed: Bool
    public let checklist: [TaskChecklist]
    public let sessionID: String

    public init(deviceID: String, title: String, note: String, stageID: String, priority: String,
                repo: String, completed: Bool, checklist: [TaskChecklist], sessionID: String) {
        operationID = UUID().uuidString; self.deviceID = deviceID
        self.title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        self.note = note; self.stageID = stageID; self.priority = priority; self.repo = repo
        self.completed = completed; self.checklist = checklist; self.sessionID = sessionID
    }
    public var input: JSONValue {
        ["operationId": .string(operationID), "task": [
            "title": .string(title), "description": .string(note), "stage": .string(stageID),
            "priority": .string(priority), "repo": .string(repo), "completed": .bool(completed),
            "sessionId": .string(sessionID),
            "checklist": .array(checklist.map { ["id": .string($0.id), "title": .string($0.title), "done": .bool($0.done)] }),
        ]]
    }
}

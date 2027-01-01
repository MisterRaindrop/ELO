import Foundation
import MoshiCore

@MainActor enum GlobalSearchClient {
    static func isSupported(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:global-search")
    }

    static func search(store: WorkspaceStore, query: String, limit: Int = 25) async throws -> GlobalSearchResponse {
        try await store.command(
            "mobile:global-search",
            input: ["query": .string(query), "limit": .number(Double(limit))],
            as: GlobalSearchResponse.self
        )
    }
}

@MainActor enum SessionHandoffClient {
    static func supportsSummary(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:thread-summary")
    }

    static func supportsHandoff(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:session-handoff")
    }

    static func supportsIssueLaunch(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:issue-thread-launch")
    }

    static func summarizeThread(store: WorkspaceStore, sessionID: String) async throws -> ThreadSummaryResponse {
        try await store.command(
            "mobile:thread-summary", input: ["sessionId": .string(sessionID)], as: ThreadSummaryResponse.self
        )
    }

    static func handoff(
        store: WorkspaceStore, sessionID: String, targetAgentType: String? = nil, extraInstruction: String? = nil
    ) async throws -> SessionHandoffResponse {
        var input: [String: JSONValue] = ["sessionId": .string(sessionID)]
        if let targetAgentType, !targetAgentType.isEmpty { input["targetAgentType"] = .string(targetAgentType) }
        if let extraInstruction, !extraInstruction.isEmpty { input["extraInstruction"] = .string(extraInstruction) }
        return try await launch(store: store, command: "mobile:session-handoff", input: .object(input))
    }

    static func launchIssueThread(
        store: WorkspaceStore, hostID: String, directory: String, kind: String, number: Int, title: String,
        body: String? = nil, comments: [[String: String]] = [], branch: String? = nil, createWorktree: Bool = false,
        agentType: String? = nil
    ) async throws -> IssueThreadLaunchResponse {
        var input: [String: JSONValue] = [
            "hostId": .string(hostID), "directory": .string(directory), "kind": .string(kind),
            "number": .number(Double(number)), "title": .string(title), "createWorktree": .bool(createWorktree),
        ]
        if let body, !body.isEmpty { input["body"] = .string(body) }
        if !comments.isEmpty { input["comments"] = .array(comments.map { .object($0.mapValues(JSONValue.string)) }) }
        if let branch, !branch.isEmpty { input["branch"] = .string(branch) }
        if let agentType, !agentType.isEmpty { input["agentType"] = .string(agentType) }
        return try await launch(store: store, command: "mobile:issue-thread-launch", input: .object(input))
    }

    private static func launch<Result: Decodable & Sendable>(
        store: WorkspaceStore, command: String, input: JSONValue
    ) async throws -> Result {
        let requestID = UUID().uuidString
        let client = store.macClient
        do {
            return try await store.command(command, input: input, requestID: requestID)
        } catch let error as MacError where error.code == "operation_pending" && store.macClient === client {
            try Task.checkCancellation()
            return try await store.command(command, input: input, requestID: requestID)
        }
    }
}

@MainActor enum ProjectScriptsClient {
    struct GitContext: Decodable, Sendable {
        struct Change: Decodable, Sendable { let path: String }
        let repositoryPath: String?
        let branch: String?
        let detached: Bool?
        let changes: [Change]
    }

    static func isSupported(_ store: WorkspaceStore) -> Bool {
        store.capabilities.contains("mobile:project-scripts")
    }

    static func list(store: WorkspaceStore, hostID: String, directory: String) async throws -> ProjectScriptsResponse {
        try await store.command(
            "mobile:project-scripts",
            input: ["hostId": .string(hostID), "directory": .string(directory)],
            as: ProjectScriptsResponse.self
        )
    }

    static func gitContext(store: WorkspaceStore, hostID: String, directory: String) async throws -> GitContext {
        try await store.command(
            "remote-git:inspect",
            input: ["hostId": .string(hostID), "directory": .string(directory)],
            as: GitContext.self
        )
    }

    static func terminalCommand(_ command: String, directory: String) -> String {
        func quote(_ word: String) -> String {
            "'" + word.replacingOccurrences(of: "'", with: "'\\''") + "'"
        }
        return "sh -c 'cd -- \"$1\" && exec sh -c \"$2\"' moshi-project \(quote(directory)) \(quote(command))"
    }
}

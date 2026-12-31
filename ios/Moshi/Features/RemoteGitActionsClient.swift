import Foundation
import MoshiCore

public struct RemoteGitCommitResult: Decodable, Equatable, Sendable {
    public let hash: String
    public let summary: String
    public let branch: String
}

public struct RemoteGitPushResult: Decodable, Equatable, Sendable {
    public let branch: String
    public let output: String
}

public struct RemoteGitPullRequestResult: Decodable, Equatable, Sendable {
    public let url: URL
    public let title: String
}

public struct RemoteGitBranch: Decodable, Identifiable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let isRemote: Bool
    public let isCurrent: Bool
}

public struct RemoteGitBranchesResult: Decodable, Identifiable, Equatable, Sendable {
    public var id: String { current }
    public let current: String
    public let branches: [RemoteGitBranch]
}

public struct RemotePullRequestSummary: Decodable, Identifiable, Equatable, Sendable {
    public var id: Int { number }
    public let number: Int
    public let title: String
    public let state: String
    public let isDraft: Bool
    public let url: URL?
    public let headRefName: String
    public let baseRefName: String
    public let author: String
    public let updatedAt: String
    public let additions: Int
    public let deletions: Int

    private enum CodingKeys: String, CodingKey {
        case number, title, state, isDraft, url, headRefName, baseRefName, author, updatedAt, additions, deletions
    }

    private struct Author: Decodable, Sendable {
        let login: String
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        number = try values.decode(Int.self, forKey: .number)
        title = try values.decode(String.self, forKey: .title)
        state = try values.decode(String.self, forKey: .state)
        isDraft = try values.decode(Bool.self, forKey: .isDraft)
        url = try? values.decode(URL.self, forKey: .url)
        headRefName = try values.decode(String.self, forKey: .headRefName)
        baseRefName = try values.decode(String.self, forKey: .baseRefName)
        author = (try? values.decode(String.self, forKey: .author))
            ?? (try? values.decode(Author.self, forKey: .author))?.login
            ?? ""
        updatedAt = try values.decode(String.self, forKey: .updatedAt)
        additions = try values.decode(Int.self, forKey: .additions)
        deletions = try values.decode(Int.self, forKey: .deletions)
    }
}

public struct RemoteFileSearchHit: Decodable, Identifiable, Equatable, Sendable {
    public var id: String { path }
    public let path: String
    public let relativePath: String
    public let name: String
}

public struct AgentHistoryItem: Equatable, Identifiable, Sendable {
    public var id: String { "\(hostID):\(agentType):\(sessionID)" }
    public let sessionID: String
    public let hostID: String
    public let directory: String?
    public let agentType: String
    public let title: String
    public let updatedAt: Date

    public init(
        sessionID: String, hostID: String, directory: String?, agentType: String, title: String, updatedAt: Date
    ) {
        self.sessionID = sessionID
        self.hostID = hostID
        self.directory = directory
        self.agentType = agentType
        self.title = title
        self.updatedAt = updatedAt
    }
}

public struct AgentHistoryLaunchResult: Decodable, Equatable, Sendable {
    /// A kept terminal can exist even when delivering the agent command failed.
    public let ok: Bool
    public private(set) var sessionID: String
    public let agent: String
    public let directory: String
    public let launch: String
    public let launchError: String?

    @MainActor fileprivate func canonical(on hostID: String, store: WorkspaceStore) -> Self {
        var mapped = self
        mapped.sessionID = store.canonicalSessionID(sessionID, on: hostID)
        return mapped
    }

    private enum CodingKeys: String, CodingKey {
        case ok, agent, directory, launch, launchError
        case sessionID = "sessionId"
    }
}

@MainActor public enum RemoteGitActionsClient {
    private enum Command: String {
        case commit = "remote-git:commit"
        case push = "remote-git:push"
        case createPR = "remote-git:create-pr"
        case branches = "remote-git:branches"
        case checkout = "remote-git:checkout"
        case stage = "remote-git:stage"
        case discard = "remote-git:discard"
        case listPRs = "remote-git:pr-list"
        case mergePR = "remote-git:pr-merge"
        case searchFiles = "remote-files:search"
        case history = "mobile:agent-history"
        case resume = "mobile:session-resume"
        case fork = "mobile:session-fork"
        case sessionChat = "mobile:session-chat"
    }

    public static func canCommit(store: WorkspaceStore, hostID: String? = nil) -> Bool { supports(.commit, store: store, hostID: hostID) }
    public static func canPush(store: WorkspaceStore, hostID: String? = nil) -> Bool { supports(.push, store: store, hostID: hostID) }
    public static func canCreatePR(store: WorkspaceStore, hostID: String? = nil) -> Bool { supports(.createPR, store: store, hostID: hostID) }
    public static func canManageBranches(store: WorkspaceStore, hostID: String? = nil) -> Bool {
        supports(.branches, store: store, hostID: hostID) && supports(.checkout, store: store, hostID: hostID)
    }
    public static func canStageOrDiscard(store: WorkspaceStore, hostID: String? = nil) -> Bool {
        supports(.stage, store: store, hostID: hostID) && supports(.discard, store: store, hostID: hostID)
    }
    public static func canListPRs(store: WorkspaceStore, hostID: String? = nil) -> Bool { supports(.listPRs, store: store, hostID: hostID) }
    public static func canMergePR(store: WorkspaceStore, hostID: String? = nil) -> Bool { supports(.mergePR, store: store, hostID: hostID) }
    public static func canSearchFiles(store: WorkspaceStore, hostID: String? = nil) -> Bool { supports(.searchFiles, store: store, hostID: hostID) }
    public static func canBrowseHistory(store: WorkspaceStore, hostID: String? = nil) -> Bool {
        supports(.history, store: store, hostID: hostID) || (store.isFederated && canResumeHistory(store: store, hostID: hostID))
    }
    public static func canResumeHistory(store: WorkspaceStore, hostID: String? = nil) -> Bool { supports(.resume, store: store, hostID: hostID) }
    public static func canFork(store: WorkspaceStore, hostID: String? = nil) -> Bool { supports(.fork, store: store, hostID: hostID) }

    @discardableResult public static func commit(
        store: WorkspaceStore, hostID: String, path: String, message: String, paths: [String] = [], stageAll: Bool = false
    ) async throws -> RemoteGitCommitResult {
        try await execute(.commit, store: store, input: [
            "hostId": .string(hostID), "path": .string(path), "message": .string(message),
            "paths": .array(paths.map(JSONValue.string)), "stageAll": .bool(stageAll)
        ])
    }

    @discardableResult public static func push(
        store: WorkspaceStore, hostID: String, path: String, setUpstream: Bool = false
    ) async throws -> RemoteGitPushResult {
        try await execute(.push, store: store, input: [
            "hostId": .string(hostID), "path": .string(path), "setUpstream": .bool(setUpstream)
        ])
    }

    @discardableResult public static func createPR(
        store: WorkspaceStore, hostID: String, path: String,
        title: String, body: String = "", base: String? = nil, draft: Bool = false
    ) async throws -> RemoteGitPullRequestResult {
        var input: [String: JSONValue] = [
            "hostId": .string(hostID), "path": .string(path), "title": .string(title),
            "body": .string(body), "draft": .bool(draft)
        ]
        if let base { input["base"] = .string(base) }
        return try await execute(.createPR, store: store, input: .object(input))
    }

    public static func fetchBranches(store: WorkspaceStore, hostID: String, path: String) async throws -> RemoteGitBranchesResult {
        try await execute(.branches, store: store, input: ["hostId": .string(hostID), "path": .string(path)])
    }

    @discardableResult public static func checkoutBranch(
        store: WorkspaceStore, hostID: String, path: String, branch: String, create: Bool = false
    ) async throws -> String {
        let result: CheckoutResponse = try await execute(.checkout, store: store, input: [
            "hostId": .string(hostID), "path": .string(path), "branch": .string(branch), "create": .bool(create)
        ])
        return result.branch
    }

    public static func setFileStaged(
        store: WorkspaceStore, hostID: String, path: String, filePath: String, staged: Bool
    ) async throws {
        _ = try await command(.stage, store: store, input: [
            "hostId": .string(hostID), "path": .string(path), "filePath": .string(filePath), "staged": .bool(staged)
        ])
    }

    public static func discardFile(
        store: WorkspaceStore, hostID: String, path: String, filePath: String, untracked: Bool
    ) async throws {
        _ = try await command(.discard, store: store, input: [
            "hostId": .string(hostID), "path": .string(path), "filePath": .string(filePath), "untracked": .bool(untracked)
        ])
    }

    public static func fetchPullRequests(
        store: WorkspaceStore, hostID: String, path: String, state: String = "open", limit: Int = 30
    ) async throws -> [RemotePullRequestSummary] {
        let result: PullRequestsResponse = try await execute(.listPRs, store: store, input: [
            "hostId": .string(hostID), "path": .string(path), "state": .string(state), "limit": .number(Double(limit))
        ])
        return result.prs
    }

    @discardableResult public static func mergePullRequest(
        store: WorkspaceStore, hostID: String, path: String, number: Int, method: String = "merge"
    ) async throws -> String {
        let result: MergePullRequestResponse = try await execute(.mergePR, store: store, input: [
            "hostId": .string(hostID), "path": .string(path), "number": .number(Double(number)), "method": .string(method)
        ])
        return result.output
    }

    public static func searchFiles(
        store: WorkspaceStore, hostID: String, directory: String, query: String, limit: Int = 40
    ) async throws -> [RemoteFileSearchHit] {
        let result: FileSearchResponse = try await execute(.searchFiles, store: store, input: [
            "hostId": .string(hostID), "directory": .string(directory), "query": .string(query), "limit": .number(Double(limit))
        ])
        return result.files
    }

    public static func fetchAgentHistory(
        store: WorkspaceStore, hostID: String, directory: String? = nil, limit: Int = 40
    ) async throws -> [AgentHistoryItem] {
        // Core projects both standalone transcripts and active agent bindings into /v1/snapshot.
        if store.isFederated, !supports(.history, store: store, hostID: hostID) {
            try require(.resume, store: store, hostID: hostID)
            var seen = Set<String>()
            let items = store.sessions.compactMap { session -> AgentHistoryItem? in
                guard session.hostID == hostID, directory == nil || directory == session.directory,
                      let transcript = store.directTranscriptID(for: session),
                      let agent = transcript.split(separator: ":").first, seen.insert(transcript).inserted else { return nil }
                return AgentHistoryItem(sessionID: transcript, hostID: hostID, directory: session.directory,
                                        agentType: String(agent), title: SessionTitleStore.shared.resolvedTitle(for: session),
                                        updatedAt: session.activityDate ?? .distantPast)
            }
            return Array(items.sorted { $0.updatedAt > $1.updatedAt }.prefix(max(0, limit)))
        }
        var input: [String: JSONValue] = ["hostId": .string(hostID), "limit": .number(Double(limit))]
        if let directory { input["directory"] = .string(directory) }
        let history: HistoryResponse = try await execute(.history, store: store, input: .object(input))
        return try history.sessions.map { record in
            let date = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(record.updatedAt))
                ?? (try? Date.ISO8601FormatStyle().parse(record.updatedAt))
            guard let date else { throw MacError.invalidResponse }
            return AgentHistoryItem(sessionID: record.id, hostID: hostID, directory: record.directory,
                                    agentType: record.agent, title: record.title, updatedAt: date)
        }
    }

    @discardableResult public static func resumeHistorySession(
        store: WorkspaceStore, item: AgentHistoryItem
    ) async throws -> AgentHistoryLaunchResult {
        let input: JSONValue = [
            "hostId": .string(item.hostID), "sessionId": .string(item.sessionID), "agent": .string(item.agentType)
        ]
        if store.isFederated {
            let result = try await store.resumeDirectSession(hostID: item.hostID, transcriptID: item.sessionID,
                                                             agent: item.agentType)
            return AgentHistoryLaunchResult(ok: result.launchError == nil,
                sessionID: result.sessionId, agent: item.agentType,
                directory: result.directory ?? item.directory ?? "", launch: result.launch ?? "started", launchError: result.launchError)
        }
        let result: AgentHistoryLaunchResult = try await execute(.resume, store: store, input: input)
        return result.canonical(on: item.hostID, store: store)
    }

    /// Resolves a workspace session to the native transcript ID before forking it.
    /// The bridge receives the branch name when supplied. A native history fork
    /// can succeed even on a Mac that does not support creating a named Git branch.
    @discardableResult public static func forkSession(
        store: WorkspaceStore, sessionID: String, branchName: String? = nil
    ) async throws -> AgentHistoryLaunchResult {
        try require(.fork, store: store)
        guard let session = store.session(sessionID) else { throw MacError.server("找不到要分叉的会话。") }
        let client = store.client(forSessionID: sessionID)
        let transcript = try await command(.sessionChat, store: store, input: [
            "hostId": .string(session.hostID), "sessionId": .string(sessionID),
            "cursor": .string(#"{"positionOnly":true}"#)
        ])
        try Task.checkCancellation()
        guard store.client(forSessionID: sessionID) === client else { throw MacError.disconnected }
        guard transcript["available"].bool,
              let nativeID = transcript["agentSessionID"].string, !nativeID.isEmpty,
              let agent = transcript["agent"].string, !agent.isEmpty else {
            throw MacError.server(transcript["reason"].string ?? "无法识别此会话的 Agent 记录。")
        }
        return try await fork(store: store, hostID: session.hostID, nativeID: nativeID, agent: agent, branchName: branchName)
    }

    @discardableResult public static func forkSession(
        store: WorkspaceStore, item: AgentHistoryItem, branchName: String? = nil
    ) async throws -> AgentHistoryLaunchResult {
        try await fork(store: store, hostID: item.hostID, nativeID: item.sessionID, agent: item.agentType, branchName: branchName)
    }

    private static func fork(
        store: WorkspaceStore, hostID: String, nativeID: String, agent: String, branchName: String?
    ) async throws -> AgentHistoryLaunchResult {
        var input: [String: JSONValue] = ["hostId": .string(hostID), "sessionId": .string(nativeID), "agent": .string(agent)]
        if let branchName { input["branchName"] = .string(branchName) }
        let result: AgentHistoryLaunchResult = try await execute(.fork, store: store, input: .object(input))
        return result.canonical(on: hostID, store: store)
    }

    private struct CheckoutResponse: Decodable, Sendable {
        let branch: String
    }

    private struct PullRequestsResponse: Decodable, Sendable {
        let prs: [RemotePullRequestSummary]
    }

    private struct MergePullRequestResponse: Decodable, Sendable {
        let output: String
    }

    private struct FileSearchResponse: Decodable, Sendable {
        let files: [RemoteFileSearchHit]
    }

    private struct HistoryResponse: Decodable, Sendable {
        let sessions: [HistoryRecord]
    }

    private struct HistoryRecord: Decodable, Sendable {
        let id: String
        let directory: String?
        let agent: String
        let title: String
        let updatedAt: String
    }

    private static func supports(_ command: Command, store: WorkspaceStore, hostID: String? = nil) -> Bool {
        guard store.isRemote else { return false }
        if let hostID { return store.supports(command: command.rawValue, forHostID: hostID) }
        return store.capabilities.contains(command.rawValue)
    }

    private static func require(_ command: Command, store: WorkspaceStore, hostID: String? = nil) throws {
        guard store.isRemote else { throw MacError.disconnected }
        guard supports(command, store: store, hostID: hostID) else {
            throw MacError.server(store.isFederated ? "所选主机当前不支持此操作。" : "当前 Mac 的手机连接服务不支持此操作，请更新 ELO。")
        }
    }

    private static func command(_ command: Command, store: WorkspaceStore, input: JSONValue) async throws -> JSONValue {
        try require(command, store: store, hostID: input["hostId"].string)
        return try await store.command(command.rawValue, input: input)
    }

    private static func execute<Result: Decodable & Sendable>(_ name: Command, store: WorkspaceStore, input: JSONValue) async throws -> Result {
        try require(name, store: store, hostID: input["hostId"].string)
        let result = try await store.command(name.rawValue, input: input, as: DecodedRemoteCommandResult<Result>.self)
        return try result.get()
    }
}

/// Defer reporting a malformed result until the store applies the accompanying workspace update.
struct DecodedRemoteCommandResult<Value: Decodable & Sendable>: Decodable, Sendable {
    private let value: Value?

    init(from decoder: any Decoder) throws {
        value = try? decoder.singleValueContainer().decode(Value.self)
    }

    func get() throws -> Value {
        guard let value else { throw MacError.invalidResponse }
        return value
    }
}

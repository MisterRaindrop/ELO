import Foundation

public enum TrackerProvider: String, Codable, CaseIterable, Identifiable, Sendable {
    case github, gitlab, linear, jira

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .github: "GitHub"
        case .gitlab: "GitLab"
        case .linear: "Linear"
        case .jira: "Jira"
        }
    }
}

public enum TrackerItemKind: String, Codable, Sendable { case issue, pr, mr }
public enum TrackerItemFilter: String, Sendable { case all, issue, pr, mr }
public enum TrackerStateFilter: String, Sendable { case open, all }

public struct TrackerSourceStatus: Codable, Equatable, Identifiable, Sendable {
    public var id: String { provider.rawValue }
    public let provider: TrackerProvider
    public let label: String
    public let configured: Bool
    public let detail: String?
    public let reason: String?

    public init(provider: TrackerProvider, label: String, configured: Bool, detail: String? = nil, reason: String? = nil) {
        self.provider = provider
        self.label = label
        self.configured = configured
        self.detail = detail
        self.reason = reason
    }
}

public struct TrackerSourcesResponse: Codable, Equatable, Sendable {
    public let detectedProvider: TrackerProvider?
    public let sources: [TrackerSourceStatus]

    public init(detectedProvider: TrackerProvider? = nil, sources: [TrackerSourceStatus]) {
        self.detectedProvider = detectedProvider
        self.sources = sources
    }
}

public struct TrackerComment: Codable, Equatable, Identifiable, Sendable {
    public var id: String { "\(author ?? "")-\(createdAt ?? "")-\(body.prefix(32))" }
    public let author: String?
    public let body: String
    public let createdAt: String?

    public init(author: String? = nil, body: String, createdAt: String? = nil) {
        self.author = author
        self.body = body
        self.createdAt = createdAt
    }
}

public struct TrackerItem: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let provider: TrackerProvider
    public let kind: TrackerItemKind
    public let identifier: String
    public let number: Int?
    public let title: String
    public let body: String?
    public let state: String
    public let author: String?
    public let labels: [String]
    public let branch: String?
    public let url: String?
    public let updatedAt: String?
    public let commentCount: Int
    public let comments: [TrackerComment]

    public init(
        id: String, provider: TrackerProvider, kind: TrackerItemKind, identifier: String, number: Int? = nil,
        title: String, body: String? = nil, state: String = "open", author: String? = nil, labels: [String] = [],
        branch: String? = nil, url: String? = nil, updatedAt: String? = nil, commentCount: Int = 0,
        comments: [TrackerComment] = []
    ) {
        self.id = id
        self.provider = provider
        self.kind = kind
        self.identifier = identifier
        self.number = number
        self.title = title
        self.body = body
        self.state = state
        self.author = author
        self.labels = labels
        self.branch = branch
        self.url = url
        self.updatedAt = updatedAt
        self.commentCount = commentCount
        self.comments = comments
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        provider = try values.decode(TrackerProvider.self, forKey: .provider)
        kind = try values.decode(TrackerItemKind.self, forKey: .kind)
        identifier = try values.decode(String.self, forKey: .identifier)
        number = try values.decodeIfPresent(Int.self, forKey: .number)
        title = try values.decode(String.self, forKey: .title)
        body = try values.decodeIfPresent(String.self, forKey: .body)
        state = try values.decode(String.self, forKey: .state)
        author = try values.decodeIfPresent(String.self, forKey: .author)
        labels = try values.decodeIfPresent([String].self, forKey: .labels) ?? []
        branch = try values.decodeIfPresent(String.self, forKey: .branch)
        url = try values.decodeIfPresent(String.self, forKey: .url)
        updatedAt = try values.decodeIfPresent(String.self, forKey: .updatedAt)
        commentCount = try values.decodeIfPresent(Int.self, forKey: .commentCount) ?? 0
        comments = try values.decodeIfPresent([TrackerComment].self, forKey: .comments) ?? []
    }
}

public struct TrackerItemsResponse: Codable, Equatable, Sendable {
    public let provider: TrackerProvider
    public let sourceLabel: String?
    public let items: [TrackerItem]

    public init(provider: TrackerProvider, sourceLabel: String? = nil, items: [TrackerItem]) {
        self.provider = provider
        self.sourceLabel = sourceLabel
        self.items = items
    }
}

public struct TrackerThreadLaunchResult: Codable, Equatable, Sendable {
    public let sessionId: String
    public let hostId: String
    public let directory: String
    public let branch: String?
    public let worktreeCreated: Bool
    public let prompt: String
    public let launchError: String?

    public init(sessionId: String, hostId: String, directory: String, branch: String? = nil, worktreeCreated: Bool, prompt: String, launchError: String? = nil) {
        self.sessionId = sessionId
        self.hostId = hostId
        self.directory = directory
        self.branch = branch
        self.worktreeCreated = worktreeCreated
        self.prompt = prompt
        self.launchError = launchError
    }
}

extension WorkspaceStore {
    private func trackerContext(hostID: String?, repoPath: String?) -> [String: JSONValue] {
        var input: [String: JSONValue] = [:]
        if let hostID { input["hostId"] = .string(hostID) }
        if let repoPath { input["repoPath"] = .string(repoPath) }
        return input
    }

    public func fetchTrackerSources(hostID: String? = nil, repoPath: String? = nil) async throws -> TrackerSourcesResponse {
        let capability = "mobile:tracker-sources"
        guard capabilities.contains(capability) else { throw MacError.server("请更新 Mac 端 ELO 以查看跟踪来源。") }

        let input = trackerContext(hostID: hostID, repoPath: repoPath)
        return try await command(capability, input: .object(input), as: TrackerSourcesResponse.self)
    }

    public func fetchTrackerItems(
        provider: TrackerProvider, hostID: String? = nil, repoPath: String? = nil, kind: TrackerItemFilter = .all,
        state: TrackerStateFilter = .open, query: String? = nil, limit: Int = 30
    ) async throws -> TrackerItemsResponse {
        let capability = "mobile:tracker-items"
        guard capabilities.contains(capability) else { throw MacError.server("请更新 Mac 端 ELO 以查看跟踪事项。") }

        var input = trackerContext(hostID: hostID, repoPath: repoPath)
        input["provider"] = .string(provider.rawValue)
        input["kind"] = .string(kind.rawValue)
        input["state"] = .string(state.rawValue)
        input["limit"] = .number(Double(limit))
        if let query { input["query"] = .string(query) }
        return try await command(capability, input: .object(input), as: TrackerItemsResponse.self)
    }

    public func launchTrackerThread(
        hostID: String, repoPath: String, item: TrackerItem, createWorktree: Bool = true, agent: String? = nil
    ) async throws -> TrackerThreadLaunchResult {
        let capability = "mobile:issue-thread-launch"
        // Older Mac builds advertise the same launch command with a GitHub-only contract.
        guard capabilities.contains(capability), capabilities.contains("mobile:tracker-items") else {
            throw MacError.server("请更新 Mac 端 ELO 以从跟踪事项启动会话。")
        }

        let requestID = UUID().uuidString
        let client = macClient
        let generation = connectionGeneration
        let input = await item.launchInput(hostID: hostID, repoPath: repoPath, createWorktree: createWorktree, agent: agent)
        try Task.checkCancellation()
        guard generation == connectionGeneration, macClient === client else { throw MacError.disconnected }
        do {
            return try await command(capability, input: input, requestID: requestID, as: TrackerThreadLaunchResult.self)
        } catch let error as MacError where error.code == "operation_pending" && macClient === client && generation == connectionGeneration {
            try Task.checkCancellation()
            return try await command(capability, input: input, requestID: requestID, as: TrackerThreadLaunchResult.self)
        }
    }
}

// Build the potentially large comment payload off the store's main actor.
// Both attempts use the same immutable payload and idempotency key.
private extension TrackerItem {
    func launchInput(hostID: String, repoPath: String, createWorktree: Bool, agent: String?) async -> JSONValue {
        var input: [String: JSONValue] = [
            "hostId": .string(hostID), "directory": .string(repoPath), "provider": .string(self.provider.rawValue),
            "kind": .string(self.kind.rawValue), "identifier": .string(self.identifier), "title": .string(self.title),
            "createWorktree": .bool(createWorktree),
        ]
        if let number = self.number { input["number"] = .number(Double(number)) }
        if let body = self.body { input["body"] = .string(body) }
        if let branch = self.branch, !branch.isEmpty { input["branch"] = .string(branch) }
        if let url = self.url { input["url"] = .string(url) }
        if let agent, !agent.isEmpty { input["agentType"] = .string(agent) }
        if !comments.isEmpty {
            input["comments"] = .array(comments.map { comment in
                var fields: [String: JSONValue] = ["body": .string(comment.body)]
                if let author = comment.author { fields["author"] = .string(author) }
                if let createdAt = comment.createdAt { fields["createdAt"] = .string(createdAt) }
                return .object(fields)
            })
        }
        return .object(input)
    }
}

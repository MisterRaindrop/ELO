import Foundation

public struct CloudLaunchTarget: Equatable, Hashable, Sendable {
    public let provider: String
    public let projectId: String?
    public let envId: String?
    public let project: String?

    public init(provider: String, projectId: String? = nil, envId: String? = nil, project: String? = nil) {
        self.provider = provider
        self.projectId = projectId
        self.envId = envId
        self.project = project
    }

    fileprivate func launchFields(savedEnvId: String?) throws -> (agent: String, cloud: JSONValue) {
        var target: [String: JSONValue] = ["provider": .string(provider)]
        if let projectId, !projectId.isEmpty { target["projectId"] = .string(projectId) }
        switch provider {
        case "codex":
            if let envId, !envId.isEmpty, envId != savedEnvId { target["envId"] = .string(envId) }
            return ("codex", .object(target))
        case "agy":
            if let project, !project.isEmpty { target["project"] = .string(project) }
            return ("antigravity", .object(target))
        default:
            throw MacError.server("不支持的云端执行目标。")
        }
    }
}

private struct CloudProjectDeletion: Decodable, Sendable {
    let removed: Bool
}

public struct MobileSessionStartResult: Decodable, Equatable, Sendable {
    public struct WorktreeInfo: Decodable, Equatable, Sendable {
        public let path: String
        public let branch: String
        public let repo: String?
        public let base: String?

        public init(path: String, branch: String, repo: String? = nil, base: String? = nil) {
            self.path = path
            self.branch = branch
            self.repo = repo
            self.base = base
        }
    }

    public let sessionId: String
    public let hostId: String?
    public let directory: String?
    public let worktree: WorktreeInfo?
    public let launch: String?
    public let launchError: String?

    public init(
        sessionId: String, hostId: String? = nil, directory: String? = nil,
        worktree: WorktreeInfo? = nil, launch: String? = nil, launchError: String? = nil
    ) {
        self.sessionId = sessionId
        self.hostId = hostId
        self.directory = directory
        self.worktree = worktree
        self.launch = launch
        self.launchError = launchError
    }
}

extension WorkspaceStore {
    public var supportsCloudSessionStart: Bool {
        capabilities.contains("mobile:session-start") && capabilities.contains("mobile:cloud-session-start")
    }

    public func requireCloudSessionStart() throws {
        guard supportsCloudSessionStart else {
            throw MacError.server("当前 Mac 不支持启动云端会话，请更新 Mac 上的 ELO 后重试。")
        }
    }

    @discardableResult public func fetchCloudProjects() async throws -> [CloudProjectRecord] {
        guard let client = macClient else { throw MacError.disconnected }
        cloudProjectsFetchGeneration &+= 1
        let generation = cloudProjectsFetchGeneration
        let revision = cloudProjectsRevision
        // Both the embedded workspace and the RPC result can update the project list.
        // Ignore either source after a newer read, save, delete or snapshot.
        func isCurrent() -> Bool {
            generation == cloudProjectsFetchGeneration && revision == cloudProjectsRevision
        }
        let response = try await performRemoteCommand(applyingWorkspaceIf: isCurrent) {
            try await client.command("cloud-projects:list", as: [CloudProjectRecord].self)
        }
        if isCurrent() { cacheCloudProjects(response.result) }
        return cloudProjects
    }

    public func refreshCloudProjects() async throws {
        try await fetchCloudProjects()
    }

    @discardableResult public func saveCloudProject(
        name: String, repo: String, codexEnvId: String? = nil, agyProject: String? = nil,
        localDirectory: String? = nil, id: String? = nil
    ) async throws -> CloudProjectRecord {
        var input: [String: JSONValue] = ["name": .string(name), "repo": .string(repo)]
        for (key, value) in ["id": id, "codexEnvId": codexEnvId, "agyProject": agyProject, "localDirectory": localDirectory] {
            if let value, !value.isEmpty { input[key] = .string(value) }
        }
        let record = try await command("cloud-projects:save", input: .object(input), as: CloudProjectRecord.self)
        var projects = cloudProjects
        if let index = projects.firstIndex(where: { $0.id == record.id }) {
            projects[index] = record
        } else {
            projects.append(record)
        }
        cacheCloudProjects(projects)
        return record
    }

    @discardableResult public func deleteCloudProject(id: String) async throws -> Bool {
        let result = try await command("cloud-projects:delete", input: ["id": .string(id)], as: CloudProjectDeletion.self)
        if result.removed { cacheCloudProjects(cloudProjects.filter { $0.id != id }) }
        return result.removed
    }

    @discardableResult public func saveHost(name: String, address: String, username: String, port: String, hostID: String? = nil, authKind: String = "ssh-agent", password: String = "", privateKeyPath: String = "", privateKeyPassphrase: String = "", preferredTransport: String? = nil) async throws -> Host {
        if !isRemote { return try addHost(name: name, address: address, username: username, port: port) }
        guard let port = Int(port), (1...65535).contains(port), !name.trimmingCharacters(in: .whitespaces).isEmpty else { throw WorkspaceError.invalidHost }
        let transport = preferredTransport ?? host(hostID)?.preferredTransport ?? "ssh"
        guard ["ssh", "mosh"].contains(transport) else { throw WorkspaceError.invalidHost }
        var values: [String: JSONValue] = ["displayName": .string(name), "address": .string(address), "username": .string(username), "sshPort": .number(Double(port)), "authKind": .string(authKind), "preferredTransport": .string(transport)]
        if let hostID { values["hostId"] = .string(hostID) }
        if !password.isEmpty { values["password"] = .string(password) }
        if !privateKeyPath.isEmpty { values["privateKeyPath"] = .string(privateKeyPath) }
        if !privateKeyPassphrase.isEmpty { values["privateKeyPassphrase"] = .string(privateKeyPassphrase) }
        try await command("host:save", input: .object(values))
        let normalizedAddress = address.lowercased()
        guard let host = snapshot.hosts.first(where: { $0.address.lowercased() == normalizedAddress && $0.username == username && $0.port == port }) else { throw WorkspaceError.missingHost }
        return host
    }
    public func deleteHost(_ id: String) async throws {
        if isRemote { try await command("host:remove", input: ["hostId": .string(id)]) } else { removeHost(id) }
    }
    public func saveTaskTitle(_ id: String, title: String) async throws {
        if isRemote { try await command("task:update", input: ["taskId": .string(id), "update": ["title": .string(title)]]) }
        else { try renameTask(id, title: title) }
    }

    @discardableResult
    public func setSessionTitle(sessionID: String, hostID: String?, title: String?) async throws -> String? {
        let capability = "mobile:session-title-set"
        guard let target = session(sessionID), hostID == nil || hostID == target.hostID else {
            throw WorkspaceError.invalidSession
        }
        guard supports(command: capability, forHostID: target.hostID),
              supports(command: capability, forSessionID: target.id) else {
            throw MacError.server("当前主机不支持重命名会话，请更新 ELO。")
        }
        guard let owner = client(forSessionID: sessionID) else { throw MacError.disconnected }
        let generation = connectionGeneration
        let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let requested = trimmed.isEmpty ? nil : trimmed
        var fields: [String: JSONValue] = ["sessionId": .string(sessionID)]
        if let requested { fields["title"] = .string(requested) }

        applySessionTitle(requested, to: target, confirmed: false)
        do {
            // routedCommand translates the canonical ID only on the owning Core connection.
            let result = try await command(capability, input: .object(fields))
            guard connectionGeneration == generation, client(forSessionID: sessionID) === owner,
                  let updated = session(sessionID), updated.hostID == target.hostID,
                  updated.conversationKey == target.conversationKey else {
                throw MacError.disconnected
            }
            guard result != .bool(false), result["ok"] != .bool(false) else { throw MacError.invalidResponse }
            let resolved = result["title"].string ?? result.string ?? requested
            // On clear, the command workspace may already contain a new native or generated title.
            let current = updated.semanticTitle
            let display = resolved ?? (current != target.semanticTitle ? current : nil)
            applySessionTitle(display, to: target, confirmed: true)
            return resolved
        } catch {
            if connectionGeneration == generation, client(forSessionID: sessionID) === owner,
               session(sessionID)?.title == requested {
                applySessionTitle(target.title, to: target, confirmed: false)
            }
            throw error
        }
    }

    public func removeTask(_ id: String) async throws {
        if isRemote { try await command("task:delete", input: ["taskId": .string(id)]) } else { deleteTask(id) }
    }
    @discardableResult public func openSession(
        hostID: String, name: String, directory: String, kind: SessionKind, existing: Bool = false,
        backend: String? = nil, target: String? = nil
    ) async throws -> TerminalSession {
        if !isRemote { return try createSession(hostID: hostID, name: name, directory: directory, kind: kind) }
        let previous = Set(snapshot.sessions.lazy.map(\.id))
        var remoteName = name
        var createdBackend: String?
        var createdTerminalId: String?
        if kind == .tmux && !existing {
            let created = try await command("tmux:create", input: ["hostId": .string(hostID), "name": .string(name), "cwd": .string(directory)])
            remoteName = created["name"].string ?? name
            createdBackend = created["backend"].string
            createdTerminalId = created["terminalId"].string
        }
        let resolvedKind = kind == .tmux && (createdBackend ?? backend) == "moshi" ? "moshi" : kind.rawValue
        let resolvedTarget = resolvedKind == "moshi" ? (createdTerminalId ?? target ?? remoteName) : (target ?? remoteName)
        var input: [String: JSONValue] = [
            "hostId": .string(hostID), "kind": .string(resolvedKind),
            "name": .string(kind == .tmux ? remoteName : "iPhone 终端"),
        ]
        if kind == .tmux { input["tmuxTarget"] = .string(resolvedTarget) }
        if !directory.isEmpty { input["cwd"] = .string(directory) }
        let sessionResult = try await command("session:create", input: .object(input))
        if let createdID = sessionResult["createdSessionId"].string, !createdID.isEmpty {
            if let created = session(canonicalSessionID(createdID, on: hostID)), created.hostID == hostID { return created }
            await refreshAfterLaunch(hostID: hostID)
            guard let created = session(canonicalSessionID(createdID, on: hostID)), created.hostID == hostID else { throw WorkspaceError.missingSession }
            return created
        }

        // Older bridges omit the receipt. A daemon name can also belong to a stale tmux record.
        let candidates = snapshot.sessions.filter { $0.hostID == hostID && $0.kind == kind }
        switch kind {
        case .tmux:
            if let exact = candidates.first(where: { $0.remoteSessionID == resolvedTarget }) { return exact }
            guard resolvedKind != "moshi" else { throw WorkspaceError.missingSession }
            if let created = candidates.first(where: { !previous.contains($0.id) && $0.name == remoteName }) { return created }
            if let existing = candidates.first(where: { $0.name == remoteName }) { return existing }
        case .shell:
            if let created = candidates.first(where: { !previous.contains($0.id) }) { return created }
        }
        throw WorkspaceError.missingSession
    }

    @discardableResult public func startSession(
        hostID: String,
        directory: String = "",
        name: String = "",
        agent: String = "shell",
        createWorktree: Bool = false,
        worktreeTask: String = "",
        worktreeBranch: String = "",
        worktreeBase: String? = nil,
        model: String = "",
        effort: String = "",
        permission: String = "",
        prompt: String = "",
        cloud: CloudLaunchTarget? = nil,
        images: [DailyChatImage] = []
    ) async throws -> (session: TerminalSession, result: MobileSessionStartResult) {
        if !isRemote {
            guard cloud == nil else { throw MacError.disconnected }
            let previewName = name.isEmpty ? "moshi-\(UUID().uuidString.prefix(8))" : name
            let session = try createSession(hostID: hostID, name: previewName, directory: directory, kind: .tmux)
            return (session, MobileSessionStartResult(sessionId: session.id, hostId: hostID, directory: session.directory, launch: "none"))
        }
        if cloud != nil {
            try requireCloudSessionStart()
        } else if !supports(command: "mobile:session-start", forHostID: hostID) {
            throw MacError.server("当前 Mac 的手机连接服务不支持此操作，请更新 ELO。")
        }
        var input: [String: JSONValue] = ["hostId": .string(hostID)]
        var fields = ["directory": directory, "name": name, "model": model, "effort": effort, "prompt": prompt]
        if let cloud {
            // Let the Mac resolve its current project settings unless an override differs.
            let saved = cloud.projectId.flatMap { id in cloudProjects.first { $0.id == id } }
            let launch = try cloud.launchFields(savedEnvId: saved?.codexEnvId)
            input["cloud"] = launch.cloud
            input["agent"] = .string(launch.agent)
            input["checkout"] = "current"
        } else {
            input["agent"] = .string(agent)
            input["checkout"] = .string(createWorktree ? "worktree" : "current")
            if isFederated { input["createWorktree"] = .bool(createWorktree) }
            if createWorktree {
                fields["worktreeTask"] = worktreeTask
                fields["worktreeBranch"] = worktreeBranch
                fields["worktreeBase"] = worktreeBase
            }
            fields["permission"] = permission
        }
        for (key, value) in fields where !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            input[key] = .string(value)
        }
        if !images.isEmpty { input["images"] = .array(images.map(\.payload)) }
        let result = try await command("mobile:session-start", input: .object(input), as: MobileSessionStartResult.self)
        return try await resolveLaunch(result, on: hostID)
    }

    public func resumeDirectSession(hostID: String, transcriptID: String, agent: String) async throws -> MobileSessionStartResult {
        guard isFederated, supports(command: "mobile:session-resume", forHostID: hostID) else {
            throw MacError.server("所选主机当前不支持恢复会话。")
        }
        let result = try await command("mobile:session-resume", input: [
            "hostId": .string(hostID), "sessionId": .string(transcriptID), "agent": .string(agent)
        ], as: MobileSessionStartResult.self)
        return try await resolveLaunch(result, on: hostID).result
    }

    private func resolveLaunch(_ result: MobileSessionStartResult, on hostID: String) async throws
        -> (session: TerminalSession, result: MobileSessionStartResult) {
        let direct = isFederated
        func launched() -> TerminalSession? {
            guard let created = session(canonicalSessionID(result.sessionId, on: hostID)),
                  !direct || created.hostID == hostID else { return nil }
            return created
        }
        if launched() == nil { await refreshAfterLaunch(hostID: hostID) }
        guard let created = launched() else { throw WorkspaceError.missingSession }
        guard direct else { return (created, result) }
        return (created, MobileSessionStartResult(sessionId: created.id, hostId: hostID, directory: result.directory,
                                                  worktree: result.worktree, launch: result.launch, launchError: result.launchError))
    }
}

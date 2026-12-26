import Foundation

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
            if let created = session(createdID) { return created }
            await refreshRemote()
            guard let created = session(createdID) else { throw WorkspaceError.missingSession }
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
        prompt: String = ""
    ) async throws -> (session: TerminalSession, result: MobileSessionStartResult) {
        if !isRemote {
            let previewName = name.isEmpty ? "moshi-\(UUID().uuidString.prefix(8))" : name
            let session = try createSession(hostID: hostID, name: previewName, directory: directory, kind: .tmux)
            return (session, MobileSessionStartResult(sessionId: session.id, hostId: hostID, directory: session.directory, launch: "none"))
        }
        guard capabilities.contains("mobile:session-start") else {
            throw MacError.server("当前 Mac 的手机连接服务不支持此操作，请更新 ELO。")
        }
        var input: [String: JSONValue] = [
            "hostId": .string(hostID), "agent": .string(agent),
            "checkout": .string(createWorktree ? "worktree" : "current"),
        ]
        for (key, value) in [
            "directory": directory, "name": name, "worktreeTask": worktreeTask,
            "worktreeBranch": worktreeBranch, "worktreeBase": worktreeBase ?? "",
            "model": model, "effort": effort, "permission": permission, "prompt": prompt,
        ] where !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            input[key] = .string(value)
        }
        let result = try await command("mobile:session-start", input: .object(input), as: MobileSessionStartResult.self)
        if let created = session(result.sessionId) { return (created, result) }
        await refreshRemote()
        guard let created = session(result.sessionId) else { throw WorkspaceError.missingSession }
        return (created, result)
    }
}

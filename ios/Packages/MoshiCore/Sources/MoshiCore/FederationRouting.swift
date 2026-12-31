import Foundation

struct FederatedSessionRoute {
    let node: PairedNode
    let host: Host
    var session: TerminalSession
    var wire: TerminalSession
    let client: MacClient
    let capabilities: [String]
}

extension WorkspaceStore {
    /// While a direct screen is open, the Hub may not yet know that host.
    private func retainedHost(_ id: String) -> FederatedSessionRoute? {
        guard !isFederated, let retainedSession, retainedSession.host.id == id,
              !hosts.contains(where: { $0.id == id }) else { return nil }
        return retainedSession
    }

    public func client(forHostID id: String) -> MacClient? {
        if isFederated { return federatedClientsByHostID[id] }
        return retainedHost(id)?.client ?? macClient
    }

    public func client(forSessionID id: String) -> MacClient? {
        if let retainedSession, retainedSession.session.id == id { return retainedSession.client }
        guard isFederated else { return macClient }
        return session(id).flatMap { client(forHostID: $0.hostID) }
    }

    public func supports(command: String, forHostID id: String) -> Bool {
        if let retained = retainedHost(id) { return retained.capabilities.contains(command) }
        guard isFederated else { return capabilities.contains(command) }
        guard let uid = host(id)?.uplinkHostID, federatedClientsByHostID[id] != nil else { return false }
        return federation.status[uid]?.capabilities.contains(command) == true
    }

    public func supports(command: String, forSessionID id: String) -> Bool {
        if let retainedSession, retainedSession.session.id == id { return retainedSession.capabilities.contains(command) }
        guard let session = session(id) else { return false }
        return supports(command: command, forHostID: session.hostID)
    }

    public func wireHostID(_ hostID: String) -> String {
        federatedOutput.wireHosts[hostID] ?? retainedHost(hostID)?.wire.hostID ?? hostID
    }

    public func wireSession(_ session: TerminalSession) -> TerminalSession {
        if let retainedSession, retainedSession.session.id == session.id { return retainedSession.wire }
        var wire = session
        wire.id = federatedOutput.wireSessions[session.id] ?? session.id
        wire.hostID = wireHostID(session.hostID)
        return wire
    }

    public func canonicalSessionID(_ raw: String, on host: String) -> String {
        federatedOutput.sessionIDs[host]?[raw] ?? raw
    }

    /// Core also publishes transcript-only rows as tmux sessions. They have no PTY to attach to.
    public func isTranscriptOnly(_ id: String) -> Bool {
        guard let raw = retainedSession?.session.id == id ? retainedSession?.wire.id : federatedOutput.wireSessions[id] else {
            return false
        }
        return raw.hasPrefix("claude:") || raw.hasPrefix("codex:")
    }

    /// Prefer the agent-qualified identity over a pane name or a possibly ambiguous bare transcript ID.
    public func directTranscriptID(for session: TerminalSession) -> String? {
        guard isFederated, let raw = federatedOutput.wireSessions[session.id] else { return nil }
        if isTranscriptOnly(session.id) { return raw }
        guard let agent = session.agentType, ["claude", "codex"].contains(agent),
              let native = session.agentSessionID, !native.isEmpty else { return nil }
        return native.hasPrefix(agent + ":") ? native : agent + ":" + native
    }

    func routedCommand<Response: WorkspaceCommandResponse>(
        _ command: String, input: JSONValue,
        execute: (MacClient, JSONValue) async throws -> Response
    ) async throws -> Response {
        let native = command == "mobile:session-resume" || command == "mobile:session-fork"
        let sid = native ? nil : input["sessionId"].string ?? input["sessionID"].string
        let hostID = input["hostId"].string ?? input["hostID"].string ?? session(sid)?.hostID
        let generation = connectionGeneration
        if let retainedSession, hostID == retainedSession.host.id,
           sid == retainedSession.session.id || (sid == nil && command.hasPrefix("remote-") && retainedHost(retainedSession.host.id) != nil) {
            let wire = translated(input, host: retainedSession.wire.hostID, session: sid == nil ? nil : retainedSession.wire.id)
            let response = try await execute(retainedSession.client, wire)
            guard self.retainedSession?.client === retainedSession.client, connectionGeneration == generation else {
                throw MacError.disconnected
            }
            return response
        }
        guard isFederated else {
            guard let macClient else { throw MacError.disconnected }
            return try await performRemoteCommand { try await execute(macClient, input) }
        }
        guard let hostID, let uid = host(hostID)?.uplinkHostID,
              let client = client(forHostID: hostID), let worker = federation.workers[uid], worker.client === client else {
            throw WorkspaceError.offlineHost
        }
        if let sid {
            guard session(sid)?.hostID == hostID, federatedOutput.wireSessions[sid] != nil else {
                throw WorkspaceError.invalidSession
            }
        }
        let wire = translated(input, host: wireHostID(hostID), session: sid.flatMap { federatedOutput.wireSessions[$0] })
        let request = worker.order.begin()
        let response = try await execute(client, wire)
        guard connectionGeneration == generation else { throw MacError.disconnected }
        guard federation.workers[uid] === worker else {
            // A send/approval already in flight belongs to the still-visible Core session on Hub recovery.
            guard let sid, let retainedSession, sid == retainedSession.session.id,
                  retainedSession.client === client else { throw MacError.disconnected }
            return response
        }
        if let snapshot = worker.snapshot, worker.order.accept(response.sync, for: request), snapshot.workspace != response.workspace {
            worker.snapshot = MacSnapshotResponse(workspace: response.workspace, name: snapshot.name, version: snapshot.version,
                                                   protocol: snapshot.protocol, capabilities: snapshot.capabilities, sync: response.sync)
            federation.onUpdate?()
        }
        return response
    }

    private func translated(_ input: JSONValue, host: String, session: String?) -> JSONValue {
        guard case var .object(fields) = input else { return input }
        for key in ["hostId", "hostID"] where fields[key] != nil { fields[key] = .string(host) }
        if let session {
            for key in ["sessionId", "sessionID"] where fields[key] != nil { fields[key] = .string(session) }
        }
        return .object(fields)
    }

    func refreshAfterLaunch(hostID: String) async {
        guard isFederated else { await refreshRemote(); return }
        guard let uid = host(hostID)?.uplinkHostID, let worker = federation.workers[uid] else { return }
        await worker.refresh?.value
        federation.refresh(uid)
        await worker.refresh?.value
    }
}

extension WorkspaceStore {
    public func refreshFederatedHost(_ uid: String) {
        federation.refresh(uid, invalidating: true)
    }
}

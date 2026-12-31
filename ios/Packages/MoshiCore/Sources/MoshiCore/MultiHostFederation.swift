import Foundation

public enum HostConnectionVerdict: String, Sendable, Equatable {
    case connected, connecting, phoneOffline, relayUnreachable, hostOffline, coreUnavailable
    case credentialRefused, macHubManaged

    public static func failure(_ error: any Error) -> Self {
        if let wrapped = error as? MacTransportError { return failure(wrapped.underlying) }
        if error is MacNetworkAccessError || (error as? URLError)?.code == .notConnectedToInternet {
            return .phoneOffline
        }
        if let ik = error as? NoiseIKError {
            switch ik {
            case .coreUnsupported, .coreNotEnabled, .coreUnavailable: return .coreUnavailable
            default: return .credentialRefused
            }
        }
        if let relay = RelaySessionError.map(error) as? RelaySessionError {
            switch relay {
            case .macOffline, .macTimedOut: return .hostOffline
            case .revoked: return .credentialRefused
            default: return .relayUnreachable
            }
        }
        if let mac = error as? MacError {
            switch mac.statusCode {
            case 401, 403: return .credentialRefused
            case 404, 501, 503: return .coreUnavailable
            default: break
            }
            if mac == .protocolMismatch || mac == .invalidResponse { return .coreUnavailable }
        }
        if error is ProtocolVersionGate { return .coreUnavailable }
        return .relayUnreachable
    }
}

public extension PairedNode {
    var uplinkHostID: String? {
        if case let .uplink(id, _) = endpoint { return id }
        return nil
    }

    func friendlyName(discovered: RelayDiscoveredHost?, reported: String? = nil,
                      serviceName: String? = nil, cached: String? = nil) -> String {
        for raw in [name, discovered?.name, reported, serviceName, cached] {
            guard let value = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !value.isEmpty, value != uplinkHostID, value != "localhost", value != "本机" else { continue }
            return value
        }
        return name
    }
}

/// Scoped to a pairing and a signed Space grant. No credentials, transcript, terminal output or inbox bodies.
public struct FederatedTopologyCache: Codable, Equatable, Sendable {
    struct Projection: Codable, Equatable, Sendable {
        var canonicalID: String
        var name: String
        var stages: [BoardStage] = []
        var tasks: [WorkTask] = []
        var titles: [String: String] = [:]
        var titlesByConversationKey: [String: String] = [:]
        var sessionIDs: [String: String] = [:]
        var directories: [String: String] = [:]

        mutating func setTitle(_ title: String?, for session: TerminalSession) {
            titles[session.id] = title
            if let key = session.conversationKey { titlesByConversationKey[key] = title }
        }

        func cachedTitle(for session: TerminalSession) -> String? {
            let conversation = session.conversationKey.flatMap { titlesByConversationKey[$0] }
            return TerminalSession.semanticTitle(conversation, agentSessionID: session.agentSessionID)
                ?? TerminalSession.semanticTitle(titles[session.id], agentSessionID: session.agentSessionID)
        }
    }
    var primaryID: String?
    var primaryName: String?
    var hosts: [String: Projection] = [:]
    var hubStages: [BoardStage] = []
    var otherTasks: [WorkTask] = []

    public init() {}

    public func hostID(for uplinkID: String) -> String { hosts[uplinkID]?.canonicalID ?? "uplink:\(uplinkID)" }
    public func uplinkHostID(for id: String) -> String? {
        hosts.first { $0.value.canonicalID == id }?.key
    }

    mutating func recordHub(_ workspace: WorkspaceSnapshot, name: String, titles: [String: String] = [:]) {
        let primary = workspace.hosts.first { $0.isLocal == true }
            ?? workspace.hosts.first { $0.isLocal == nil && ["mac", "local", "localhost"].contains($0.id) }
        primaryID = primary?.id ?? primaryID
        primaryName = primary?.name ?? name
        hubStages = workspace.stages
        var owners: [String: String] = [:]
        var byHost: [String: String] = [:]
        for host in workspace.hosts {
            guard let uid = host.uplinkHostID, !uid.isEmpty, host.id != primaryID else { continue }
            byHost[host.id] = uid
            var projection = hosts[uid] ?? Projection(canonicalID: host.id, name: host.name)
            projection.canonicalID = host.id
            if !host.name.isEmpty, host.name != uid { projection.name = host.name }
            projection.tasks = []
            projection.stages = workspace.stages
            let sessions = workspace.sessions.filter { $0.hostID == host.id }
            for session in sessions {
                owners[session.id] = uid
                projection.sessionIDs[session.id] = session.id
                if let remote = session.remoteSessionID, !remote.isEmpty {
                    projection.sessionIDs[remote] = session.id
                    if session.kind == .tmux && !remote.hasPrefix("tmux:") {
                        projection.sessionIDs["tmux:\(remote)"] = session.id
                    }
                }
                if let title = session.semanticTitle
                    ?? TerminalSession.semanticTitle(titles[session.id], agentSessionID: session.agentSessionID)
                    ?? projection.cachedTitle(for: session) {
                    projection.setTitle(title, for: session)
                }
                projection.directories[session.id] = session.directory
            }
            hosts[uid] = projection
        }
        otherTasks = []
        for task in workspace.tasks {
            let refs = [task.sessionID].compactMap { $0 } + (task.sessionIds ?? [])
            let knownHost = task.hostID.flatMap { byHost[$0] }
            let knownSession = refs.lazy.compactMap { owners[$0] }.first
            if let uid = knownHost ?? knownSession {
                hosts[uid]?.tasks.append(task)
            } else if task.hostID == nil, !refs.contains(where: { id in workspace.sessions.contains { $0.id == id } }),
                      let match = FederatedSnapshotBuilder.match(directory: task.directory, repo: task.repo, sessions: workspace.sessions),
                      let uid = owners[match] {
                hosts[uid]?.tasks.append(task)
            } else {
                otherTasks.append(task)
            }
        }
    }

    mutating func recordTitles(_ titles: [String: String], sessions: [TerminalSession]) {
        for session in sessions {
            guard let title = TerminalSession.semanticTitle(titles[session.id], agentSessionID: session.agentSessionID),
                  let uid = uplinkHostID(for: session.hostID) else { continue }
            hosts[uid]?.setTitle(title, for: session)
        }
    }

    mutating func restrictToRoster(_ ids: Set<String>) {
        hosts = hosts.filter { ids.contains($0.key) }
    }

    // Cache only current sessions and task references. A stale alias must not be inherited by another host.
    mutating func trim(sessions: [TerminalSession]) {
        for uid in Array(hosts.keys) {
            guard var host = hosts[uid] else { continue }
            let current = sessions.filter { $0.hostID == host.canonicalID }
            var keep = Set(current.map(\.id))
            keep.formUnion(host.tasks.compactMap(\.sessionID))
            guard !keep.isEmpty else { continue }
            host.titles = host.titles.filter { keep.contains($0.key) }
            let conversations = Set(current.compactMap(\.conversationKey))
            if !conversations.isEmpty {
                host.titlesByConversationKey = host.titlesByConversationKey.filter { conversations.contains($0.key) }
            }
            host.directories = host.directories.filter { keep.contains($0.key) }
            host.sessionIDs = host.sessionIDs.filter { keep.contains($0.value) }
            hosts[uid] = host
        }
    }
}

extension FederatedTopologyCache.Projection {
    // Existing v1 projections predate the conversation index. Keep their host aliases and board intact.
    init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        canonicalID = try fields.decode(String.self, forKey: .canonicalID)
        name = try fields.decode(String.self, forKey: .name)
        stages = try fields.decode([BoardStage].self, forKey: .stages)
        tasks = try fields.decode([WorkTask].self, forKey: .tasks)
        titles = try fields.decode([String: String].self, forKey: .titles)
        titlesByConversationKey = try fields.decodeIfPresent([String: String].self, forKey: .titlesByConversationKey) ?? [:]
        sessionIDs = try fields.decode([String: String].self, forKey: .sessionIDs)
        directories = try fields.decode([String: String].self, forKey: .directories)
    }
}

struct FederatedSnapshotBuilder {
    struct Output {
        var workspace = WorkspaceSnapshot.empty
        var wireSessions: [String: String] = [:]
        var sessionIDs: [String: [String: String]] = [:]
        var wireHosts: [String: String] = [:]
        var inbox: MobileInboxSnapshot?
    }

    static func build(
        primaryName: String?, nodes: [PairedNode], discovery: SpaceDiscoverySnapshot,
        snapshots: [String: MacSnapshotResponse], inboxes: [String: MobileInboxSnapshot],
        cache: inout FederatedTopologyCache
    ) -> Output {
        var result = Output()
        var sources: [(Host, MobileInboxSnapshot, [String: String])] = []
        var stages = cache.hubStages
        // Offline Mac / SSH tasks cannot own a similarly named session on an unrelated Core.
        var tasks = cache.otherTasks.map { task in
            var offline = task
            offline.sessionID = nil
            return offline
        }
        if let primaryName {
            result.workspace.hosts.append(Host(id: cache.primaryID ?? "local", name: cache.primaryName ?? primaryName,
                address: "", username: "", port: 22, online: false, runtimeState: "offline", isLocal: true, alwaysOn: false))
        }
        var owners: [String: String] = [:]
        for (uid, host) in cache.hosts {
            for id in host.sessionIDs.values { owners[id] = uid }
        }
        var seen = Set<String>()
        for node in nodes {
            guard let uid = node.uplinkHostID else { continue }
            let response = snapshots[uid]
            let live = response?.workspace
            let discovered = discovery.discoveredHost(for: uid)
            let reported = live?.hosts.first { $0.id == uid } ?? live?.hosts.first
            let name = node.friendlyName(discovered: discovered, reported: reported?.name,
                                         serviceName: response?.name, cached: cache.hosts[uid]?.name)
            let id = cache.hostID(for: uid)
            var projection = cache.hosts[uid] ?? .init(canonicalID: id, name: name)
            projection.name = name
            let host = Host(id: id, name: name, address: reported?.address ?? name, username: reported?.username ?? "",
                            port: reported?.port ?? 22, online: live != nil, runtimeState: live == nil ? "offline" : "online",
                            preferredTransport: "relay", isLocal: false, uplinkHostID: uid, alwaysOn: node.alwaysOn)
            result.workspace.hosts.append(host)
            result.wireHosts[id] = reported?.id ?? live?.sessions.first?.hostID ?? uid
            var sessions: [TerminalSession] = []
            var ids: [String: String] = [:]
            for var session in live?.sessions ?? [] {
                let raw = session.id
                guard ids[raw] == nil else { continue }
                var canonical = projection.sessionIDs[raw] ?? session.remoteSessionID.flatMap { projection.sessionIDs[$0] } ?? raw
                if seen.contains(canonical) || (owners[canonical] != nil && owners[canonical] != uid) {
                    canonical = "uplink:\(uid):\(raw)"
                    while seen.contains(canonical) || (owners[canonical] != nil && owners[canonical] != uid) {
                        canonical = "uplink:\(uid):\(canonical)"
                    }
                }
                owners[canonical] = uid
                seen.insert(canonical)
                ids[raw] = canonical
                projection.sessionIDs[raw] = canonical
                result.wireSessions[canonical] = raw
                session.id = canonical
                session.hostID = id
                session.title = session.semanticTitle ?? projection.cachedTitle(for: session)
                if let title = session.title { projection.setTitle(title, for: session) }
                sessions.append(session)
            }
            result.sessionIDs[id] = ids
            result.workspace.sessions += sessions
            if let live {
                if let inbox = inboxes[uid] { sources.append((host, inbox, ids)) }
                else { sources.append((host, .fallback(workspace: live), ids)) }
                for stage in live.stages { merge(stage, into: &projection.stages) }
                for task in live.tasks { merge(task, into: &projection.tasks) }
            }
            for stage in projection.stages where !stages.contains(where: { $0.id == stage.id }) {
                stages.append(stage)
            }
            for var task in projection.tasks {
                task.hostID = id
                let previous = task.sessionID
                let candidates = [previous].compactMap { $0 } + (task.sessionIds ?? [])
                let exact = candidates.lazy.map { ids[$0] ?? $0 }.first { id in sessions.contains { $0.id == id } }
                if let exact {
                    task.sessionID = exact
                } else {
                    let directory = task.directory ?? previous.flatMap { projection.directories[$0] }
                    task.sessionID = match(directory: directory, repo: task.repo, sessions: sessions)
                }
                merge(task, into: &tasks)
            }
            for session in sessions { projection.directories[session.id] = session.directory }
            cache.hosts[uid] = projection
        }
        // Board stages have no revision. Overlay live definitions last, regardless of roster order.
        for node in nodes {
            guard let uid = node.uplinkHostID, let live = snapshots[uid]?.workspace else { continue }
            for stage in live.stages { merge(stage, into: &stages) }
        }
        cache.hubStages = stages
        result.workspace.tasks = tasks
        result.workspace.stages = stages
        result.inbox = .federated(sources)
        return result
    }

    private static func merge(_ stage: BoardStage, into stages: inout [BoardStage]) {
        if let index = stages.firstIndex(where: { $0.id == stage.id }) { stages[index] = stage }
        else { stages.append(stage) }
    }

    private static func merge(_ task: WorkTask, into tasks: inout [WorkTask]) {
        if let index = tasks.firstIndex(where: { $0.id == task.id }) {
            if task.updatedAt >= tasks[index].updatedAt { tasks[index] = task }
        } else { tasks.append(task) }
    }

    fileprivate static func match(directory: String?, repo: String?, sessions: [TerminalSession]) -> String? {
        for value in [directory, repo].compactMap({ $0 }) where !["", "/", "~"].contains(value) {
            let path = (value as NSString).standardizingPath
            let matches = sessions.filter {
                ($0.directory as NSString).standardizingPath == path || $0.cloudRepo == value ||
                    (!path.hasPrefix("/") && ($0.directory as NSString).lastPathComponent == (path as NSString).lastPathComponent)
            }
            // Never open an arbitrary agent when multiple sessions share the same checkout.
            if matches.count == 1 { return matches.first?.id }
        }
        return nil
    }
}

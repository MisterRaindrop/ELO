import Foundation
import MoshiCore
import Network
import Observation

struct RemoteWorktreeItem: Decodable, Identifiable, Equatable, Sendable {
    var id: String { path }
    let path: String
    let branch: String?
    let head: String
    let isBare: Bool
    let isMain: Bool
}

struct RemoteWorktreeCreateResult: Decodable, Equatable, Sendable {
    let path: String
    let branch: String
}

struct RemoteGitHubIssue: Decodable, Identifiable, Equatable, Sendable {
    var id: Int { number }
    let number: Int
    let title: String
    let body: String
    let state: String
    let url: String
    let author: String
    let labels: [String]
    let updatedAt: String
}

struct RemotePRComment: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let author: String
    let body: String
    let path: String?
    let line: Int?
    let createdAt: String
    let kind: String
}

struct RemoteMCPServer: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let source: String
    let transport: String
    let commandOrUrl: String
    let enabled: Bool
}

struct RemotePreviewPort: Decodable, Identifiable, Equatable, Sendable {
    var id: Int { port }
    let port: Int
    let process: String
    let pid: Int
    let url: String
    let label: String
}

struct RemoteHubDiagnostics: Decodable, Equatable, Sendable {
    let hubVersion: String
    let uptimeSeconds: Int
    let nodeVersion: String
    let platform: String
    let capabilities: [String]
    let timestamp: Double
}

@MainActor enum RemoteWorkspaceToolsClient {
    fileprivate enum Command: String {
        case worktrees = "remote-git:worktrees"
        case worktreeCreate = "remote-git:worktree-create"
        case worktreeRemove = "remote-git:worktree-remove"
        case issues = "remote-git:issues"
        case prComments = "remote-git:pr-comments"
        case mcpList = "remote-mcp:list"
        case mcpToggle = "remote-mcp:toggle"
        case previewPorts = "remote-preview:ports"
        case diagnostics = "mobile:diagnostics"
    }

    static func listWorktrees(store: WorkspaceStore, hostID: String, path: String) async throws -> [RemoteWorktreeItem] {
        let result: WorktreesResponse = try await execute(.worktrees, store: store, input: [
            "hostId": .string(hostID), "path": .string(path)
        ])
        return result.worktrees
    }

    @discardableResult static func createWorktree(
        store: WorkspaceStore, hostID: String, repoPath: String, branchName: String, baseRef: String?
    ) async throws -> RemoteWorktreeCreateResult {
        var input: [String: JSONValue] = ["hostId": .string(hostID), "repoPath": .string(repoPath), "branchName": .string(branchName)]
        if let baseRef { input["baseRef"] = .string(baseRef) }
        return try await execute(.worktreeCreate, store: store, input: .object(input))
    }

    static func removeWorktree(
        store: WorkspaceStore, hostID: String, repoPath: String, worktreePath: String, force: Bool = false
    ) async throws {
        try require(.worktreeRemove, store: store, hostID: hostID)
        let client = store.macClient
        let instance = store.remoteInstanceID
        let requestID = UUID().uuidString
        for attempt in 0..<4 {
            guard client === store.macClient, instance == store.remoteInstanceID else { throw MacError.disconnected }
            try Task.checkCancellation()
            do {
                _ = try await store.command(Command.worktreeRemove.rawValue, input: [
                    "hostId": .string(hostID), "repoPath": .string(repoPath), "worktreePath": .string(worktreePath), "force": .bool(force)
                ], requestID: requestID)
                return
            } catch let error as MacError where error.code == "operation_pending" && attempt < 3 {
                // The Mac answers after two minutes at the latest; the deletion goes on, and the same request ID asks for its result.
                continue
            }
        }
    }

    static func listIssues(
        store: WorkspaceStore, hostID: String, path: String, state: String = "open", limit: Int = 25
    ) async throws -> [RemoteGitHubIssue] {
        let result: IssuesResponse = try await execute(.issues, store: store, input: [
            "hostId": .string(hostID), "path": .string(path), "state": .string(state), "limit": .number(Double(limit))
        ])
        return result.issues
    }

    static func listPRComments(store: WorkspaceStore, hostID: String, path: String, number: Int) async throws -> [RemotePRComment] {
        let result: PRCommentsResponse = try await execute(.prComments, store: store, input: [
            "hostId": .string(hostID), "path": .string(path), "number": .number(Double(number))
        ])
        return result.comments
    }

    static func listMCPServers(store: WorkspaceStore, projectPath: String? = nil) async throws -> [RemoteMCPServer] {
        let result: MCPServersResponse = try await execute(.mcpList, store: store, input: projectInput(projectPath))
        return result.servers
    }

    @discardableResult static func toggleMCPServer(
        store: WorkspaceStore, server: RemoteMCPServer, projectPath: String? = nil, enabled: Bool
    ) async throws -> Bool {
        var input: [String: JSONValue] = [
            "id": .string(server.id), "source": .string(server.source), "enabled": .bool(enabled)
        ]
        if let projectPath { input["projectPath"] = .string(projectPath) }
        let result = try await command(.mcpToggle, store: store, input: .object(input))
        guard case .bool(let ok) = result["ok"] else { throw MacError.invalidResponse }
        if !ok, let reason = result["error"].string { throw MacError.server(reason) }
        return ok
    }

    static func listLocalPreviewPorts(store: WorkspaceStore, projectPath: String? = nil) async throws -> [RemotePreviewPort] {
        let result: PreviewPortsResponse = try await execute(.previewPorts, store: store, input: projectInput(projectPath))
        return try validatePreviewPorts(result.ports)
    }

    static func fetchHubDiagnostics(store: WorkspaceStore) async throws -> RemoteHubDiagnostics {
        let result: RemoteHubDiagnostics = try await execute(.diagnostics, store: store, input: [:])
        return try validateHubDiagnostics(result)
    }

    private struct WorktreesResponse: Decodable, Sendable {
        let worktrees: [RemoteWorktreeItem]
    }

    private struct IssuesResponse: Decodable, Sendable {
        let issues: [RemoteGitHubIssue]
    }

    private struct PRCommentsResponse: Decodable, Sendable {
        let comments: [RemotePRComment]
    }

    private struct MCPServersResponse: Decodable, Sendable {
        let servers: [RemoteMCPServer]
    }

    private struct PreviewPortsResponse: Decodable, Sendable {
        let ports: [RemotePreviewPort]
    }

    // Fixture parsers share the response types and validation used by the live commands.
    nonisolated static func parseWorktrees(_ value: JSONValue) throws -> [RemoteWorktreeItem] {
        try decode(WorktreesResponse.self, from: value).worktrees
    }

    nonisolated static func parseIssues(_ value: JSONValue) throws -> [RemoteGitHubIssue] {
        try decode(IssuesResponse.self, from: value).issues
    }

    nonisolated static func parsePRComments(_ value: JSONValue) throws -> [RemotePRComment] {
        try decode(PRCommentsResponse.self, from: value).comments
    }

    nonisolated static func parseMCPServers(_ value: JSONValue) throws -> [RemoteMCPServer] {
        try decode(MCPServersResponse.self, from: value).servers
    }

    nonisolated static func parsePreviewPorts(_ value: JSONValue) throws -> [RemotePreviewPort] {
        try validatePreviewPorts(decode(PreviewPortsResponse.self, from: value).ports)
    }

    nonisolated static func parseHubDiagnostics(_ value: JSONValue) throws -> RemoteHubDiagnostics {
        try validateHubDiagnostics(decode(RemoteHubDiagnostics.self, from: value))
    }

    private nonisolated static func validatePreviewPorts(_ ports: [RemotePreviewPort]) throws -> [RemotePreviewPort] {
        guard ports.allSatisfy({ (1...65535).contains($0.port) }) else { throw MacError.invalidResponse }
        return ports
    }

    private nonisolated static func validateHubDiagnostics(_ diagnostics: RemoteHubDiagnostics) throws -> RemoteHubDiagnostics {
        guard diagnostics.uptimeSeconds >= 0 else { throw MacError.invalidResponse }
        return diagnostics
    }

    nonisolated static func buildPreviewURL(port: Int, baseURL: URL?) -> URL? {
        guard (1...65535).contains(port) else { return nil }
        let host = baseURL.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: true)?.host }
        var components = URLComponents()
        components.scheme = "http"
        components.host = host.flatMap { $0.isEmpty || isLoopback($0) ? nil : $0 } ?? "127.0.0.1"
        components.port = port
        return components.url
    }

    nonisolated static func buildIssueDispatchPrompt(issue: RemoteGitHubIssue) -> String {
        let attribution = issue.author.isEmpty ? "" : " by @\(issue.author)"
        return """
        Please investigate and address GitHub issue #\(issue.number): \(issue.title)
        \(issue.url)

        Issue description\(attribution):
        \(issue.body)
        """
    }

    nonisolated static func buildPRCommentDispatchPrompt(prNumber: Int, comment: RemotePRComment) -> String {
        var lines = ["Please address this comment on pull request #\(prNumber)."]
        if let path = comment.path, !path.isEmpty {
            let location = comment.line.map { "\(path):\($0)" } ?? path
            lines.append("Location: \(location)")
        }
        let attribution = comment.author.isEmpty ? "" : " by @\(comment.author)"
        lines.append(contentsOf: ["", "Comment\(attribution):", comment.body])
        return lines.joined(separator: "\n")
    }

    private static func projectInput(_ path: String?) -> JSONValue {
        guard let path else { return [:] }
        return ["projectPath": .string(path)]
    }

    private static func require(_ name: Command, store: WorkspaceStore, hostID: String?) throws {
        guard store.isRemote else { throw MacError.disconnected }
        let available = hostID.map { store.supports(command: name.rawValue, forHostID: $0) }
            ?? store.capabilities.contains(name.rawValue)
        guard available else {
            throw MacError.server(store.isFederated ? "所选主机当前不支持此操作。" : "当前 Mac 的手机连接服务不支持此操作，请更新 ELO。")
        }
    }

    private static func command(_ name: Command, store: WorkspaceStore, input: JSONValue) async throws -> JSONValue {
        try require(name, store: store, hostID: input["hostId"].string)
        return try await store.command(name.rawValue, input: input)
    }

    private static func execute<Result: Decodable & Sendable>(_ name: Command, store: WorkspaceStore, input: JSONValue) async throws -> Result {
        try require(name, store: store, hostID: input["hostId"].string)
        let result = try await store.command(name.rawValue, input: input, as: DecodedRemoteCommandResult<Result>.self)
        return try result.get()
    }

    private nonisolated static func decode<Result: Decodable>(_ type: Result.Type, from value: JSONValue) throws -> Result {
        do {
            return try JSONDecoder().decode(type, from: JSONEncoder().encode(value))
        } catch {
            throw MacError.invalidResponse
        }
    }

    private nonisolated static func isLoopback(_ host: String) -> Bool {
        let name = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        if name == "localhost" || name.hasSuffix(".localhost") { return true }
        if let address = IPv4Address(name) { return address.rawValue.first == 127 }
        let literal = name.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let address = literal.split(separator: "%", maxSplits: 1).first.map(String.init) ?? literal
        guard let bytes = IPv6Address(address)?.rawValue else { return false }
        return bytes == IPv6Address.loopback.rawValue
            || (bytes.prefix(10).allSatisfy { $0 == 0 } && bytes[10] == 255 && bytes[11] == 255 && bytes[12] == 127)
    }
}

enum DiagnosticCheckStatus: Equatable, Sendable {
    case pending, running, passed, warning, failed

    fileprivate var label: String {
        switch self {
        case .pending: "待检查"
        case .running: "检查中"
        case .passed: "通过"
        case .warning: "注意"
        case .failed: "失败"
        }
    }
}

struct DiagnosticCheckItem: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    var detail: String
    var status: DiagnosticCheckStatus
    var latencyMs: Int?
}

@MainActor @Observable final class ConnectionDiagnosticsRunner {
    private enum Check: Int, CaseIterable {
        case connection, snapshot, hub, capabilities

        var id: String {
            switch self {
            case .connection: "connection"
            case .snapshot: "snapshot"
            case .hub: "hub"
            case .capabilities: "capabilities"
            }
        }

        var title: String {
            switch self {
            case .connection: "本地连接状态"
            case .snapshot: "链路延迟与快照刷新"
            case .hub: "Hub 诊断接口"
            case .capabilities: "Wave 1–3 扩展能力矩阵"
            }
        }

        var item: DiagnosticCheckItem {
            .init(id: id, title: title, detail: "", status: .pending, latencyMs: nil)
        }
    }

    private static let capabilityWaves: [(wave: String, commands: [String])] = [
        ("Wave 1", [
            "remote-git:commit", "remote-git:push", "remote-git:create-pr", "remote-git:branches",
            "remote-git:checkout", "remote-git:stage", "remote-git:discard", "remote-git:pr-list",
            "remote-git:pr-merge", "remote-files:search", "mobile:agent-history", "mobile:session-resume",
            "mobile:session-fork"
        ]),
        ("Wave 2", workspaceCommands([.worktrees, .worktreeCreate, .worktreeRemove, .issues, .prComments])),
        ("Wave 3", workspaceCommands([.mcpList, .mcpToggle, .previewPorts, .diagnostics]))
    ]

    private(set) var checks = Check.allCases.map(\.item)
    private(set) var isRunning = false
    private(set) var hubDiagnostics: RemoteHubDiagnostics?
    private(set) var lastRunAt: Date?
    private var verifiedCapabilities: Set<String>?

    func run(store: WorkspaceStore) async {
        guard !isRunning else { return }
        isRunning = true
        checks = Check.allCases.map(\.item)
        hubDiagnostics = nil
        verifiedCapabilities = nil
        defer {
            if let active = checks.firstIndex(where: { $0.status == .running }) {
                checks[active].status = .warning
                checks[active].detail = "检查已中断。"
            }
            lastRunAt = .now
            isRunning = false
        }

        set(.connection, .running)
        guard store.isRemote, let client = store.macClient else {
            set(.connection, .failed, "本地未连接已配对的 Mac。")
            set(.snapshot, .warning, "需要先连接 Mac。")
            set(.hub, .warning, "需要先连接 Mac。")
            set(.capabilities, .warning, "需要先连接 Mac。")
            return
        }
        let relay = client.credentials.relay
        let endpoint = relay?.relayURL ?? client.credentials.baseURL
        let route = relay == nil ? "直连" : "中继"
        let host = endpoint.host == nil ? "缺少主机地址" : "主机地址已隐藏"
        set(.connection, endpoint.host == nil ? .warning : .passed, "已配对，Mac 客户端就绪。\(route)端点，\(host)。")

        set(.snapshot, .running)
        if store.isRefreshing || store.isRepairingCache {
            set(.snapshot, .warning, "已有快照刷新或缓存修复正在进行。")
        } else {
            let previousSync = store.lastSyncedAt
            let clock = ContinuousClock()
            let start = clock.now
            await store.refreshRemote()
            guard !Task.isCancelled, store.macClient === client else { return }
            let duration = start.duration(to: clock.now).components
            let milliseconds = Int(duration.seconds * 1_000 + duration.attoseconds / 1_000_000_000_000_000)
            if let diagnosis = store.connectionDiagnosis {
                set(.snapshot, .failed, diagnosis.cause, latencyMs: milliseconds)
            } else if store.lastSyncedAt != previousSync {
                set(.snapshot, .passed, "快照已刷新。", latencyMs: milliseconds)
            } else {
                set(.snapshot, .warning, "本次未收到新的快照。", latencyMs: milliseconds)
            }
        }

        guard !Task.isCancelled, store.macClient === client else { return }
        set(.hub, .running)
        if store.capabilities.contains(RemoteWorkspaceToolsClient.Command.diagnostics.rawValue) {
            do {
                let diagnostics = try await RemoteWorkspaceToolsClient.fetchHubDiagnostics(store: store)
                guard !Task.isCancelled, store.macClient === client else { return }
                hubDiagnostics = diagnostics
                set(.hub, .passed, "ELO \(diagnostics.hubVersion)，运行 \(diagnostics.uptimeSeconds) 秒，平台 \(diagnostics.platform)。")
            } catch {
                guard !Task.isCancelled, store.macClient === client else { return }
                set(.hub, .failed, ConnectionDiagnosis.explain(error).cause)
            }
        } else {
            let detail = store.lastSyncedAt == nil ? "尚未取得 Mac 能力列表。" : "当前 Mac 未声明 Hub 诊断接口。"
            set(.hub, .warning, detail)
        }

        set(.capabilities, .running)
        guard let capabilities = hubDiagnostics?.capabilities ?? (store.lastSyncedAt == nil ? nil : store.capabilities) else {
            set(.capabilities, .warning, "尚未取得 Mac 能力列表。")
            return
        }
        let supported = Set(capabilities)
        verifiedCapabilities = supported
        let complete = Self.capabilityWaves.allSatisfy { $0.commands.allSatisfy(supported.contains) }
        set(.capabilities, complete ? .passed : .warning, Self.capabilitySummary(supported))
    }

    func formattedRedactedReport(connectionLogLines: [String]) -> String {
        var lines = ["Moshi 连接诊断（已脱敏）"]
        if let lastRunAt { lines.append("检查时间：\(lastRunAt.ISO8601Format())") }
        for item in checks {
            let timing = item.latencyMs.map { "（\($0) ms）" } ?? ""
            lines.append("\(item.title)：\(item.status.label)\(timing)")
        }
        if let diagnostics = hubDiagnostics {
            let version = Self.releaseVersion(diagnostics.hubVersion) ?? "未知"
            let platform = ["darwin", "linux", "win32"].contains(diagnostics.platform) ? diagnostics.platform : "未知"
            lines.append("ELO \(version)，运行 \(diagnostics.uptimeSeconds) 秒，平台 \(platform)。")
        }
        if let verifiedCapabilities { lines.append(Self.capabilitySummary(verifiedCapabilities)) }
        if !connectionLogLines.isEmpty {
            lines.append("")
            lines.append("近期连接事件")
            let recent = connectionLogLines.suffix(ConnectionLog.capacity)
            let events = recent.compactMap { Self.shareableConnectionEvent($0) }
            lines.append(contentsOf: events)
            if events.count < recent.count { lines.append("已隐藏 \(recent.count - events.count) 条事件。") }
        }
        return lines.joined(separator: "\n")
    }

    private func set(_ check: Check, _ status: DiagnosticCheckStatus, _ detail: String = "", latencyMs: Int? = nil) {
        checks[check.rawValue].status = status
        checks[check.rawValue].detail = detail
        checks[check.rawValue].latencyMs = latencyMs
    }

    private static func workspaceCommands(_ commands: [RemoteWorkspaceToolsClient.Command]) -> [String] {
        commands.map(\.rawValue)
    }

    private static func capabilitySummary(_ supported: Set<String>) -> String {
        capabilityWaves.map { wave, commands in
            let available = commands.filter(supported.contains).joined(separator: "、")
            let missing = commands.filter { !supported.contains($0) }.joined(separator: "、")
            return "\(wave)　支持：\(available.isEmpty ? "无" : available)　缺少：\(missing.isEmpty ? "无" : missing)"
        }.joined(separator: "\n")
    }

    private static func releaseVersion(_ value: String) -> String? {
        guard let range = value.range(of: #"\Av?[0-9]{1,4}(\.[0-9]{1,4}){2}(?=\z|[-+])"#, options: .regularExpression) else { return nil }
        return String(value[range])
    }

    // ConnectionLog currently emits only app-authored events. Treat any other caller input as untrusted.
    private static let shareableEvents: Set<String> = {
        let knownErrors: [any Error] = [
            RelaySessionError.macOffline, MacNetworkAccessError.unavailable,
            MacError.server("证书"), MacError.server("授权已失效"), MacError.server(""),
            MacError.invalidResponse, MacError.disconnected, URLError(.timedOut),
            NWError.posix(.ECONNREFUSED), NWError.posix(.EHOSTUNREACH), NWError.posix(.ECONNRESET),
            NWError.posix(.ETIMEDOUT), NWError.dns(0), NWError.tls(0)
        ]
        return Set(knownErrors.map { "失败：\(ConnectionDiagnosis.explain($0).cause)" })
            .union(["已恢复连接", "失败：无法读取 Mac 配对信息"])
    }()

    private static func shareableConnectionEvent(_ line: String) -> String? {
        let fields = line.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: false)
        guard fields.count == 2, shareableEvents.contains(String(fields[1])),
              fields[0].range(of: #"\A(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\z"#, options: .regularExpression) != nil
        else { return nil }
        return line
    }
}

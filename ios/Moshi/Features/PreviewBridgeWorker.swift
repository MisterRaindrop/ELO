import Foundation
import Network
import MoshiCore

/// The actor owns listener and socket lifetimes. The Network framework delivers
/// callbacks on the preview queue, and the I/O loops run outside the UI actor.
actor PreviewBridgeWorker {
    enum Mode: Sendable {
        case legacy(hostID: String, port: Int, path: String, ipv6: Bool, targetHost: String?)
        case simulator(id: String, input: SimulatorSessionInput)
    }

    private enum Route: Sendable {
        case proxy(lease: String, remotePort: Int, ipv6: Bool, targetHost: String?)
        case simulator(String, SimulatorSessionInput)
    }

    private let client: MacClient
    private let mode: Mode
    private let cookie: String
    private let report: @MainActor @Sendable (String, Bool) -> Void
    private let queue = DispatchQueue(label: "app.moshi.preview-bridge")
    private var listener: NWListener?
    private var readiness: CheckedContinuation<Int, Error>?
    private var sockets: [UUID: Task<Void, Never>] = [:]
    private var keepalive: Task<Void, Never>?
    private var lease: String?
    private var stopped = false

    init(client: MacClient, mode: Mode, cookie: String, report: @escaping @MainActor @Sendable (String, Bool) -> Void) {
        self.client = client
        self.mode = mode
        self.cookie = cookie
        self.report = report
    }

    func start() async throws -> URL {
        try Task.checkCancellation()
        guard !stopped else { throw CancellationError() }
        let route: Route
        let path: String
        switch mode {
        case let .legacy(hostID, port, initialPath, ipv6, targetHost):
            guard initialPath.hasPrefix("/"), !initialPath.hasPrefix("//") else { throw MacError.invalidResponse }
            let destination = targetHost.flatMap { ChatLink.isLoopbackHost($0) || $0 == "0.0.0.0" ? nil : $0 }
            // Allow the open to return its lease even if stop() is called during
            // startup, so the late reply can still be closed.
            let opened = try await Task { [client] in
                var input: [String: JSONValue] = [
                    "requestId": .string(UUID().uuidString), "hostID": .string(hostID), "port": .number(Double(port)), "ipv6": .bool(ipv6)
                ]
                if let destination { input["targetHost"] = .string(destination) }
                return try await client.mobileFeature(.previewOpen, input: .object(input))
            }.value
            guard let id = opened["leaseID"].string else { throw MacError.invalidResponse }
            if stopped || Task.isCancelled {
                close("leaseID", id)
                throw CancellationError()
            }
            if let destination, opened["targetHost"].string != destination {
                close("leaseID", id)
                throw MacError.server("配对的 Mac Hub 不支持指定隧道目标，请更新后重试。")
            }
            lease = id
            route = .proxy(lease: id, remotePort: port, ipv6: ipv6, targetHost: destination)
            path = initialPath
        case .simulator(let id, let input):
            route = .simulator(id, input)
            path = "/"
        }
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let parameters = NWParameters(tls: nil, tcp: tcp)
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        listener.newConnectionHandler = { [weak self, weak listener] connection in
            guard let self, let port = listener?.port else { connection.cancel(); return }
            Task { await self.accept(connection, port: Int(port.rawValue), route: route) }
        }
        listener.stateUpdateHandler = { [weak self, weak listener] state in
            let port = listener?.port
            Task { await self?.listenerChanged(state, port: port) }
        }
        let port = try await withCheckedThrowingContinuation { continuation in
            readiness = continuation
            listener.start(queue: queue)
        }
        guard !stopped, !Task.isCancelled else { throw CancellationError() }
        guard let url = URL(string: "http://127.0.0.1:\(port)\(path)") else { throw MacError.invalidResponse }
        if let lease {
            keepalive = Task { [weak self, client] in
                do {
                    while !Task.isCancelled {
                        try await Task.sleep(for: .seconds(30))
                        _ = try await client.mobileFeature(.previewKeepalive, input: ["leaseID": .string(lease)])
                    }
                } catch {
                    if !Task.isCancelled { await self?.fail(error) }
                }
            }
        }
        return url
    }

    func stop() {
        guard !stopped else { return }
        stopped = true
        listener?.stateUpdateHandler = nil
        listener?.newConnectionHandler = nil
        listener?.cancel()
        listener = nil
        readiness?.resume(throwing: CancellationError())
        readiness = nil
        keepalive?.cancel()
        keepalive = nil
        sockets.values.forEach { $0.cancel() }
        sockets.removeAll()
        if let lease { close("leaseID", lease) }
        lease = nil
    }

    private func close(_ field: String, _ id: String) {
        Task { [client] in _ = try? await client.mobileFeature(.previewClose, input: .object([field: .string(id)])) }
    }

    private func listenerChanged(_ state: NWListener.State, port: NWEndpoint.Port?) async {
        guard !stopped else { return }
        switch state {
        case .ready:
            if let port {
                readiness?.resume(returning: Int(port.rawValue))
                readiness = nil
            } else {
                await fail(MacError.invalidResponse)
            }
        case .failed(let error): await fail(error)
        case .cancelled: await fail(CancellationError())
        default: break
        }
    }

    private func fail(_ error: Error) async {
        guard !stopped else { return }
        let startup = readiness
        readiness = nil
        stop()
        if let startup { startup.resume(throwing: error) }
        else { await report(error.localizedDescription, true) }
    }

    private func accept(_ connection: NWConnection, port: Int, route: Route) {
        guard !stopped, sockets.count < 16 else { connection.cancel(); return }
        let id = UUID()
        let task = Task { [weak self, client, cookie, report] in
            defer { connection.cancel() }
            do {
                try await withTaskCancellationHandler {
                    switch route {
                    case .proxy(let lease, let remotePort, let ipv6, let targetHost):
                        try await Self.proxy(connection, client: client, lease: lease, port: port,
                                             remotePort: remotePort, ipv6: ipv6, targetHost: targetHost, cookie: cookie)
                    case .simulator(let simulatorID, let input):
                        try await SimulatorDirectBridge.serve(connection, client: client, simulatorID: simulatorID,
                                                              input: input, port: port, cookie: cookie)
                    }
                } onCancel: { connection.cancel() }
            } catch {
                if !Task.isCancelled, case .simulator = route, SimulatorRTCError.isTerminal(error) {
                    await report("画面已关闭，请重新打开预览。", true)
                } else if !Task.isCancelled, case .proxy = route {
                    await report("预览连接中断：\(error.localizedDescription)", false)
                }
            }
            await self?.removeSocket(id)
        }
        sockets[id] = task
        connection.start(queue: queue)
    }

    private func removeSocket(_ id: UUID) { sockets[id] = nil }

    private static func proxy(_ connection: NWConnection, client: MacClient, lease: String, port: Int,
                              remotePort: Int, ipv6: Bool, targetHost: String?, cookie: String) async throws {
        var socket = PreviewSocket(connection)
        guard let request = try await socket.readRequest(maximumHeader: 100_000) else { return }
        guard request.authorized(port: port, cookie: cookie) else { throw MacError.server("预览来源不匹配") }
        let opened = try await Task {
            try await client.mobileFeature(.previewConnect, input: ["leaseID": .string(lease), "requestId": .string(UUID().uuidString)])
        }.value
        guard let channel = opened["channelID"].string else { throw MacError.invalidResponse }
        defer {
            Task { _ = try? await client.mobileFeature(.previewClose, input: ["channelID": .string(channel)]) }
        }
        try Task.checkCancellation()
        var first = Data(request.rewritten(remotePort: remotePort, localPort: port, ipv6: ipv6, targetHost: targetHost).utf8)
        var buffered = socket.buffer
        // Hub caps a write at 200,000 base64 bytes.
        if first.count + buffered.count <= 150_000 {
            first.append(buffered)
            buffered = Data()
        }
        try await withThrowingTaskGroup(of: Bool.self) { [first, buffered] group in
            group.addTask {
                var sequence = 1
                try await write(first, sequence: sequence, client: client, channel: channel)
                if !buffered.isEmpty {
                    sequence += 1
                    try await write(buffered, sequence: sequence, client: client, channel: channel)
                }
                while let data = try await PreviewSocket.receive(connection) {
                    sequence += 1
                    try await write(data, sequence: sequence, client: client, channel: channel)
                }
                return false
            }
            group.addTask {
                var cursor = 0
                while !Task.isCancelled {
                    let output: JSONValue
                    do {
                        output = try await client.mobileFeature(.previewPoll, input: ["channelID": .string(channel), "cursor": .number(Double(cursor))])
                    } catch MacError.server("已有预览读取正在进行") {
                        // Older Hubs serialize polls. A retried socket may reach
                        // the Hub before the previous read with this cursor ends.
                        try await Task.sleep(for: .milliseconds(250))
                        continue
                    }
                    guard let data = Data(base64Encoded: output["data"].string ?? ""),
                          let next = Int(exactly: output["cursor"].number ?? 0), next >= cursor else { throw MacError.invalidResponse }
                    if !data.isEmpty { try await PreviewSocket.send(data, to: connection) }
                    cursor = next
                    if output["closed"].bool { break }
                }
                return true
            }
            defer { group.cancelAll() }
            // A client may half-close its write side while the server streams a response.
            while let responseDone = try await group.next() {
                if responseDone { break }
            }
        }
    }

    private static func write(_ data: Data, sequence: Int, client: MacClient, channel: String) async throws {
        _ = try await client.mobileFeature(.previewWrite, input: [
            "channelID": .string(channel), "sequence": .number(Double(sequence)), "data": .string(data.base64EncodedString())
        ])
    }
}

struct PreviewRequest {
    let requestLine: String
    let method: String
    let target: String
    let version: String
    let headers: [(name: String, value: String)]

    func values(_ name: String) -> [String] {
        headers.compactMap { $0.name.lowercased() == name ? $0.value : nil }
    }

    func authorized(port: Int, cookie: String, requireOrigin: Bool = false) -> Bool {
        let origins = values("origin")
        let expected = ["http://127.0.0.1:\(port)"]
        return values("host") == ["127.0.0.1:\(port)"]
            && (origins == expected || (!requireOrigin && origins.isEmpty))
            && values("cookie").contains { value in
                value.split(separator: ";").contains { $0.trimmingCharacters(in: .whitespaces) == "MoshiPreview=\(cookie)" }
            }
    }

    func rewritten(remotePort: Int, localPort: Int, ipv6: Bool = false, targetHost: String? = nil) -> String {
        let upgrade = values("upgrade").contains { $0.lowercased() == "websocket" }
        let origin = "http://127.0.0.1:\(localPort)"
        let host = targetHost ?? (ipv6 ? "::1" : "127.0.0.1")
        let formatted = host.contains(":") ? "[\(host.replacingOccurrences(of: "%", with: "%25"))]" : host
        let remoteHost = targetHost != nil && remotePort == 80 ? formatted : "\(formatted):\(remotePort)"
        let remoteOrigin = "http://\(remoteHost)"
        var result = [requestLine]
        for (key, value) in headers {
            switch key.lowercased() {
            case "host": result.append("Host: \(remoteHost)")
            case "origin": result.append("Origin: \(remoteOrigin)")
            case "referer":
                if value == origin || value.hasPrefix(origin + "/") {
                    result.append("Referer: " + remoteOrigin + value.dropFirst(origin.count))
                } else {
                    result.append("\(key): \(value)")
                }
            case "connection": if upgrade { result.append("\(key): \(value)") }
            case "cookie":
                let cookies = value.components(separatedBy: ";")
                    .map { $0.trimmingCharacters(in: .whitespaces) }
                    .filter { !$0.isEmpty && !$0.hasPrefix("MoshiPreview=") }
                    .joined(separator: "; ")
                if !cookies.isEmpty { result.append("Cookie: \(cookies)") }
            default: result.append("\(key): \(value)")
            }
        }
        if !upgrade { result.append("Connection: close") }
        return result.joined(separator: "\r\n") + "\r\n\r\n"
    }
}

struct PreviewSocket {
    private static let headerEnd = Data([13, 10, 13, 10])
    let connection: NWConnection
    private(set) var buffer = Data()

    init(_ connection: NWConnection) { self.connection = connection }

    mutating func readRequest(maximumHeader: Int) async throws -> PreviewRequest? {
        var searchStart = buffer.startIndex
        while true {
            if let end = buffer.range(of: Self.headerEnd, in: searchStart..<buffer.endIndex) {
                guard end.upperBound - buffer.startIndex <= maximumHeader,
                      let text = String(data: buffer[..<end.lowerBound], encoding: .utf8) else { throw MacError.invalidResponse }
                buffer = buffer[end.upperBound...]
                let lines = text.components(separatedBy: "\r\n")
                let requestLine = lines[0]
                let fields = requestLine.split(separator: " ", omittingEmptySubsequences: false)
                guard fields.count == 3, fields.allSatisfy({ !$0.isEmpty }) else { throw MacError.invalidResponse }
                let headers = try lines.dropFirst().map { line in
                    guard let colon = line.firstIndex(of: ":"), colon != line.startIndex else { throw MacError.invalidResponse }
                    return (String(line[..<colon]), line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces))
                }
                return PreviewRequest(requestLine: requestLine, method: String(fields[0]), target: String(fields[1]), version: String(fields[2]), headers: headers)
            }
            guard buffer.count < maximumHeader else { throw MacError.invalidResponse }
            guard let next = try await Self.receive(connection) else {
                if buffer.isEmpty { return nil }
                throw MacError.invalidResponse
            }
            // Only the last three bytes can form a terminator with the next chunk.
            let overlapStart = max(0, buffer.count - Self.headerEnd.count + 1)
            buffer.append(next)
            searchStart = buffer.startIndex + overlapStart
        }
    }

    mutating func readBody(length: Int) async throws -> Data {
        while buffer.count < length {
            guard let next = try await Self.receive(connection) else { throw MacError.invalidResponse }
            buffer.append(next)
        }
        let body = buffer.prefix(length)
        buffer = buffer.dropFirst(length)
        return body
    }

    static func receive(_ connection: NWConnection) async throws -> Data? {
        try Task.checkCancellation()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, complete, error in
                    if let error { continuation.resume(throwing: error) }
                    else if let data, !data.isEmpty { continuation.resume(returning: data) }
                    else if complete { continuation.resume(returning: nil) }
                    else { continuation.resume(throwing: MacError.invalidResponse) }
                }
            }
        } onCancel: { connection.cancel() }
    }

    static func send(_ data: Data, to connection: NWConnection) async throws {
        try Task.checkCancellation()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                connection.send(content: data, completion: .contentProcessed { error in
                    if let error { continuation.resume(throwing: error) } else { continuation.resume() }
                })
            }
        } onCancel: { connection.cancel() }
    }
}

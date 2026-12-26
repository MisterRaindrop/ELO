import Darwin
import Dispatch
import Foundation
import os

public final class LocalHTTPServer: CaptureStreamSink, @unchecked Sendable {
    private let token: String
    private let targetProvider: any CaptureTargetProvider
    private let inputHandler: any InputHandling
    private let inspector: any ElementInspecting

    // All socket state and frame caches belong to this queue. No blocking socket
    // calls or application callbacks run on it.
    private let queue = DispatchQueue(label: "elo.window.http", qos: .userInitiated)
    private let queueKey = DispatchSpecificKey<Void>()
    private var listener: DispatchSourceRead?
    private var timer: DispatchSourceTimer?
    private var port = 0
    private var clients: [Int32: Client] = [:]
    private let mjpegClientCount = OSAllocatedUnfairLock(initialState: 0)
    private var descriptionRecord: Data?
    private var keyframeRecord: Data?
    private var jpegFrame: Data?

    public var hasMJPEGClients: Bool {
        mjpegClientCount.withLock { $0 > 0 }
    }

    public init(token: String, targetProvider: any CaptureTargetProvider,
                inputHandler: any InputHandling, inspector: any ElementInspecting) {
        self.token = token
        self.targetProvider = targetProvider
        self.inputHandler = inputHandler
        self.inspector = inspector
        queue.setSpecific(key: queueKey, value: ())
    }

    public func start() throws -> Int {
        try queue.sync {
            if listener != nil { return port }
            guard !token.isEmpty, token.utf8.allSatisfy({ (33...126).contains($0) && $0 != 59 }) else {
                throw POSIXError(.EINVAL)
            }
            let fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
            guard fd >= 0 else { throw Self.socketError() }
            var address = sockaddr_in()
            address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            address.sin_family = sa_family_t(AF_INET)
            address.sin_port = 0
            address.sin_addr.s_addr = inet_addr("127.0.0.1")
            do {
                try Self.configure(fd)
                try Self.enable(fd, SOL_SOCKET, SO_REUSEADDR)
                var length = socklen_t(address.sin_len)
                try withUnsafeMutablePointer(to: &address) { pointer in
                    try pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { addr in
                        guard Darwin.bind(fd, addr, length) == 0, listen(fd, SOMAXCONN) == 0,
                              getsockname(fd, addr, &length) == 0 else { throw Self.socketError() }
                    }
                }
            } catch {
                Darwin.close(fd)
                throw error
            }
            port = Int(UInt16(bigEndian: address.sin_port))
            let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
            source.setEventHandler { [weak self] in self?.acceptClients(fd) }
            source.setCancelHandler { Darwin.close(fd) }
            listener = source
            source.activate()

            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + 1, repeating: 1)
            timer.setEventHandler { [weak self] in self?.expireClients() }
            self.timer = timer
            timer.activate()
            return port
        }
    }

    public func stop() {
        if DispatchQueue.getSpecific(key: queueKey) != nil {
            shutDown()
        } else {
            queue.sync { shutDown() }
        }
    }

    deinit { stop() }

    private func shutDown() {
        timer?.cancel()
        timer = nil
        listener?.cancel()
        listener = nil
        for client in clients.values { disconnect(client) }
        descriptionRecord = nil
        keyframeRecord = nil
        jpegFrame = nil
    }

    private static func socketError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }

    private static func enable(_ fd: Int32, _ level: Int32, _ option: Int32) throws {
        var on: Int32 = 1
        guard setsockopt(fd, level, option, &on, socklen_t(MemoryLayout.size(ofValue: on))) == 0
        else { throw socketError() }
    }

    private static func configure(_ fd: Int32) throws {
        try enable(fd, SOL_SOCKET, SO_NOSIGPIPE)
        try enable(fd, IPPROTO_TCP, TCP_NODELAY)
        let flags = fcntl(fd, F_GETFL)
        guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0,
              fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 else { throw socketError() }
    }

    private enum Stream { case video, mjpeg }

    private final class Client: @unchecked Sendable {
        let fd: Int32
        let reader: DispatchSourceRead
        let writer: DispatchSourceWrite
        var monitoringWrites = false
        var lastRead = DispatchTime.now()
        var lastWrite = DispatchTime.now()
        var incoming = Data()
        var outgoing = Data()
        var pendingJPEG: Data?
        var closing = false
        var operation: Task<Void, Never>?
        var stream: Stream?
        var waitingForKeyframe = true

        init(fd: Int32, queue: DispatchQueue) {
            self.fd = fd
            reader = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
            writer = DispatchSource.makeWriteSource(fileDescriptor: fd, queue: queue)
            // A descriptor cannot be reused until both sources have retired.
            let retired = DispatchGroup()
            retired.enter()
            retired.enter()
            reader.setCancelHandler { retired.leave() }
            writer.setCancelHandler { retired.leave() }
            retired.notify(queue: queue) { Darwin.close(fd) }
        }
    }

    private func acceptClients(_ fd: Int32) {
        guard listener?.handle == UInt(fd) else { return }
        while true {
            let socket = Darwin.accept(fd, nil, nil)
            if socket < 0 {
                if errno == EINTR { continue }
                return
            }
            guard clients.count < 64, (try? Self.configure(socket)) != nil else {
                Darwin.close(socket)
                continue
            }
            let client = Client(fd: socket, queue: queue)
            clients[socket] = client
            client.reader.setEventHandler { [weak self, weak client] in
                if let client { self?.read(client) }
            }
            client.writer.setEventHandler { [weak self, weak client] in
                if let client { self?.flush(client) }
            }
            client.reader.activate()
            // Resume the writable source only after a nonblocking send stalls.
        }
    }

    private func disconnect(_ client: Client) {
        guard clients[client.fd] === client else { return }
        if client.stream == .mjpeg {
            mjpegClientCount.withLock { $0 = max(0, $0 - 1) }
        }
        clients.removeValue(forKey: client.fd)
        shutdown(client.fd, SHUT_RDWR)
        client.reader.cancel()
        client.writer.cancel()
        if !client.monitoringWrites { client.writer.resume() }
        if let operation = client.operation {
            operation.cancel()
            client.reader.resume()
        }
    }

    private func expireClients() {
        let now = DispatchTime.now()
        for client in clients.values {
            if client.monitoringWrites && now > client.lastWrite + 3 {
                disconnect(client)
            } else if client.stream == nil && client.operation == nil && now > client.lastRead + 30 {
                disconnect(client)
            }
        }
    }

    private func send(_ data: Data, to client: Client, close: Bool = false) {
        guard clients[client.fd] === client, !client.closing else { return }
        client.closing = close
        if client.monitoringWrites {
            if client.stream == .mjpeg {
                // Always keep only the latest JPEG frame so slow links never build lag.
                client.pendingJPEG = data
                return
            }
            // Keep video queue tight (~512KB) so stalled links don't accumulate seconds of lag,
            // while never dropping small avcC configuration headers.
            if client.stream == .video && data.count > 1024 && client.outgoing.count + data.count > 512_000 {
                client.waitingForKeyframe = true
                targetProvider.requestImmediateKeyframe()
                return
            }
            guard client.outgoing.count + data.count <= 2_000_000 else { disconnect(client); return }
            client.outgoing.append(data)
        } else {
            client.outgoing = data
            client.lastWrite = .now()
            flush(client)
        }
    }

    private func flush(_ client: Client) {
        while !client.outgoing.isEmpty {
            let sent = client.outgoing.withUnsafeBytes {
                Darwin.send(client.fd, $0.baseAddress, $0.count, 0)
            }
            if sent < 0 && errno == EINTR { continue }
            if sent < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
                if !client.monitoringWrites {
                    client.monitoringWrites = true
                    client.writer.resume()
                }
                return
            }
            guard sent > 0 else { disconnect(client); return }
            client.lastWrite = .now()
            client.outgoing.removeFirst(sent)
        }
        if client.monitoringWrites {
            client.monitoringWrites = false
            client.writer.suspend()
        }
        if let latestJPEG = client.pendingJPEG, !client.closing {
            client.pendingJPEG = nil
            send(latestJPEG, to: client)
            return
        }
        if client.closing { disconnect(client) }
    }

    // MARK: - Streaming

    public func didReceiveAVCCRecord(_ record: Data, isDescription: Bool, isKeyframe: Bool) {
        queue.async { [weak self] in
            guard let self else { return }
            if isDescription {
                if self.descriptionRecord != record { self.keyframeRecord = nil }
                self.descriptionRecord = record
            } else if isKeyframe {
                self.keyframeRecord = record
            }
            for client in self.clients.values where client.stream == .video {
                if isDescription {
                    client.waitingForKeyframe = true
                } else if isKeyframe {
                    client.waitingForKeyframe = false
                } else if client.waitingForKeyframe {
                    continue
                }
                self.send(record, to: client)
            }
        }
    }

    public func didReceiveJPEGFrame(_ jpeg: Data) {
        var frame = Data("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: \(jpeg.count)\r\n\r\n".utf8)
        frame.append(jpeg)
        frame.append(contentsOf: [13, 10])
        let immutableFrame = frame
        queue.async { [weak self] in
            guard let self else { return }
            self.jpegFrame = immutableFrame
            for client in self.clients.values where client.stream == .mjpeg { self.send(immutableFrame, to: client) }
        }
    }

    private func stream(_ stream: Stream, to client: Client) {
        guard clients.values.filter({ $0.stream != nil }).count < 4 else {
            respond(.error("429 Too Many Requests", "Too many streams."), to: client)
            return
        }
        client.incoming = Data()
        client.stream = stream
        if stream == .mjpeg {
            mjpegClientCount.withLock { $0 += 1 }
        }
        let type = stream == .video ? "application/octet-stream" : "multipart/x-mixed-replace; boundary=frame"
        send(Data(("HTTP/1.1 200 OK\r\nContent-Type: \(type)\r\n" +
                   "Cache-Control: no-store\r\nConnection: close\r\n\r\n").utf8), to: client)
        if stream == .video {
            if let descriptionRecord { send(descriptionRecord, to: client) }
            // Send cached IDR for instant first paint, then IMMEDIATELY request a fresh
            // live IDR keyframe so live delta frames begin flowing within ~15ms instead
            // of waiting seconds for the next periodic GOP keyframe.
            if let keyframeRecord { send(keyframeRecord, to: client) }
            targetProvider.requestImmediateKeyframe()
        } else {
            if let jpegFrame {
                send(jpegFrame, to: client)
            }
            targetProvider.requestImmediateKeyframe()
        }
    }

    // MARK: - HTTP/1.1

    private static let separator = Data("\r\n\r\n".utf8)
    private static let maxHeader = 32 * 1024
    private static let maxBody = 16 * 1024
    private static let viewer = Data("""
        <!doctype html><html><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <title>ELO · Window Preview</title>
        <style>body{margin:0;background:#111}img{display:block;width:100%;height:100dvh;object-fit:contain}</style>
        </head><body><img src="/mjpeg" alt="ELO window preview"></body></html>
        """.utf8)

    private struct Request {
        let method: String
        let path: String
        let bootstrap: Bool
        var authenticated = false
        var keepAlive = true
        var length: Int?

        init?(_ header: Data, token: String) {
            guard let text = String(data: header, encoding: .utf8) else { return nil }
            let lines = text.components(separatedBy: "\r\n")
            let parts = lines[0].split(separator: " ")
            guard parts.count == 3, parts[2] == "HTTP/1.1", parts[1].first == "/",
                  let url = URLComponents(string: String(parts[1])), url.host == nil else { return nil }
            method = String(parts[0])
            path = url.percentEncodedPath
            bootstrap = method == "GET" && path == "/" &&
                url.queryItems?.first(where: { $0.name == "token" })?.value == token
            for line in lines.dropFirst() {
                guard let colon = line.firstIndex(of: ":"), colon != line.startIndex else { return nil }
                let name = line[..<colon].lowercased()
                let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                switch name {
                case "cookie":
                    if value.split(separator: ";").contains(where: {
                        $0.trimmingCharacters(in: .whitespaces) == "MoshiSimulator=\(token)"
                    }) { authenticated = true }
                case "connection":
                    if value.lowercased().split(separator: ",").contains(where: {
                        $0.trimmingCharacters(in: .whitespaces) == "close"
                    }) { keepAlive = false }
                case "content-length":
                    guard length == nil, value.utf8.allSatisfy({ (48...57).contains($0) }),
                          let size = Int(value) else { return nil }
                    length = size
                case "transfer-encoding":
                    // The direct bridge uses a single Content-Length for every POST.
                    return nil
                default: break
                }
            }
        }
    }

    private func read(_ client: Client) {
        var bytes = [UInt8](repeating: 0, count: 16 * 1024)
        let count = Darwin.recv(client.fd, &bytes, bytes.count, 0)
        if count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) { return }
        // Continue monitoring the read side during a stream, even with no new
        // frames, so a peer FIN immediately frees its slot.
        guard count > 0, client.stream == nil, !client.closing else { disconnect(client); return }
        client.lastRead = .now()
        client.incoming.append(contentsOf: bytes.prefix(count))
        processRequest(client)
    }

    private func processRequest(_ client: Client) {
        guard let delimiter = client.incoming.range(of: Self.separator) else {
            if client.incoming.count > Self.maxHeader { respond(.badRequest, to: client) }
            return
        }
        let header = client.incoming[..<delimiter.lowerBound]
        guard header.count <= Self.maxHeader, let request = Request(header, token: token) else {
            respond(.badRequest, to: client)
            return
        }
        guard request.authenticated || request.bootstrap else {
            respond(.error("403 Forbidden", "Invalid simulator cookie."), to: client)
            return
        }
        if request.method == "GET", (request.length ?? 0) != 0 {
            respond(.badRequest, to: client)
            return
        }
        switch (request.method, request.path) {
        case ("GET", "/"):
            var headers = "Referrer-Policy: no-referrer\r\n"
            if request.bootstrap {
                headers += "Set-Cookie: MoshiSimulator=\(token); Path=/; HttpOnly; SameSite=Strict\r\n"
            }
            respond(Response(status: "200 OK", type: "text/html; charset=utf-8", body: Self.viewer),
                    to: client, headers: headers)
        case ("GET", "/video"), ("GET", "/mjpeg"):
            stream(request.path == "/video" ? .video : .mjpeg, to: client)
        case ("POST", "/input"), ("POST", "/inspect"):
            guard let length = request.length, (1...Self.maxBody).contains(length) else {
                respond(.badRequest, to: client)
                return
            }
            let end = delimiter.upperBound + length
            guard end <= client.incoming.endIndex else { return }
            let body = client.incoming[delimiter.upperBound..<end]
            client.incoming.removeSubrange(..<end)
            // One operation per connection at a time, including pipelined requests.
            client.reader.suspend()
            client.operation = Task { [weak self] in
                guard !Task.isCancelled, let response = await self?.post(request.path, body: body) else { return }
                self?.queue.async { [weak self] in
                    guard let self, self.clients[client.fd] === client else { return }
                    client.operation = nil
                    client.reader.resume()
                    self.respond(response, to: client, keepAlive: request.keepAlive)
                    if request.keepAlive, !client.incoming.isEmpty, self.clients[client.fd] === client {
                        self.processRequest(client)
                    }
                }
            }
        default:
            respond(.error("404 Not Found", "Unknown route."), to: client)
        }
    }

    private struct InspectionPoint: Decodable {
        let x: Double
        let y: Double
    }

    private func post(_ path: String, body: Data) async -> Response {
        do {
            if path == "/inspect" {
                let point = try JSONDecoder().decode(InspectionPoint.self, from: body)
                guard (0...1).contains(point.x), (0...1).contains(point.y) else { return .badRequest }
                guard let target = targetProvider.currentTarget() else { return .unavailable }
                let result = await inspector.inspect(normalizedX: point.x, normalizedY: point.y, target: target)
                return Response(status: "200 OK", type: "application/json", body: try JSONEncoder().encode(result))
            }
            let envelope = try JSONDecoder().decode(DesktopInputEnvelope.self, from: body)
            let events = envelope.events ?? envelope.resolvedEvents()
            guard (1...32).contains(events.count) else { return .badRequest }
            for event in events {
                try event.validate()
                // Match the normalized coordinates and key codes accepted by the bridge.
                if let x = event.x, !(0...1).contains(x) { return .badRequest }
                if let y = event.y, !(0...1).contains(y) { return .badRequest }
                if let code = event.keyCode, UInt8(exactly: code) == nil { return .badRequest }
            }
            guard let target = targetProvider.currentTarget() else { return .unavailable }
            try await inputHandler.handle(events: events, target: target)
            return Response(status: "204 No Content", type: nil, body: Data())
        } catch let error as DesktopInputError {
            switch error {
            case .accessibilityRequired: return .error("403 Forbidden", error.localizedDescription)
            case .unavailable: return .error("409 Conflict", error.localizedDescription)
            case .invalid: return .error("400 Bad Request", error.localizedDescription)
            }
        } catch {
            return .badRequest
        }
    }

    private struct Response: Sendable {
        let status: String
        let type: String?
        let body: Data

        static let badRequest = error("400 Bad Request", "Invalid request.")
        static let unavailable = error("409 Conflict", "The selected window is unavailable.")

        static func error(_ status: String, _ message: String) -> Self {
            let data = try? JSONEncoder().encode(["error": message])
            return Self(status: status, type: "application/json", body: data ?? Data())
        }
    }

    private func respond(_ response: Response, to client: Client, keepAlive: Bool = false, headers: String = "") {
        var head = "HTTP/1.1 \(response.status)\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"
        if let type = response.type {
            head += "Content-Type: \(type)\r\nContent-Length: \(response.body.count)\r\n"
        }
        head += headers + "Connection: \(keepAlive ? "keep-alive" : "close")\r\n\r\n"
        var bytes = Data(head.utf8)
        bytes.append(response.body)
        send(bytes, to: client, close: !keepAlive)
    }
}

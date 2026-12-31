import Compression
import Foundation
import Network
import Security
import CryptoKit
import OSLog
import zlib

/// Private companion transport. The scanned certificate is the trust anchor;
/// no system trust store changes, cleartext fallback, redirects or proxies.
struct PinnedHTTPTransport: Sendable {
    let origin: URL
    let fingerprint: String
    var pool: PinnedConnectionPool = .shared
    var relay: RelaySessionManager? = nil
    var makeConnection: PinnedConnectionFactory = { NWConnection(host: .init($0), port: $1, using: $2) }
    var isDirectCandidate = false
    var directFirstByteTimeout: TimeInterval = PinnedHTTPRequest.directConnectTimeout
    // Folder transfers include a bounded manifest in addition to 64 MB of files.
    static let maximumBody = 64 * 1024 * 1024 + 256 * 1024 + 12

    /// `replaySafe`: the Mac treats a repeat of this exact request as the same
    /// operation (reads, or writes deduplicated by requestId). Only those reuse
    /// kept-alive connections, because a reused connection may be resent once.
    /// `retryOnConnectionReset` opts a deduplicated write into reset retries
    /// independently of whether the request uses keep-alive.
    func data(
        for request: URLRequest, replaySafe: Bool = false, isIdempotentRead: Bool = false,
        retryOnConnectionReset: Bool = false
    ) async throws -> (Data, URLResponse) {
        try await retryingReset(request, replaySafe: replaySafe, isIdempotentRead: isIdempotentRead,
                                retryOnConnectionReset: retryOnConnectionReset, acceptGzip: true) { operation, message in
            try await operation.run(message, timeout: request.timeoutInterval)
        }
    }

    /// Relay control requests use the WebSocket trust policy and a single, short-lived
    /// connection. Do not pool, replay enrollment, or follow redirects with credentials.
    func uplinkData(for request: URLRequest) async throws -> (Data, Int) {
        try Task.checkCancellation()
        let pin = try RelayWebSocketClient.parseFingerprint(fingerprint)
        let prepared = try prepare(request, replaySafe: false)
        let operation = PinnedHTTPRequest(
            host: prepared.host, port: prepared.port, fingerprint: fingerprint, url: prepared.url,
            makeRelayConnection: { [makeConnection] in
                let tls = RelayWebSocketClient.tlsOptions(fingerprint: pin, queue: .global())
                return makeConnection(prepared.host, prepared.port, NWParameters(tls: tls, tcp: NWProtocolTCP.Options()))
            }
        )
        let (bytes, response) = try await withTaskCancellationHandler {
            try await operation.run(prepared.message, timeout: request.timeoutInterval,
                                    decoder: HTTPResponseDecoder(maximumBody: 4 * 1024 * 1024, allowGzip: false))
        } onCancel: { operation.cancel() }
        guard let http = response as? HTTPURLResponse else { throw MacError.invalidResponse }
        return (bytes, http.statusCode)
    }

    private func retryingReset<T>(
        _ request: URLRequest, replaySafe: Bool = false, isIdempotentRead: Bool = false,
        retryOnConnectionReset: Bool = false, acceptGzip: Bool = false,
        perform: (PinnedHTTPRequest, Data) async throws -> T
    ) async throws -> T {
        let isRead = isIdempotentRead || (request.httpMethod ?? "GET") == "GET"
        let canRetry = !isDirectCandidate && (isRead || retryOnConnectionReset)
        let firstByteTimeout: TimeInterval? = (isDirectCandidate && isRead) ? directFirstByteTimeout : nil
        let requestId = request.value(forHTTPHeaderField: "X-Request-Id") ?? UUID().uuidString
        try Task.checkCancellation()
        let prepared = try prepare(request, replaySafe: replaySafe, acceptGzip: acceptGzip)
        var attempt = 0
        while true {
            try Task.checkCancellation()
            var operation: PinnedHTTPRequest?
            do {
                let current = try await makeRequest(prepared, usePool: replaySafe && attempt == 0,
                                                    retryPooledRequest: !isDirectCandidate && !canRetry,
                                                    firstByteTimeout: firstByteTimeout)
                operation = current
                return try await withTaskCancellationHandler {
                    try await perform(current, prepared.message)
                } onCancel: { current.cancel() }
            } catch {
                try Task.checkCancellation()
                let isReset = Self.isConnectionReset(error)
                if !isReset {
                    guard case RelayWebSocketError.closed = error else {
                        throw await candidateFailure(error, operation: operation, requestId: requestId)
                    }
                    // Terminal diagnostics need the wire code. Other requests retain
                    // the existing actionable Relay errors for private close codes.
                    guard ["/v1/terminal/open", "/v1/terminal/poll", "/v1/terminal/stream"].contains(prepared.path) else {
                        throw RelaySessionError.map(error)
                    }
                }
                let phase = await operation?.failurePhase() ?? .route
                let diagnostic = MacTransportError(requestId: requestId, route: relay == nil ? .direct : .relay,
                                                   phase: phase, underlying: error)
                Self.logger.debug("\(diagnostic.diagnosticDescription, privacy: .public)")
                guard isReset, canRetry, attempt < 2 else { throw diagnostic }
                attempt += 1
                try await Task.sleep(for: .milliseconds(100 * attempt))
            }
        }
    }

    private static let logger = Logger(subsystem: "app.moshi", category: "MacHTTP")

    func closeAll() { pool.closeAll() }

    static func isNetworkFailure(_ error: any Error) -> Bool {
        if error is MacTransportError || error is MacNetworkAccessError || error is NWError { return true }
        guard let urlError = error as? URLError else { return false }
        return [.timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost,
                .cannotFindHost, .dnsLookupFailed, .secureConnectionFailed, .serverCertificateUntrusted,
                .dataNotAllowed].contains(urlError.code)
    }

    private func candidateFailure(
        _ error: any Error, operation: PinnedHTTPRequest?, requestId: String
    ) async -> any Error {
        guard isDirectCandidate, Self.isNetworkFailure(error), !(error is MacTransportError) else { return error }
        let phase = await operation?.failurePhase() ?? .route
        return MacTransportError(requestId: requestId, route: .direct, phase: phase, underlying: error)
    }

    fileprivate static func isSocketReset(_ error: any Error) -> Bool {
        if let network = error as? NWError, case .posix(let code) = network {
            return [.ECONNRESET, .EPIPE, .ECONNABORTED, .ENOTCONN].contains(code)
        }
        let cause = error as NSError
        if cause.domain == NSPOSIXErrorDomain {
            return [ECONNRESET, EPIPE, ECONNABORTED, ENOTCONN].contains(Int32(clamping: cause.code))
        }
        return (error as? URLError)?.code == .networkConnectionLost
    }

    private static func isConnectionReset(_ error: any Error) -> Bool {
        if isSocketReset(error) { return true }
        if let relay = RelaySessionError.map(error) as? RelaySessionError {
            return relay == .disconnected || relay == .networkChanged
        }
        if case StreamMuxError.reset = error { return true }
        return false
    }

    func openStream(
        for request: URLRequest, readTimeout: TimeInterval? = nil,
        onReadFailure: (@Sendable (any Error) async -> Void)? = nil
    ) async throws -> PinnedHTTPStream {
        try await retryingReset(request) { operation, message in
            let contentType = try await operation.openStream(message, timeout: request.timeoutInterval, readTimeout: readTimeout)
            // A stream already delivered to the caller continues to report its
            // own failures. Only opening it is eligible for connection retry.
            return PinnedHTTPStream(contentType: contentType, readChunk: {
                do {
                    return try await withTaskCancellationHandler {
                        try await operation.nextChunk()
                    } onCancel: { operation.cancel() }
                } catch {
                    if !Task.isCancelled { await onReadFailure?(error) }
                    throw error
                }
            }, cancel: { operation.cancel() })
        }
    }

    private struct PreparedRequest {
        let url: URL
        let host: String
        let port: NWEndpoint.Port
        let path: String
        let message: Data
    }

    static func validFingerprint(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    private func prepare(_ request: URLRequest, replaySafe: Bool, fileSize: Int? = nil, acceptGzip: Bool = false) throws -> PreparedRequest {
        guard let url = request.url, url.scheme == "https", origin.scheme == "https",
              let host = url.host, !host.isEmpty, host == origin.host, (url.port ?? 443) == (origin.port ?? 443),
              url.user == nil, url.password == nil, url.fragment == nil,
              Self.validFingerprint(fingerprint),
              let port = NWEndpoint.Port(rawValue: UInt16(exactly: url.port ?? 443) ?? 0), port.rawValue != 0,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw MacError.invalidInvitation }
        let method = request.httpMethod ?? "GET"
        guard ["GET", "POST", "PUT", "DELETE"].contains(method), request.httpBodyStream == nil else { throw MacError.invalidResponse }
        let body = request.httpBody ?? Data()
        guard body.count <= Self.maximumBody else { throw URLError(.dataLengthExceedsMaximum) }
        let target = (components.percentEncodedPath.isEmpty ? "/" : components.percentEncodedPath) + (components.percentEncodedQuery.map { "?" + $0 } ?? "")
        guard target.utf8.allSatisfy({ (33...126).contains($0) }),
              host.utf8.allSatisfy({ $0 > 32 && $0 != 127 }) else { throw MacError.invalidResponse }
        let authority = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        var head = "\(method) \(target) HTTP/1.1\r\nHost: \(authority):\(port.rawValue)\r\nConnection: \(replaySafe ? "keep-alive" : "close")\r\nAccept-Encoding: \(acceptGzip ? "gzip" : "identity")\r\nContent-Length: \(fileSize ?? body.count)\r\n"
        for (name, value) in (request.allHTTPHeaderFields ?? [:]).sorted(by: { $0.key < $1.key }) {
            guard HTTPResponseDecoder.validHeaderName(name), HTTPResponseDecoder.validHeaderValue(value) else {
                throw MacError.invalidResponse
            }
            guard !["host", "connection", "content-length", "transfer-encoding", "accept-encoding"].contains(name.lowercased()) else { continue }
            head += "\(name): \(value)\r\n"
        }
        head += "\r\n"
        var message = Data(capacity: head.utf8.count + body.count)
        message.append(contentsOf: head.utf8)
        message.append(body)
        return PreparedRequest(url: url, host: host, port: port, path: components.path, message: message)
    }

    private func makeRequest(_ request: PreparedRequest, usePool: Bool, retryPooledRequest: Bool = false,
                             firstByteTimeout: TimeInterval? = nil) async throws -> PinnedHTTPRequest {
        let route = try await relay?.route(for: request.path)
        return PinnedHTTPRequest(host: request.host, port: request.port, fingerprint: fingerprint, url: request.url,
                                 pool: usePool ? pool : nil, poolScope: route?.poolScope,
                                 routePool: isDirectCandidate ? pool : nil,
                                 firstByteTimeout: firstByteTimeout,
                                 checkRelayLiveness: route?.checkLiveness, retryPooledRequest: retryPooledRequest,
                                 makeRelayConnection: route?.makeConnection, makeConnection: makeConnection)
    }

    func upload(for request: URLRequest, fromFile file: URL) async throws -> (Data, URLResponse) {
        try Task.checkCancellation()
        let info = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard info.isRegularFile == true, let size = info.fileSize, size <= Self.maximumBody else { throw URLError(.dataLengthExceedsMaximum) }
        let prepared = try prepare(request, replaySafe: false, fileSize: size)
        let operation = try await makeRequest(prepared, usePool: false)
        try Task.checkCancellation()
        do {
            return try await withTaskCancellationHandler {
                try await operation.run(prepared.message, timeout: request.timeoutInterval, upload: file, size: size)
            } onCancel: { operation.cancel() }
        } catch {
            let requestId = request.value(forHTTPHeaderField: "X-Request-Id") ?? UUID().uuidString
            throw await candidateFailure(error, operation: operation, requestId: requestId)
        }
    }

    func download(for request: URLRequest) async throws -> (URL, URLResponse) {
        try await retryingReset(request) { operation, message in
            let file = FileManager.default.temporaryDirectory.appending(path: "Moshi-download-\(UUID().uuidString)")
            do {
                guard FileManager.default.createFile(atPath: file.path, contents: nil,
                    attributes: [.posixPermissions: 0o600, .protectionKey: FileProtectionType.complete]) else {
                    throw CocoaError(.fileWriteUnknown)
                }
                let (_, response) = try await operation.run(message, timeout: request.timeoutInterval, download: file)
                try Task.checkCancellation()
                return (file, response)
            } catch {
                try? FileManager.default.removeItem(at: file)
                throw error
            }
        }
    }
}

/// A validated, single-consumer HTTP response body. Reads follow the consumer's
/// demand so a slow local socket cannot accumulate an unbounded video backlog.
public struct PinnedHTTPStream: Sendable {
    public let contentType: String
    let readChunk: @Sendable () async throws -> Data?
    public var chunks: AsyncThrowingStream<Data, Error> { AsyncThrowingStream(unfolding: readChunk) }
    public let cancel: @Sendable () -> Void
}

public struct MacTransportError: LocalizedError, Sendable {
    public enum Route: String, Sendable { case direct, relay }
    public enum Phase: String, Sendable { case route, connect, request, response }
    public let requestId: String
    public let route: Route
    public let phase: Phase
    public let underlying: any Error
    public var errorDescription: String? {
        if case RelayWebSocketError.closed = underlying, let relay = RelaySessionError.map(underlying) as? RelaySessionError {
            return relay.errorDescription
        }
        return "连接 Mac 时网络中断，请稍后重试。"
    }
    public var shortCause: String {
        if let cause = RelaySessionError.shortCause(for: underlying) { return cause }
        if PinnedHTTPTransport.isSocketReset(underlying) { return "conn-reset" }
        let error = underlying as NSError
        return "\(error.domain)-\(error.code)"
    }
    public var diagnosticDescription: String {
        "\(requestId) \(route.rawValue) \(phase.rawValue): \(shortCause)"
    }
}

public enum MacNetworkAccessError: LocalizedError, Equatable, Sendable {
    case localNetworkDenied, wifiDenied, cellularDenied, unavailable
    public var errorDescription: String? {
        switch self {
        case .localNetworkDenied:
            "此 App 尚未获准访问本地网络。请打开系统设置，允许本地网络访问，然后返回重试。"
        case .wifiDenied:
            "系统未允许此 App 使用无线局域网。请在系统设置中允许联网，然后返回重试。"
        case .cellularDenied:
            "系统未允许此 App 使用蜂窝网络。请允许蜂窝数据或连接 Wi-Fi，然后返回重试。"
        case .unavailable:
            "此 App 暂时无法通过当前网络连接 Mac。请确认已允许此 App 联网、手机 Tailscale 已连接，再重试。"
        }
    }
}

/// The small adapter lets tests exercise real request lifecycle handling with
/// deterministic permission/path transitions. Production always uses NWConnection.
protocol PinnedConnection: AnyObject, Sendable {
    var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)? { get set }
    var unsatisfiedReason: NWPath.UnsatisfiedReason? { get }
    var terminalError: (any Error)? { get }
    func start(queue: DispatchQueue)
    func send(_ data: Data, completion: @escaping @Sendable (NWError?) -> Void)
    func receive(completion: @escaping @Sendable (Data?, Bool, NWError?) -> Void)
    func cancel()
}

extension PinnedConnection { var terminalError: (any Error)? { nil } }

typealias PinnedConnectionFactory = @Sendable (String, NWEndpoint.Port, NWParameters) -> any PinnedConnection

extension NWConnection: PinnedConnection {
    var unsatisfiedReason: NWPath.UnsatisfiedReason? {
        guard let path = currentPath, path.status == .unsatisfied else { return nil }
        return path.unsatisfiedReason
    }

    func send(_ data: Data, completion: @escaping @Sendable (NWError?) -> Void) {
        send(content: data, completion: .contentProcessed(completion))
    }

    func receive(completion: @escaping @Sendable (Data?, Bool, NWError?) -> Void) {
        receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { data, _, eof, error in
            completion(data, eof, error)
        }
    }
}

/// Idle keep-alive connections that already passed the pinned-certificate check.
/// Only replay-safe requests use them: a reused connection the Mac closed while
/// idle fails before any response byte, and that request is sent once more on a
/// fresh connection. Idle connections expire before the Mac's keep-alive timeout.
final class PinnedConnectionPool: @unchecked Sendable {
    static let shared = PinnedConnectionPool()
    private let lock = NSLock()
    private struct Idle {
        let connection: any PinnedConnection
        let expires: DispatchTime
        let token = UUID()
    }
    private var idle = [String: [Idle]]()
    private var scopes = Set<String>()
    private var activeRequests: [ObjectIdentifier: @Sendable () -> Void] = [:]
    private var closed = false
    private let limit = 8

    func activate(_ scope: String) { _ = lock.withLock { scopes.insert(scope) } }
    func isActive(_ scope: String) -> Bool { lock.withLock { scopes.contains(scope) } }

    func invalidate(scopePrefix: String) {
        let removed = lock.withLock {
            scopes = scopes.filter { !$0.hasPrefix(scopePrefix) }
            return idle.keys.filter { $0.hasPrefix(scopePrefix) }.flatMap { idle.removeValue(forKey: $0) ?? [] }
        }
        removed.forEach { $0.connection.cancel() }
    }

    func track(_ request: PinnedHTTPRequest) -> Bool {
        lock.withLock {
            guard !closed else { return false }
            activeRequests[ObjectIdentifier(request)] = { [weak request] in request?.routeRetired() }
            return true
        }
    }

    func untrack(_ request: PinnedHTTPRequest) {
        lock.withLock { activeRequests[ObjectIdentifier(request)] = nil }
    }

    /// Permanently retires a dedicated pool, including its checked-out and streaming requests.
    func closeAll() {
        let (removed, active) = lock.withLock {
            closed = true
            let entries = idle.values.flatMap { $0 }
            let active = Array(activeRequests.values)
            idle.removeAll()
            scopes.removeAll()
            activeRequests.removeAll()
            return (entries, active)
        }
        removed.forEach { $0.connection.cancel() }
        active.forEach { $0() }
    }

    func take(_ key: String) -> (any PinnedConnection)? {
        let now = DispatchTime.now()
        let (found, expired): ((any PinnedConnection)?, [any PinnedConnection]) = lock.withLock {
            guard var entries = idle.removeValue(forKey: key) else { return (nil, []) }
            var expired: [any PinnedConnection] = []
            entries.removeAll { entry in
                guard entry.expires <= now else { return false }
                expired.append(entry.connection)
                return true
            }
            let found = entries.popLast()?.connection
            if !entries.isEmpty { idle[key] = entries }
            return (found, expired)
        }
        expired.forEach { $0.cancel() }
        return found
    }

    func evictIdle(scope: String) -> (any PinnedConnection)? {
        lock.withLock {
            guard let key = idle.keys.first(where: { $0.hasPrefix(scope) }), var entries = idle[key] else { return nil }
            let evicted = entries.removeFirst().connection
            idle[key] = entries.isEmpty ? nil : entries
            return evicted
        }
    }

    func put(_ connection: any PinnedConnection, key: String, lifetime: TimeInterval, scope: String? = nil) {
        let entry = Idle(connection: connection, expires: .now() + lifetime)
        let kept = lock.withLock {
            guard !closed, scope.map({ scopes.contains($0) }) ?? true,
                  (idle[key]?.count ?? 0) < limit else { return false }
            idle[key, default: []].append(entry)
            return true
        }
        guard kept else { connection.cancel(); return }
        DispatchQueue.global().asyncAfter(deadline: entry.expires) { [weak self, token = entry.token] in
            self?.expire(key: key, token: token)
        }
    }

    private func expire(key: String, token: UUID) {
        let connection = lock.withLock { () -> (any PinnedConnection)? in
            guard var entries = idle[key], let index = entries.firstIndex(where: { $0.token == token }) else { return nil }
            let removed = entries.remove(at: index)
            idle[key] = entries.isEmpty ? nil : entries
            return removed.connection
        }
        connection?.cancel()
    }
}

/// All mutable state is confined to one serial queue, including cancellation
/// before start. The queue is shared because pooled connections outlive the
/// request that opened them and deliver their callbacks on its queue.
final class PinnedHTTPRequest: @unchecked Sendable {
    private static let networkQueue = DispatchQueue(label: "app.moshi.pinned-https")
    private let queue = PinnedHTTPRequest.networkQueue
    private let host: String
    private let port: NWEndpoint.Port
    private let fingerprint: String
    private let url: URL
    private let makeConnection: PinnedConnectionFactory
    private let makeRelayConnection: (@Sendable () -> any PinnedConnection)?
    private let pool: PinnedConnectionPool?
    private let poolScope: String?
    private let routePool: PinnedConnectionPool?
    private let checkRelayLiveness: (@Sendable () async -> Void)?
    private var poolKey: String { "\(poolScope ?? "")|\(host):\(port.rawValue):\(fingerprint)" }
    private var uploadFile: FileHandle?
    private var downloadFile: FileHandle?
    private var uploadRemaining = 0
    private var connection: (any PinnedConnection)?
    private var continuation: CheckedContinuation<(Data, URLResponse), any Error>?
    private var message = Data()
    private var cancelled = false
    private var decoder = HTTPResponseDecoder()
    private var timer: DispatchWorkItem?
    private var totalTimeout: TimeInterval = 30
    private var requestDeadline: Date?
    private let firstByteTimeout: TimeInterval?
    private var firstByteTimerActive = false
    static let directConnectTimeout: TimeInterval = 3.0
    private var trustRejected = false
    private var requestSent = false
    private var waitingError: NWError?
    private var reused = false
    private var receivedBytes = false
    private var receiving = false
    private let retryPooledRequest: Bool
    private var keepAlive: TimeInterval?
    private var streaming = false
    private var streamReadTimeout: TimeInterval?
    private var streamHeader: CheckedContinuation<String, Error>?
    private var streamChunk: CheckedContinuation<Data?, Error>?
    private var streamResult: Result<Void, Error>?

    /// `pool` is set only for replay-safe requests; the message must then ask for keep-alive.
    init(host: String, port: NWEndpoint.Port, fingerprint: String, url: URL, pool: PinnedConnectionPool? = nil, poolScope: String? = nil,
         routePool: PinnedConnectionPool? = nil, firstByteTimeout: TimeInterval? = nil,
         checkRelayLiveness: (@Sendable () async -> Void)? = nil, retryPooledRequest: Bool = true,
         makeRelayConnection: (@Sendable () -> any PinnedConnection)? = nil,
         makeConnection: @escaping PinnedConnectionFactory = {
             NWConnection(host: .init($0), port: $1, using: $2)
         }) {
        self.host = host; self.port = port; self.fingerprint = fingerprint; self.url = url
        self.pool = pool; self.poolScope = poolScope; self.makeConnection = makeConnection
        self.makeRelayConnection = makeRelayConnection
        self.routePool = routePool
        self.firstByteTimeout = firstByteTimeout
        self.checkRelayLiveness = checkRelayLiveness
        self.retryPooledRequest = retryPooledRequest
    }
    deinit {
        routePool?.untrack(self)
        connection?.cancel()
    }

    func failurePhase() async -> MacTransportError.Phase {
        await withCheckedContinuation { result in
            queue.async {
                result.resume(returning: self.receiving ? .response : self.requestSent ? .request : .connect)
            }
        }
    }

    func cancel() {
        queue.async {
            self.cancelled = true
            self.fail(CancellationError())
        }
    }
    func routeRetired() {
        queue.async { self.fail(NWError.posix(.ECONNRESET)) }
    }
    func run(_ message: Data, timeout: TimeInterval, upload: URL? = nil, size: Int = 0, download: URL? = nil,
             decoder: HTTPResponseDecoder? = nil) async throws -> (Data, URLResponse) {
        try await withRelayRecovery {
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    self.continuation = continuation
                    self.decoder = decoder ?? HTTPResponseDecoder(allowGzip: upload == nil && download == nil)
                    do {
                        if let upload {
                            self.uploadFile = try FileHandle(forReadingFrom: upload)
                            self.uploadRemaining = size
                        }
                        if let download { self.downloadFile = try FileHandle(forWritingTo: download) }
                        self.start(message, timeout: timeout)
                    } catch { self.finish(.failure(error)) }
                }
            }
        }
    }
    func openStream(_ message: Data, timeout: TimeInterval, readTimeout: TimeInterval?) async throws -> String {
        try await withRelayRecovery {
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    self.streaming = true
                    self.streamReadTimeout = readTimeout
                    self.streamHeader = continuation
                    self.decoder = HTTPResponseDecoder(maximumBody: nil, allowGzip: false)
                    self.start(message, timeout: timeout)
                }
            }
        }
    }
    func nextChunk() async throws -> Data? {
        try await withRelayRecovery {
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    if self.cancelled { continuation.resume(throwing: CancellationError()); return }
                    guard self.streamChunk == nil else { continuation.resume(throwing: MacError.invalidResponse); return }
                    self.streamChunk = continuation
                    if !self.deliverChunk() {
                        if let timeout = self.streamReadTimeout { self.armTimeout(timeout) }
                        self.receive()
                    }
                }
            }
        }
    }

    private func withRelayRecovery<T>(_ request: () async throws -> T) async throws -> T {
        do { return try await request() }
        catch {
            if !Task.isCancelled, let checkRelayLiveness,
               (error as? URLError)?.code == .timedOut || error is NWError ||
               (error as? StreamMuxError) == .openTimedOut || (error as? RelaySessionError) == .disconnected {
                await checkRelayLiveness()
            }
            throw error
        }
    }
    private func start(_ message: Data, timeout: TimeInterval) {
        guard !cancelled else { fail(CancellationError()); return }
        guard routePool?.track(self) ?? true else { fail(NWError.posix(.ECONNRESET)); return }
        self.message = message
        self.totalTimeout = timeout
        self.requestDeadline = Date().addingTimeInterval(timeout)
        if let pooled = pool?.take(poolKey) {
            if let firstByteTimeout {
                self.firstByteTimerActive = true
                armTimeout(min(timeout, firstByteTimeout))
            } else {
                self.firstByteTimerActive = false
                armTimeout(timeout)
            }
            sendReused(pooled)
        } else {
            // Direct candidates with Relay behind them fail fast on dead VPN routes
            // instead of hanging for the full request timeout before demoting.
            let initialTimeout = routePool != nil ? min(timeout, firstByteTimeout ?? Self.directConnectTimeout) : timeout
            self.firstByteTimerActive = firstByteTimeout != nil
            armTimeout(initialTimeout)
            startFresh()
        }
    }
    private func remainingBudget() -> TimeInterval {
        max(requestDeadline?.timeIntervalSinceNow ?? totalTimeout, 0.01)
    }
    private func armTimeout(_ timeout: TimeInterval) {
        self.timer?.cancel()
        let timer = DispatchWorkItem { [weak self] in
            guard let self else { return }
            let error: any Error = self.waitingError.map { self.connectionError($0) } ?? URLError(.timedOut)
            self.fail(error)
        }
        self.timer = timer
        queue.asyncAfter(deadline: .now() + min(max(timeout, 0.01), 900), execute: timer)
    }
    private func sendReused(_ pooled: any PinnedConnection) {
        reused = true
        connection = pooled; requestSent = true
        pooled.stateUpdateHandler = { [weak pooled] state in
            guard let pooled, self.connection === pooled else { return }
            switch state {
            case .failed(let error), .waiting(let error): self.reusedFailed(error)
            case .cancelled: self.reusedFailed(NWError.posix(.ECONNRESET))
            default: break
            }
        }
        pooled.send(message) { [weak pooled] error in
            guard let pooled, self.connection === pooled else { return }
            if let error { self.reusedFailed(pooled.terminalError ?? error) } else { self.receive() }
        }
    }
    /// The Mac may close an idle keep-alive connection at any moment. Without a
    /// response byte the request cannot have been answered; replay-safe requests
    /// are sent once more on a new connection.
    private func reusedFailed(_ error: any Error) {
        guard continuation != nil else { return }
        guard retryPooledRequest, reused, !receivedBytes, poolScope.map({ pool?.isActive($0) == true }) ?? true else {
            finish(.failure(connection?.terminalError ?? error))
            return
        }
        reused = false
        connection?.stateUpdateHandler = nil; connection?.cancel(); connection = nil
        requestSent = false
        startFresh()
    }
    private func makeDirectConnection() -> any PinnedConnection {
        let tls = NWProtocolTLS.Options()
        sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
        sec_protocol_options_add_tls_application_protocol(tls.securityProtocolOptions, "http/1.1")
        sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { [weak self] _, wrapper, complete in
            guard let self else { complete(false); return }
            let trust = sec_trust_copy_ref(wrapper).takeRetainedValue()
            let valid = Self.validate(trust, host: self.host, fingerprint: self.fingerprint)
            self.trustRejected = !valid
            complete(valid)
        }, self.queue)
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        return makeConnection(host, port, NWParameters(tls: tls, tcp: tcp))
    }
    private func startFresh() {
        // Relay factories supply a secured mux stream or a relay-pinned TLS socket.
        // Direct Mac sockets use the stricter host and leaf validation above.
        let connection = makeRelayConnection?() ?? makeDirectConnection()
        self.connection = connection
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            guard let self, let connection, self.connection === connection else { return }
            switch state {
            case .ready:
                guard !self.requestSent else { return }
                self.requestSent = true
                self.waitingError = nil
                if let firstByteTimeout = self.firstByteTimeout {
                    self.firstByteTimerActive = true
                    self.armTimeout(min(self.remainingBudget(), firstByteTimeout))
                } else if self.routePool != nil {
                    self.armTimeout(self.remainingBudget())
                }
                connection.send(self.message) { [weak self, weak connection] error in
                    guard let self, let connection, self.connection === connection else { return }
                    if let error { self.fail(connection.terminalError ?? error) }
                    else {
                        self.receive()
                        self.sendUploadChunk(over: connection)
                    }
                }
            case .waiting(let error):
                // Direct DualPath candidates with Relay fallback should immediately
                // demote on unreachable VPN/LAN paths rather than waiting out the timer.
                if self.routePool != nil, !self.requestSent, Self.isImmediateRouteFailure(error) {
                    self.fail(self.connectionError(error))
                    return
                }
                // The first network-permission alert can temporarily
                // deny the path. Keep NWConnection alive so approval or
                // VPN recovery can resume this same, unsent request.
                if self.requestSent { self.fail(error) }
                else { self.waitingError = error }
            case .failed(let error):
                self.fail(self.connectionError(error))
            case .cancelled:
                self.fail(NWError.posix(.ECONNRESET))
            default: break
            }
        }
        connection.start(queue: self.queue)
    }
    private static func isImmediateRouteFailure(_ error: NWError) -> Bool {
        guard case .posix(let code) = error else { return false }
        return [.ENETDOWN, .ENETUNREACH, .EHOSTUNREACH, .EHOSTDOWN, .ECONNREFUSED].contains(code)
    }

    private func connectionError(_ error: NWError) -> any Error {
        if let terminal = connection?.terminalError { return terminal }
        if trustRejected {
            if routePool != nil { return URLError(.serverCertificateUntrusted) }
            return MacError.server("Mac 证书验证失败，请在 Mac 重新生成二维码配对。")
        }
        switch connection?.unsatisfiedReason {
        case .localNetworkDenied?: return MacNetworkAccessError.localNetworkDenied
        case .wifiDenied?: return MacNetworkAccessError.wifiDenied
        case .cellularDenied?: return MacNetworkAccessError.cellularDenied
        default: break
        }
        if case .posix(let code) = error, [.ENETDOWN, .ENETUNREACH, .EHOSTUNREACH].contains(code) {
            return MacNetworkAccessError.unavailable
        }
        return error
    }
    static func validate(_ trust: SecTrust, host: String, fingerprint: String) -> Bool {
        guard let certificates = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = certificates.first else { return false }
        let actual = SHA256.hash(data: SecCertificateCopyData(leaf) as Data)
        guard let pin = try? RelayWebSocketClient.parseFingerprint(fingerprint), actual.elementsEqual(pin),
              SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, host as CFString)) == errSecSuccess,
              SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess else { return false }
        return SecTrustEvaluateWithError(trust, nil)
    }
    private func sendUploadChunk(over connection: any PinnedConnection) {
        guard let uploadFile, uploadRemaining > 0 else { return }
        do {
            guard let data = try uploadFile.read(upToCount: min(uploadRemaining, 32 * 1024)), !data.isEmpty else {
                throw CocoaError(.fileReadUnknown)
            }
            uploadRemaining -= data.count
            connection.send(data) { [weak self, weak connection] error in
                guard let self, let connection, self.connection === connection else { return }
                if let error { self.fail(connection.terminalError ?? error) }
                else { self.sendUploadChunk(over: connection) }
            }
        } catch { fail(error) }
    }

    private func receive() {
        guard let current = connection else { return }
        receiving = true
        current.receive { [weak self, weak current] data, eof, error in
            guard let self, let current, self.connection === current else { return }
            if data?.isEmpty == false {
                if !self.receivedBytes {
                    self.receivedBytes = true
                    if self.firstByteTimerActive {
                        self.firstByteTimerActive = false
                        self.armTimeout(self.remainingBudget())
                    }
                }
            }
            if self.reused, !self.receivedBytes, eof || error != nil {
                self.reusedFailed(current.terminalError ?? error ?? NWError.posix(.ECONNRESET)); return
            }
            do {
                // A reset must never delimit a close-framed body successfully.
                do { try self.decoder.append(data ?? Data(), eof: eof && error == nil) }
                catch let parseError {
                    if eof || error != nil { throw current.terminalError ?? error ?? NWError.posix(.ECONNRESET) }
                    throw parseError
                }
                if let download = self.downloadFile { try download.write(contentsOf: self.decoder.drainBody()) }
                if self.streaming {
                    try self.readStream(error: error.map { current.terminalError ?? $0 })
                } else if self.decoder.finished {
                    let statusCode = self.decoder.statusCode
                    var body = self.decoder.body
                    var headers = self.decoder.headers
                    if headers["content-encoding"]?.lowercased() == "gzip",
                       statusCode != 204, statusCode != 304, !body.isEmpty {
                        body = try HTTPGzipDecoder.decompress(body, maxBytes: PinnedHTTPTransport.maximumBody)
                        headers.removeValue(forKey: "content-encoding")
                        headers.removeValue(forKey: "transfer-encoding")
                        headers["content-length"] = String(body.count)
                    }
                    guard let response = HTTPURLResponse(url: self.url, statusCode: statusCode, httpVersion: "HTTP/1.1", headerFields: headers) else { throw MacError.invalidResponse }
                    if self.pool != nil, !eof, error == nil { self.keepAlive = self.decoder.keepAliveLifetime }
                    self.finish(.success((body, response)))
                } else if let error { self.finish(.failure(current.terminalError ?? error)) }
                else { self.receive() }
            } catch { self.fail(error) }
        }
    }
    private func readStream(error: (any Error)?) throws {
        if let header = streamHeader, decoder.statusCode != 0 {
            guard decoder.statusCode == 200 else {
                let message = "Mac 请求失败（\(decoder.statusCode)）"
                // A legacy Core can advertise events yet return 404/501. Preserve the status for polling fallback.
                if url.path == "/v1/terminal/stream" || url.path == "/v1/simulator/stream" || url.path == "/v1/events" {
                    throw MacError.http(statusCode: decoder.statusCode, code: nil, message: message)
                }
                throw MacError.server(message)
            }
            guard let contentType = decoder.headers["content-type"], !contentType.isEmpty else { throw MacError.invalidResponse }
            streamHeader = nil
            timer?.cancel(); timer = nil
            header.resume(returning: contentType)
            if decoder.finished { finishStream(.success(())) }
            else if let error { finishStream(.failure(error)) }
            return
        }
        if decoder.finished { finishStream(.success(())) }
        else if let error { finishStream(.failure(error)) }
        else if !deliverChunk() { receive() }
    }
    /// Resolves a pending next() with buffered payload or the terminal result.
    private func deliverChunk() -> Bool {
        guard let chunk = streamChunk else { return false }
        if !decoder.body.isEmpty { chunk.resume(returning: decoder.drainBody()) }
        else if let streamResult { chunk.resume(with: streamResult.map { nil }) }
        else { return false }
        streamChunk = nil
        timer?.cancel(); timer = nil
        return true
    }
    private func fail(_ error: any Error) {
        if streaming { finishStream(.failure(error)) }
        else { finish(.failure(error)) }
    }
    private func finishStream(_ result: Result<Void, Error>) {
        guard streamResult == nil else { return }
        streamResult = result
        routePool?.untrack(self)
        timer?.cancel(); timer = nil
        connection?.stateUpdateHandler = nil
        connection?.cancel()
        connection = nil
        if let header = streamHeader {
            streamHeader = nil
            header.resume(with: result.flatMap { .failure(MacError.invalidResponse) })
        }
        if cancelled, let chunk = streamChunk {
            streamChunk = nil
            chunk.resume(throwing: CancellationError())
        } else {
            _ = deliverChunk()
        }
    }
    private func finish(_ result: Result<(Data, URLResponse), any Error>) {
        guard let continuation else { return }
        self.continuation = nil
        routePool?.untrack(self)
        var result = result
        do {
            try uploadFile?.close()
            try downloadFile?.close()
        } catch {
            if case .success = result { result = .failure(error) }
        }
        uploadFile = nil
        downloadFile = nil
        timer?.cancel(); timer = nil
        connection?.stateUpdateHandler = nil
        if case .success = result, let keepAlive, let pool, let connection { pool.put(connection, key: poolKey, lifetime: keepAlive, scope: poolScope) }
        else { connection?.cancel() }
        connection = nil
        continuation.resume(with: result)
    }
}

/// One bounded HTTP/1 response. Refuses ambiguous framing and truncated bodies.
/// Redirects are returned as errors by MacClient, never followed here.
struct HTTPResponseDecoder {
    private enum Phase { case headers, fixed(Int), chunkSize, chunkBody(Int), chunkEnd, trailers, untilEOF, done }
    private var phase = Phase.headers
    private var buffer = Data()
    private var trailerBytes = 0
    private var bodyBytes = 0
    private let maximumBody: Int?
    private let allowGzip: Bool
    private(set) var body = Data()
    private(set) var headers = [String: String]()
    private(set) var statusCode = 0
    private var closeDelimited = false
    private var http11 = false

    init(maximumBody: Int? = PinnedHTTPTransport.maximumBody, allowGzip: Bool = true) {
        self.maximumBody = maximumBody
        self.allowGzip = allowGzip
    }

    mutating func drainBody() -> Data {
        let bytes = body
        body = Data()
        return bytes
    }
    /// How long this connection may idle in the pool, or nil when the response
    /// ended the connection. Expires well before the server's advertised timeout.
    var keepAliveLifetime: TimeInterval? {
        let connection = headers["connection"]?.lowercased().split(separator: ",").map {
            $0.trimmingCharacters(in: .whitespaces)
        } ?? []
        guard finished, !closeDelimited, buffer.isEmpty, !connection.contains("close"),
              http11 || connection.contains("keep-alive") else { return nil }
        let advertised = headers["keep-alive"]?.split(separator: ",").lazy
            .compactMap { part -> Double? in
                let pair = part.split(separator: "=", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
                return pair.count == 2 && pair[0].lowercased() == "timeout" ? Double(pair[1]) : nil
            }.first
        guard let advertised else { return 2 }
        return advertised >= 3 ? min(advertised - 1.5, 18) : nil
    }
    var finished: Bool { if case .done = phase { true } else { false } }
    private static let crlf = Data([13, 10])
    private static let headerEnd = Data([13, 10, 13, 10])
    private static let headerPunctuation = Set("!#$%&'*+-.^_`|~".utf8)
    static func validHeaderName(_ name: String) -> Bool {
        !name.isEmpty && name.utf8.allSatisfy { (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || headerPunctuation.contains($0) }
    }
    static func validHeaderValue(_ value: String) -> Bool {
        value.utf8.allSatisfy { $0 == 9 || ($0 >= 32 && $0 != 127) }
    }
    mutating func append(_ data: Data, eof: Bool = false) throws {
        // Adopt complete network blocks. Only a split header, chunk length
        // or trailer needs its previous tail copied together with new bytes.
        if buffer.isEmpty { buffer = data }
        else { buffer.append(data) }
        while !finished {
            switch phase {
            case .headers:
                guard let end = buffer.range(of: Self.headerEnd) else {
                    guard buffer.count <= 32_768 else { throw MacError.invalidResponse }
                    if eof { throw MacError.invalidResponse }; return
                }
                guard end.lowerBound - buffer.startIndex <= 32_768,
                      let text = String(data: buffer[..<end.lowerBound], encoding: .utf8) else { throw MacError.invalidResponse }
                buffer = buffer[end.upperBound...]
                try parseHeaders(text)
            case .fixed(let remaining), .chunkBody(let remaining):
                let chunked: Bool = if case .chunkBody = phase { true } else { false }
                let count = min(remaining, buffer.count)
                try appendBody(buffer.prefix(count)); buffer = buffer.dropFirst(count)
                let left = remaining - count
                if left == 0 { phase = chunked ? .chunkEnd : .done }
                else { phase = chunked ? .chunkBody(left) : .fixed(left); if eof { throw MacError.invalidResponse }; return }
            case .chunkSize:
                guard let line = try line(maximum: 1024, eof: eof) else { return }
                let sizeText = line.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)[0]
                guard !sizeText.isEmpty, sizeText.utf8.allSatisfy({ (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0) }),
                      let size = Int(sizeText, radix: 16), maximumBody.map({ size <= $0 - bodyBytes }) ?? true else { throw MacError.invalidResponse }
                phase = size == 0 ? .trailers : .chunkBody(size)
            case .chunkEnd:
                guard buffer.count >= 2 else { if eof { throw MacError.invalidResponse }; return }
                guard buffer.prefix(2) == Self.crlf else { throw MacError.invalidResponse }
                buffer = buffer.dropFirst(2); phase = .chunkSize
            case .trailers:
                guard let line = try line(maximum: 8192, eof: eof) else { return }
                trailerBytes += line.utf8.count + 2
                guard trailerBytes <= 16_384 else { throw MacError.invalidResponse }
                if line.isEmpty { phase = .done }
                else { guard let colon = line.firstIndex(of: ":"), Self.validHeaderName(String(line[..<colon])) else { throw MacError.invalidResponse } }
            case .untilEOF:
                try appendBody(buffer); buffer = Data()
                if eof { phase = .done } else { return }
            case .done: break
            }
        }
        guard buffer.isEmpty else { throw MacError.invalidResponse }
    }
    private mutating func appendBody(_ bytes: Data) throws {
        if let maximumBody, bytes.count > maximumBody - bodyBytes { throw URLError(.dataLengthExceedsMaximum) }
        guard !bytes.isEmpty else { return }
        bodyBytes += bytes.count
        if body.isEmpty, bytes.startIndex == 0 { body = bytes }
        else { body.append(bytes) }
    }
    private mutating func line(maximum: Int, eof: Bool) throws -> String? {
        guard let end = buffer.range(of: Self.crlf) else {
            guard buffer.count <= maximum, !eof else { throw MacError.invalidResponse }; return nil
        }
        guard end.lowerBound - buffer.startIndex <= maximum,
              let value = String(data: buffer[..<end.lowerBound], encoding: .utf8),
              Self.validHeaderValue(value) else { throw MacError.invalidResponse }
        buffer = buffer[end.upperBound...]; return value
    }
    private mutating func parseHeaders(_ text: String) throws {
        let lines = text.components(separatedBy: "\r\n")
        let status = (lines.first ?? "").split(separator: " ", maxSplits: 2)
        guard lines.allSatisfy(Self.validHeaderValue),
              status.count >= 2, ["HTTP/1.0", "HTTP/1.1"].contains(status[0]),
              status[1].utf8.count == 3, let code = Int(status[1]), (200...599).contains(code) else { throw MacError.invalidResponse }
        statusCode = code
        http11 = status[0] == "HTTP/1.1"
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { throw MacError.invalidResponse }
            let name = String(line[..<colon]).lowercased()
            let value = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
            guard Self.validHeaderName(name), headers[name] == nil else { throw MacError.invalidResponse }
            headers[name] = value
        }
        if let encoding = headers["content-encoding"]?.lowercased(),
           encoding != "identity", !(allowGzip && encoding == "gzip") {
            throw MacError.invalidResponse
        }
        let length = headers["content-length"]
        let transfer = headers["transfer-encoding"]
        guard length == nil || transfer == nil else { throw MacError.invalidResponse }
        if code == 204 || code == 304 { phase = .done }
        else if let transfer {
            guard transfer.lowercased() == "chunked" else { throw MacError.invalidResponse }; phase = .chunkSize
        } else if let length {
            guard !length.isEmpty, length.utf8.allSatisfy({ (48...57).contains($0) }), let count = Int(length),
                  maximumBody.map({ count <= $0 }) ?? true else { throw MacError.invalidResponse }
            phase = .fixed(count)
        } else { phase = .untilEOF; closeDelimited = true }
    }
}

enum HTTPGzipDecoder {
    static func decompress(_ data: Data, maxBytes: Int) throws -> Data {
        guard maxBytes >= 0 else { throw URLError(.dataLengthExceedsMaximum) }
        return try data.withUnsafeBytes { bytes in
            let trailer = bytes.count - 8
            let start = try payloadStart(in: bytes, before: trailer)
            guard trailer - start >= 2, let input = bytes.bindMemory(to: UInt8.self).baseAddress else {
                throw MacError.invalidResponse
            }
            let output = try inflate(input.advanced(by: start), count: trailer - start, maxBytes: maxBytes)
            let expectedCRC = UInt32(littleEndian: bytes.loadUnaligned(fromByteOffset: trailer, as: UInt32.self))
            let expectedSize = UInt32(littleEndian: bytes.loadUnaligned(fromByteOffset: trailer + 4, as: UInt32.self))
            guard UInt32(truncatingIfNeeded: output.count) == expectedSize,
                  output.withUnsafeBytes({ crc32_z(0, $0.bindMemory(to: UInt8.self).baseAddress, $0.count) }) == expectedCRC else {
                throw MacError.invalidResponse
            }
            return output
        }
    }

    private static func payloadStart(in bytes: UnsafeRawBufferPointer, before trailer: Int) throws -> Int {
        guard trailer >= 10, bytes[0] == 0x1f, bytes[1] == 0x8b, bytes[2] == 8, bytes[3] & 0xe0 == 0 else {
            throw MacError.invalidResponse
        }
        let flags = bytes[3]
        var offset = 10
        if flags & 0x04 != 0 {
            guard trailer - offset >= 2 else { throw MacError.invalidResponse }
            let length = UInt16(littleEndian: bytes.loadUnaligned(fromByteOffset: offset, as: UInt16.self))
            offset += 2 + Int(length)
            guard offset <= trailer else { throw MacError.invalidResponse }
        }
        for flag in [UInt8(0x08), 0x10] where flags & flag != 0 {
            guard let terminator = bytes[offset..<trailer].firstIndex(of: 0) else { throw MacError.invalidResponse }
            offset = terminator + 1
        }
        if flags & 0x02 != 0 {
            guard trailer - offset >= 2 else { throw MacError.invalidResponse }
            let checksum = crc32_z(0, bytes.bindMemory(to: UInt8.self).baseAddress, offset)
            let expected = UInt16(littleEndian: bytes.loadUnaligned(fromByteOffset: offset, as: UInt16.self))
            guard UInt16(truncatingIfNeeded: checksum) == expected else { throw MacError.invalidResponse }
            offset += 2
        }
        return offset
    }

    private static func inflate(_ input: UnsafePointer<UInt8>, count: Int, maxBytes: Int) throws -> Data {
        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else {
            throw MacError.invalidResponse
        }
        defer { compression_stream_destroy(stream) }

        let capacity = 32 * 1024
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: capacity)
        defer { buffer.deallocate() }
        var output = Data()
        // Compression can consume trailing input past the raw DEFLATE end.
        // Hold back the last byte to verify that it is needed to reach that end.
        stream.pointee.src_ptr = input
        stream.pointee.src_size = count - 1
        var finalByteSupplied = false
        while true {
            let remaining = stream.pointee.src_size
            stream.pointee.dst_ptr = buffer
            stream.pointee.dst_size = capacity
            let flags = finalByteSupplied ? Int32(COMPRESSION_STREAM_FINALIZE.rawValue) : 0
            let status = compression_stream_process(stream, flags)
            let produced = capacity - stream.pointee.dst_size
            guard produced <= maxBytes - output.count else { throw URLError(.dataLengthExceedsMaximum) }
            output.append(buffer, count: produced)
            if status == COMPRESSION_STATUS_END {
                guard finalByteSupplied, stream.pointee.src_size == 0 else { throw MacError.invalidResponse }
                return output
            }
            guard status == COMPRESSION_STATUS_OK else { throw MacError.invalidResponse }
            if produced == 0, remaining == stream.pointee.src_size {
                guard !finalByteSupplied, remaining == 0 else { throw MacError.invalidResponse }
                stream.pointee.src_ptr = input.advanced(by: count - 1)
                stream.pointee.src_size = 1
                finalByteSupplied = true
            }
        }
    }
}

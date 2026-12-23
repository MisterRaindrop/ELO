import Foundation
import Network

enum StreamMuxError: Error, Equatable {
    case invalidFrame, invalidStream, streamLimit, creditExceeded, queueFull
    case busy, closed, openTimedOut, probeTimedOut, reset(UInt32)
}

struct StreamMuxFrame: Equatable, Sendable {
    enum Kind: UInt8, Sendable {
        case open = 1, data, window, fin, rst, ping, pong, openAck
    }

    static let maxPayload = 65_509
    static let window = 128 * 1024
    static let chunk = 32 * 1024
    static let header = 9

    let kind: Kind
    let streamID: UInt32
    var value: UInt32 = 0
    var payload = Data()

    private func validate() throws {
        switch kind {
        case .ping, .pong:
            guard streamID == 0, payload.isEmpty else { throw StreamMuxError.invalidFrame }
        case .data:
            guard streamID != 0, value == 0, (1...Self.maxPayload).contains(payload.count) else {
                throw StreamMuxError.invalidFrame
            }
        case .window, .open, .openAck:
            guard streamID != 0, (1...UInt32(Self.window)).contains(value), payload.isEmpty else {
                throw StreamMuxError.invalidFrame
            }
        case .fin, .rst:
            guard streamID != 0, payload.isEmpty, kind != .fin || value == 0 else {
                throw StreamMuxError.invalidFrame
            }
        }
    }

    func encode() throws -> Data {
        try validate()
        var data = Data(capacity: Self.header + payload.count)
        data.append(kind.rawValue)
        for number in [streamID, value] {
            var bigEndian = number.bigEndian
            withUnsafeBytes(of: &bigEndian) { data.append(contentsOf: $0) }
        }
        data.append(payload)
        return data
    }

    static func decode(_ data: Data) throws -> Self {
        guard (header...header + maxPayload).contains(data.count),
              let first = data.first, let kind = Kind(rawValue: first) else {
            throw StreamMuxError.invalidFrame
        }
        let numbers = data.withUnsafeBytes {
            ($0.loadUnaligned(fromByteOffset: 1, as: UInt32.self).bigEndian,
             $0.loadUnaligned(fromByteOffset: 5, as: UInt32.self).bigEndian)
        }
        let frame = Self(kind: kind, streamID: numbers.0, value: numbers.1, payload: data.dropFirst(header))
        try frame.validate()
        return frame
    }
}

struct RelayMuxStream: Sendable {
    let id: UInt32
    fileprivate let session: StreamMuxSession

    func send(_ data: Data) async throws {
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            try await session.send(id, data)
        } onCancel: {
            Task { await reset() }
        }
    }

    func read(maximum: Int = 64 * 1024) async throws -> Data? {
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await session.read(id, maximum: maximum)
        } onCancel: {
            Task { await reset() }
        }
    }

    func finish() async throws {
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            try await session.finish(id)
        } onCancel: {
            Task { await reset() }
        }
    }

    func reset(code: UInt32 = 1) async { await session.reset(id, code: code) }
}

actor StreamMuxSession {
    enum Role { case initiator, responder }
    private typealias Continuation<T> = CheckedContinuation<T, any Error>
    private static let maxStreams = 16
    private static let receiveBuffer = maxStreams * StreamMuxFrame.window
    static let maxSessionInflightData = 128 * 1024

    private struct Write {
        let data: Data
        var offset = 0
        let done: Continuation<Void>
    }

    private final class Stream {
        let id: UInt32
        let onFailure: (@Sendable (any Error) -> Void)?
        var opening: Continuation<RelayMuxStream>?
        var openingTimeout: Task<Void, Never>?
        var writing: Write?
        var ending: Continuation<Void>?
        var reading: (Int, Continuation<Data?>)?
        var pages: [Data] = []
        var pageOffset = 0
        var buffered = 0
        var receiveCredit = 0
        var sendCredit = 0
        var sendWindow = 0
        var localFin = false
        var remoteFin = false
        var reportedEOF = false

        init(_ id: UInt32, onFailure: (@Sendable (any Error) -> Void)? = nil) {
            self.id = id
            self.onFailure = onFailure
        }

        var runnable: Bool {
            sendWindow > 0 && (writing == nil ? ending != nil : sendCredit > 0)
        }
    }

    private let role: Role
    private var noise: any NoiseFrameTransport
    private let initialWindow: Int
    private let sendMessage: @Sendable (Data) async throws -> Void
    private let closeTransport: @Sendable () -> Void
    private let onStream: (@Sendable (RelayMuxStream) -> Void)?
    private let onClose: (@Sendable (any Error) -> Void)?
    private let onPong: (@Sendable (UInt32) -> Void)?
    private var streams: [UInt32: Stream] = [:]
    private var controls: [StreamMuxFrame] = []
    private var ready: [UInt32] = []
    private var lastID: UInt32 = 0
    private var buffered = 0
    private(set) var inflightData = 0
    private var draining = false
    private(set) var failure: (any Error)?
    private var lastPeerActivity = ContinuousClock.now
    private var probeValue: UInt32 = 0
    private var probeTimeout: Task<Void, Never>?
    private var probeWaiters: [UUID: Continuation<Void>] = [:]

    init(
        role: Role, noise: any NoiseFrameTransport, initialWindow: Int = StreamMuxFrame.window,
        send: @escaping @Sendable (Data) async throws -> Void,
        close: @escaping @Sendable () -> Void,
        onStream: (@Sendable (RelayMuxStream) -> Void)? = nil,
        onPong: (@Sendable (UInt32) -> Void)? = nil,
        onClose: (@Sendable (any Error) -> Void)? = nil
    ) {
        precondition((1...StreamMuxFrame.window).contains(initialWindow))
        self.role = role
        self.noise = noise
        self.initialWindow = initialWindow
        sendMessage = send
        closeTransport = close
        self.onStream = onStream
        self.onPong = onPong
        self.onClose = onClose
    }

    func open(timeout: Duration = .seconds(8), onFailure: (@Sendable (any Error) -> Void)? = nil) async throws -> RelayMuxStream {
        try Task.checkCancellation()
        if let failure { throw failure }
        guard role == .initiator, streams.count < Self.maxStreams, lastID < UInt32.max else {
            throw StreamMuxError.streamLimit
        }
        let id = lastID == 0 ? 1 : lastID + 2
        lastID = id
        let stream = Stream(id, onFailure: onFailure)
        streams[id] = stream
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation {
                stream.opening = $0
                stream.openingTimeout = Task { [weak self] in
                    do { try await Task.sleep(for: timeout) }
                    catch { return }
                    await self?.expireOpen(id)
                }
                enqueue(.init(kind: .open, streamID: id, value: UInt32(initialWindow)))
            }
        } onCancel: {
            Task { await self.reset(id, code: 1) }
        }
    }

    func ping(_ value: UInt32 = 0) {
        enqueue(.init(kind: .ping, streamID: 0, value: value))
    }

    func checkLiveness(ifIdleFor idle: Duration? = nil, timeout: Duration = .seconds(3)) async throws {
        if let failure { throw failure }
        if probeWaiters.isEmpty, let idle, ContinuousClock.now - lastPeerActivity <= idle { return }
        try await waitForProbe(UUID(), timeout: timeout)
    }

    /// Cancelling a foreground race must not cancel a concurrent HTTP liveness check.
    func probeForResume(timeout: Duration) async throws {
        if let failure { throw failure }
        let id = UUID()
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            try await waitForProbe(id, timeout: timeout)
        } onCancel: {
            Task { await self.cancelProbe(id) }
        }
    }

    private func cancelProbe(_ id: UUID) {
        probeWaiters.removeValue(forKey: id)?.resume(throwing: CancellationError())
        if probeWaiters.isEmpty { probeTimeout?.cancel(); probeTimeout = nil }
    }

    private func waitForProbe(_ id: UUID, timeout: Duration) async throws {
        try await withCheckedThrowingContinuation { continuation in
            probeWaiters[id] = continuation
            guard probeWaiters.count == 1 else { return }
            probeValue &+= 1
            let value = probeValue
            probeTimeout = Task { [weak self] in
                do { try await Task.sleep(for: timeout) } catch { return }
                await self?.expireProbe(value)
            }
            ping(value)
        }
    }

    private func expireProbe(_ value: UInt32) {
        if !probeWaiters.isEmpty, value == probeValue { close(StreamMuxError.probeTimedOut) }
    }

    private func finishProbe(_ result: Result<Void, any Error>) {
        probeTimeout?.cancel()
        probeTimeout = nil
        let waiters = probeWaiters.values
        probeWaiters.removeAll()
        for waiter in waiters { waiter.resume(with: result) }
    }

    func receive(_ encrypted: Data) {
        guard failure == nil else { return }
        do {
            guard let records = try noise.openFrames(encrypted) else { close(); return }
            for record in records {
                try receive(StreamMuxFrame.decode(record))
                if failure != nil { break }
            }
        } catch {
            close(error)
        }
    }

    private func receive(_ frame: StreamMuxFrame) throws {
        lastPeerActivity = .now
        switch frame.kind {
        case .ping:
            enqueue(.init(kind: .pong, streamID: 0, value: frame.value))
        case .pong:
            if !probeWaiters.isEmpty, frame.value == probeValue { finishProbe(.success(())) }
            onPong?(frame.value)
        case .open:
            try accept(frame)
        default:
            guard let stream = streams[frame.streamID] else {
                // Frames already in flight can cross a local reset.
                guard frame.streamID <= lastID, frame.streamID % 2 == 1 else { throw StreamMuxError.invalidStream }
                return
            }
            try receive(frame, stream)
        }
    }

    func close(_ error: any Error = StreamMuxError.closed) {
        guard failure == nil else { return }
        failure = error
        onClose?(error)
        finishProbe(.failure(error))
        let active = streams.values
        streams.removeAll()
        controls.removeAll()
        ready.removeAll()
        buffered = 0
        inflightData = 0
        for stream in active { fail(stream, error) }
        noise.close()
        closeTransport()
    }

    fileprivate func send(_ id: UInt32, _ data: Data) async throws {
        let stream = try get(id)
        guard !stream.localFin, stream.writing == nil, stream.ending == nil else { throw StreamMuxError.busy }
        guard !data.isEmpty else { return }
        try await withCheckedThrowingContinuation {
            stream.writing = Write(data: data, done: $0)
            schedule(stream)
        }
    }

    fileprivate func finish(_ id: UInt32) async throws {
        let stream = try get(id)
        guard !stream.localFin else { return }
        guard stream.ending == nil else { throw StreamMuxError.busy }
        try await withCheckedThrowingContinuation {
            stream.ending = $0
            schedule(stream)
        }
    }

    fileprivate func read(_ id: UInt32, maximum: Int) async throws -> Data? {
        let stream = try get(id)
        guard maximum > 0, stream.reading == nil else { throw StreamMuxError.busy }
        return try await withCheckedThrowingContinuation {
            stream.reading = (maximum, $0)
            deliver(stream)
        }
    }

    fileprivate func reset(_ id: UInt32, code: UInt32) {
        guard let stream = streams[id] else { return }
        reset(stream, code: code, error: StreamMuxError.reset(code))
    }

    private func expireOpen(_ id: UInt32) {
        guard let stream = streams[id], stream.opening != nil else { return }
        reset(stream, code: 1, error: StreamMuxError.openTimedOut)
    }

    private func reset(_ stream: Stream, code: UInt32, error: any Error) {
        retire(stream)
        enqueue(.init(kind: .rst, streamID: stream.id, value: code))
        fail(stream, error)
    }

    private func get(_ id: UInt32) throws -> Stream {
        if let failure { throw failure }
        guard let stream = streams[id] else { throw StreamMuxError.closed }
        return stream
    }

    private func accept(_ frame: StreamMuxFrame) throws {
        let id = frame.streamID
        guard role == .responder, id > lastID, id % 2 == 1 else { throw StreamMuxError.invalidStream }
        lastID = id
        guard streams.count < Self.maxStreams, let onStream else {
            enqueue(.init(kind: .rst, streamID: id, value: 1))
            return
        }
        let stream = Stream(id)
        streams[id] = stream
        stream.sendWindow = Int(frame.value)
        stream.sendCredit = stream.sendWindow
        enqueue(.init(kind: .openAck, streamID: id, value: UInt32(initialWindow)))
        onStream(.init(id: id, session: self))
    }

    private func receive(_ frame: StreamMuxFrame, _ stream: Stream) throws {
        switch frame.kind {
        case .openAck:
            guard role == .initiator, let open = stream.opening else { throw StreamMuxError.invalidStream }
            stream.opening = nil
            stream.openingTimeout?.cancel()
            stream.openingTimeout = nil
            stream.sendWindow = Int(frame.value)
            stream.sendCredit = stream.sendWindow
            open.resume(returning: .init(id: stream.id, session: self))
        case .data:
            let size = frame.payload.count
            guard stream.sendWindow > 0, !stream.remoteFin, size <= stream.receiveCredit,
                  size <= Self.receiveBuffer - buffered else { throw StreamMuxError.creditExceeded }
            stream.receiveCredit -= size
            stream.buffered += size
            buffered += size
            if let last = stream.pages.indices.last, stream.pages[last].count + size <= StreamMuxFrame.chunk {
                stream.pages[last].append(frame.payload)
            } else {
                stream.pages.append(frame.payload)
            }
            deliver(stream)
        case .window:
            let credit = Int(frame.value)
            guard stream.sendWindow > 0, credit <= stream.sendWindow - stream.sendCredit else {
                throw StreamMuxError.creditExceeded
            }
            stream.sendCredit += credit
            inflightData -= credit
            schedule(stream)
            kick()
        case .fin:
            guard stream.sendWindow > 0, !stream.remoteFin else { throw StreamMuxError.invalidStream }
            stream.remoteFin = true
            deliver(stream)
        case .rst:
            retire(stream)
            fail(stream, StreamMuxError.reset(frame.value))
        default:
            throw StreamMuxError.invalidFrame
        }
    }

    private func deliver(_ stream: Stream) {
        guard let (maximum, done) = stream.reading else { return }
        let count = min(maximum, stream.buffered)
        if count > 0 {
            var output = Data()
            output.reserveCapacity(count)
            while output.count < count {
                let page = stream.pages[0]
                let end = min(page.count, stream.pageOffset + count - output.count)
                output.append(page[(page.startIndex + stream.pageOffset)..<(page.startIndex + end)])
                stream.pageOffset = end
                if end == page.count {
                    stream.pages.removeFirst()
                    stream.pageOffset = 0
                }
            }
            stream.buffered -= count
            buffered -= count
            stream.reading = nil
            // Even after FIN these bytes occupy the peer's session-wide send budget.
            if let index = controls.lastIndex(where: { $0.kind == .window && $0.streamID == stream.id }) {
                controls[index].value += UInt32(count)
            } else {
                enqueue(.init(kind: .window, streamID: stream.id, value: UInt32(count)))
            }
            done.resume(returning: output)
        } else if stream.remoteFin {
            stream.reading = nil
            stream.reportedEOF = true
            done.resume(returning: nil)
        }
        if stream.localFin && stream.reportedEOF { retire(stream) }
    }

    private func retire(_ stream: Stream) {
        guard streams.removeValue(forKey: stream.id) != nil else { return }
        ready.removeAll { $0 == stream.id }
        controls.removeAll { $0.streamID == stream.id && $0.kind != .open }
        buffered -= stream.buffered
        // WINDOW has already restored sendCredit for every acknowledged byte.
        inflightData -= stream.sendWindow - stream.sendCredit
        kick()
    }

    private func fail(_ stream: Stream, _ error: any Error) {
        stream.openingTimeout?.cancel()
        if let opening = stream.opening { opening.resume(throwing: error) }
        else { stream.onFailure?(error) }
        stream.writing?.done.resume(throwing: error)
        stream.ending?.resume(throwing: error)
        stream.reading?.1.resume(throwing: error)
    }

    private func enqueue(_ frame: StreamMuxFrame) {
        guard failure == nil else { return }
        guard controls.count < 256 else { close(StreamMuxError.queueFull); return }
        controls.append(frame)
        kick()
    }

    private func schedule(_ stream: Stream) {
        guard stream.runnable, streams[stream.id] != nil, !ready.contains(stream.id) else { return }
        ready.append(stream.id)
        kick()
    }

    private func kick() {
        guard !draining, failure == nil, !controls.isEmpty || !ready.isEmpty else { return }
        draining = true
        Task { await drain() }
    }

    private func drain() async {
        defer { draining = false }
        do {
            while failure == nil {
                if !controls.isEmpty {
                    let frame = controls.removeFirst()
                    if frame.kind == .window || frame.kind == .open || frame.kind == .openAck {
                        streams[frame.streamID]?.receiveCredit += Int(frame.value)
                    }
                    try await transmit(frame)
                    continue
                }
                let available = Self.maxSessionInflightData - inflightData
                // Leave blocked writes queued, but allow a FIN on another stream.
                let index = available > 0 ? ready.indices.first : ready.firstIndex { streams[$0]?.writing == nil }
                guard let index else { return }
                guard let stream = streams[ready.remove(at: index)], stream.runnable else { continue }
                if var write = stream.writing {
                    let size = min(StreamMuxFrame.chunk, stream.sendCredit, available, write.data.count - write.offset)
                    let start = write.data.startIndex + write.offset
                    write.offset += size
                    stream.writing = write
                    stream.sendCredit -= size
                    inflightData += size
                    try await transmit(.init(kind: .data, streamID: stream.id, payload: write.data[start..<start + size]))
                    guard streams[stream.id] != nil else { continue }
                    if write.offset == write.data.count {
                        stream.writing = nil
                        write.done.resume()
                    }
                } else {
                    try await transmit(.init(kind: .fin, streamID: stream.id))
                    guard streams[stream.id] != nil else { continue }
                    stream.localFin = true
                    stream.ending?.resume()
                    stream.ending = nil
                    if stream.reportedEOF { retire(stream) }
                }
                schedule(stream)
            }
        } catch {
            close(error)
        }
    }

    private func transmit(_ frame: StreamMuxFrame) async throws {
        // This task is the only owner of the encrypt-then-send sequence.
        for message in try noise.sealFrames(frame.encode()) {
            try await sendMessage(message)
        }
    }
}

final class NoiseStreamConnection: PinnedConnection, @unchecked Sendable {
    private let session: StreamMuxSession
    private let pool: PinnedConnectionPool?
    private let scope: String?
    private let lock = NSLock()
    private var handler: (@Sendable (NWConnection.State) -> Void)?
    private var queue: DispatchQueue?
    private var opening: Task<Void, Never>?
    private var sending: Task<Void, Never>?
    private var receiving: Task<Void, Never>?
    private var stream: RelayMuxStream?
    private var cancelled = false
    private var failure: (any Error)?

    init(session: StreamMuxSession, pool: PinnedConnectionPool? = nil, scope: String? = nil) {
        self.session = session
        self.pool = pool
        self.scope = scope
    }

    var unsatisfiedReason: NWPath.UnsatisfiedReason? { nil }
    var terminalError: (any Error)? { lock.withLock { failure } }

    var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)? {
        get { lock.withLock { handler } }
        set { lock.withLock { handler = newValue } }
    }

    func start(queue: DispatchQueue) {
        lock.withLock {
            guard self.queue == nil, !cancelled else { return }
            self.queue = queue
            opening = Task { [weak self, session, pool, scope] in
                do {
                    let onFailure: @Sendable (any Error) -> Void = { [weak self] error in self?.didFail(error) }
                    let stream = try await Self.open(session, pool: pool, scope: scope, onFailure: onFailure)
                    if self?.didOpen(stream, queue: queue) != true { await stream.reset() }
                } catch {
                    self?.didFail(error)
                }
            }
        }
    }

    private static func open(_ session: StreamMuxSession, pool: PinnedConnectionPool?, scope: String?,
                             onFailure: @escaping @Sendable (any Error) -> Void) async throws -> RelayMuxStream {
        while true {
            do { return try await session.open(onFailure: onFailure) }
            catch StreamMuxError.streamLimit {
                guard let scope, let idle = pool?.evictIdle(scope: scope) else { throw StreamMuxError.streamLimit }
                if let relay = idle as? NoiseStreamConnection { await relay.detach()?.reset() }
                else { idle.cancel() }
            }
        }
    }

    func send(_ data: Data, completion: @escaping @Sendable (NWError?) -> Void) {
        let accepted = lock.withLock {
            guard let stream, let queue else { return false }
            let previous = sending
            sending = Task {
                await previous?.value
                do {
                    try await stream.send(data)
                    queue.async { completion(nil) }
                } catch {
                    queue.async { completion(.posix(.ECONNRESET)) }
                }
            }
            return true
        }
        if !accepted { completion(.posix(.ENOTCONN)) }
    }

    func receive(completion: @escaping @Sendable (Data?, Bool, NWError?) -> Void) {
        let accepted = lock.withLock {
            guard let stream, let queue else { return false }
            let previous = receiving
            receiving = Task {
                await previous?.value
                do {
                    let data = try await stream.read()
                    queue.async { completion(data, data == nil, nil) }
                } catch {
                    queue.async { completion(nil, false, .posix(.ECONNRESET)) }
                }
            }
            return true
        }
        if !accepted { completion(nil, false, .posix(.ENOTCONN)) }
    }

    func cancel() {
        if let stream = detach() { Task { await stream.reset() } }
    }

    private func detach() -> RelayMuxStream? {
        let (stream, queue) = lock.withLock {
            guard !cancelled else { return (nil as RelayMuxStream?, nil as DispatchQueue?) }
            cancelled = true
            opening?.cancel()
            opening = nil
            let snapshot = self.stream
            self.stream = nil
            return (snapshot, self.queue)
        }
        queue?.async { [weak self] in self?.stateUpdateHandler?(.cancelled) }
        return stream
    }

    private func didOpen(_ stream: RelayMuxStream, queue: DispatchQueue) -> Bool {
        lock.withLock {
            guard !cancelled, failure == nil else { return false }
            self.stream = stream
            opening = nil
            queue.async { [weak self] in self?.update(.ready) }
            return true
        }
    }

    private func didFail(_ error: any Error) {
        lock.withLock {
            guard !cancelled, failure == nil else { return }
            failure = RelaySessionError.map(error, preservingCloseCode: true)
            stream = nil
            opening = nil
            queue?.async { [weak self] in self?.update(.failed(.posix(.ECONNRESET))) }
        }
    }

    private func update(_ state: NWConnection.State) {
        let callback = lock.withLock { cancelled ? nil : handler }
        callback?(state)
    }

    deinit { cancel() }
}

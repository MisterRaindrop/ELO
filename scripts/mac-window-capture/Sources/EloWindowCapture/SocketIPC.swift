import Darwin
import Dispatch
import Foundation

/// Single writer per descriptor. Keep the partially written record intact,
/// without buffering an unbounded number of frames or blocking control on media.
final class SocketEndpoint: @unchecked Sendable {
    private let fd: Int32
    private let capacity: Int
    private let lock = NSLock()
    private var pending = Data()
    private var stopped = false
    private var watchingWrites = false
    private var started = false
    private let reader: DispatchSourceRead
    private let writer: DispatchSourceWrite

    static func validate(_ fd: Int32) throws {
        var address = sockaddr_storage()
        var length = socklen_t(MemoryLayout.size(ofValue: address))
        var kind: Int32 = 0
        var size = socklen_t(MemoryLayout.size(ofValue: kind))
        guard fd >= 3, getsockopt(fd, SOL_SOCKET, SO_TYPE, &kind, &size) == 0, kind == SOCK_STREAM,
              withUnsafeMutablePointer(to: &address, { pointer in
                  pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                      getpeername(fd, $0, &length)
                  }
              }) == 0, address.ss_family == AF_UNIX else { throw POSIXError(.EINVAL) }
    }

    init(fd: Int32, capacity: Int, queue: DispatchQueue) throws {
        try Self.validate(fd)
        var yes: Int32 = 1
        let flags = fcntl(fd, F_GETFL)
        guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0,
              fcntl(fd, F_SETFD, FD_CLOEXEC) == 0,
              setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout.size(ofValue: yes))) == 0
        else { throw POSIXError(.EINVAL) }
        self.fd = fd
        self.capacity = capacity
        reader = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        writer = DispatchSource.makeWriteSource(fileDescriptor: fd, queue: queue)
        let retired = DispatchGroup()
        retired.enter()
        retired.enter()
        reader.setCancelHandler { retired.leave() }
        writer.setCancelHandler { retired.leave() }
        retired.notify(queue: queue) { Darwin.close(fd) }
    }

    func start(session: SessionGuard, onRead: @escaping @Sendable (Data) -> Void) {
        lock.lock()
        defer { lock.unlock() }
        guard !stopped, !started else { return }
        started = true
        reader.setEventHandler { [weak self] in
            guard let self, session.check() else { return }
            var bytes = [UInt8](repeating: 0, count: DesktopInputEnvelope.maxBytes)
            let n = Darwin.recv(self.fd, &bytes, bytes.count, 0)
            if n < 0 && [EAGAIN, EWOULDBLOCK, EINTR].contains(errno) { return }
            guard n > 0 else { session.revoke(); return }
            onRead(Data(bytes.prefix(n)))
        }
        writer.setEventHandler { [weak self] in
            guard let self, session.check() else { return }
            if !self.lock.withLock({ self.flush() }) { session.revoke() }
        }
        reader.activate()
    }

    func stop() {
        lock.withLock {
            guard !stopped else { return }
            stopped = true
            pending = Data()
            shutdown(fd, SHUT_RDWR)
            reader.cancel()
            writer.cancel()
            if !started { reader.activate() }
            if !watchingWrites { writer.resume() }
        }
    }

    deinit { stop() }

    func send(_ bytes: Data) -> Bool {
        lock.withLock {
            guard !stopped, bytes.count <= capacity - pending.count else { return false }
            if pending.isEmpty { pending = bytes } else { pending.append(bytes) }
            return flush()
        }
    }

    private func flush() -> Bool {
        guard !stopped else { return false }
        while !pending.isEmpty {
            let n = pending.withUnsafeBytes { Darwin.send(fd, $0.baseAddress, $0.count, 0) }
            if n < 0 && errno == EINTR { continue }
            if n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
                if !watchingWrites { watchingWrites = true; writer.resume() }
                return true
            }
            guard n > 0 else { return false }
            pending.removeFirst(n)
        }
        if watchingWrites { watchingWrites = false; writer.suspend() }
        return true
    }
}

final class SocketIPC: CaptureStreamSink, @unchecked Sendable {
    private let controlQueue = DispatchQueue(label: "elo.capture.control", qos: .userInitiated)
    private let control: SocketEndpoint
    private let media: SocketEndpoint
    private let injector: InputInjector
    private let inspector: any ElementInspecting
    private let rtc: WebRTCSessionController?
    let session: SessionGuard
    private var incoming = Data()
    private var inspecting = false
    private var ready = false
    private weak var provider: (any CaptureTargetProvider)?

    init(controlFD: Int32, mediaFD: Int32, injector: InputInjector,
         inspector: any ElementInspecting = ElementInspector(),
         rtc: WebRTCSessionController? = nil,
         onClose: @escaping @Sendable () -> Void) throws {
        guard controlFD != mediaFD else { throw POSIXError(.EINVAL) }
        try SocketEndpoint.validate(mediaFD)
        control = try SocketEndpoint(fd: controlFD, capacity: 256 * 1024, queue: controlQueue)
        media = try SocketEndpoint(fd: mediaFD, capacity: 4_100_000,
                                   queue: DispatchQueue(label: "elo.capture.media", qos: .userInitiated))
        self.injector = injector
        self.inspector = inspector
        self.rtc = rtc
        session = SessionGuard { [control, media, rtc] in
            rtc?.revoke()
            injector.revoke()
            control.stop()
            media.stop()
            onClose()
        }
    }

    deinit { session.revoke() }

    func start(provider: any CaptureTargetProvider) {
        self.provider = provider
        control.start(session: session) { [weak self] in self?.receive($0) }
        media.start(session: session) { [session] _ in session.revoke() } // output-only
    }

    private struct Ready: Encodable {
        let type = "ready"
        let windowID: UInt32
        let pid: Int32
        let bundleID: String
        let rtc: Bool
    }

    private struct RTCEventEnvelope: Encodable {
        let type = "rtcEvent"
        let body: RTCEventPayload
    }

    func announce(_ target: TargetWindowSnapshot) {
        controlQueue.sync {
            guard !ready, session.check() else { return }
            ready = true
            write(Ready(windowID: target.windowID, pid: target.pid, bundleID: target.bundleID, rtc: rtc != nil))
        }
    }

    func sendRTCEvent(_ event: RTCEventPayload) {
        controlQueue.async { [weak self] in
            guard let self, self.ready, self.session.check() else { return }
            self.write(RTCEventEnvelope(body: event))
        }
    }

    private struct Request: Decodable {
        let type: String
        let id: String?
    }
    private struct Payload<T: Decodable>: Decodable { let body: T }
    private struct Point: Decodable { let x: Double; let y: Double }
    private struct Response: Encodable {
        let id: String
        let ok: Bool
        var error: String?
        var result: InspectionResult?
    }

    private struct OfferResponse: Encodable {
        let id: String
        let ok: Bool
        let result: RTCOfferResult
    }

    private func write<T: Encodable>(_ response: T) {
        guard session.check() else { return }
        guard var data = try? JSONEncoder().encode(response) else { session.revoke(); return }
        data.append(10)
        if !control.send(data) { session.revoke() }
    }

    private func receive(_ bytes: Data) {
        incoming.append(bytes)
        while let newline = incoming.firstIndex(of: 10) {
            let line = incoming[..<newline]
            guard session.check(), line.count <= DesktopInputEnvelope.maxBytes,
                  let request = try? JSONDecoder().decode(Request.self, from: line)
            else { session.revoke(); return }
            incoming.removeSubrange(...newline)
            switch request.type {
            case "lease": session.check(renew: true)
            case "revoke": session.revoke(); return
            case "keyframe": if ready { provider?.requestImmediateKeyframe() }
            case "disconnect": injector.disconnect()
            default:
                guard let id = request.id, (1...64).contains(id.utf8.count) else { session.revoke(); return }
                handle(request.type, id: id, line: line)
            }
        }
        if incoming.count > DesktopInputEnvelope.maxBytes { session.revoke() }
    }

    private func handle(_ type: String, id: String, line: Data) {
        guard ready, let target = provider?.currentTarget() else {
            write(Response(id: id, ok: false, error: "unavailable"))
            return
        }
        let decoder = JSONDecoder()
        if type == "input", let packet = try? decoder.decode(Payload<DesktopInputEnvelope>.self, from: line) {
            injector.submit(packet.body.events) { [weak self] result in
                switch result {
                case .success: self?.write(Response(id: id, ok: true))
                case .failure(let error): self?.write(Response(id: id, ok: false, error: String(describing: error)))
                }
            }
        } else if type == "inspect", !inspecting, let point = try? decoder.decode(Payload<Point>.self, from: line).body,
                  (0...1).contains(point.x), (0...1).contains(point.y) {
            inspecting = true
            Task { [weak self, inspector] in
                let result = await inspector.inspect(normalizedX: point.x, normalizedY: point.y, target: target)
                self?.controlQueue.async { [weak self] in
                    guard let self else { return }
                    self.inspecting = false
                    guard let live = WindowCatalog.refresh(target), live.windowTitle == result.windowTitle
                    else { self.write(Response(id: id, ok: false, error: "unavailable")); return }
                    self.write(Response(id: id, ok: true, result: result))
                }
            }
        } else if type == "rtcOpen" || type == "rtcRestart", let rtc,
                  let req = try? decoder.decode(Payload<RTCOpenRequest>.self, from: line).body {
            rtc.handleOpen(req) { [weak self] result in
                self?.controlQueue.async { [weak self] in
                    guard let self else { return }
                    switch result {
                    case .success(let offer): self.write(OfferResponse(id: id, ok: true, result: offer))
                    case .failure: self.write(Response(id: id, ok: false, error: "rtc_failed"))
                    }
                }
            }
        } else if type == "rtcAnswer", let rtc,
                  let req = try? decoder.decode(Payload<RTCAnswerRequest>.self, from: line).body {
            rtc.handleAnswer(req) { [weak self] result in
                self?.controlQueue.async { [weak self] in
                    guard let self else { return }
                    switch result {
                    case .success: self.write(Response(id: id, ok: true))
                    case .failure: self.write(Response(id: id, ok: false, error: "rtc_failed"))
                    }
                }
            }
        } else if type == "rtcIce", let rtc,
                  let req = try? decoder.decode(Payload<RTCIceRequest>.self, from: line).body {
            rtc.handleIce(req) { [weak self] result in
                self?.controlQueue.async { [weak self] in
                    guard let self else { return }
                    switch result {
                    case .success: self.write(Response(id: id, ok: true))
                    case .failure: self.write(Response(id: id, ok: false, error: "rtc_failed"))
                    }
                }
            }
        } else if type == "rtcFreeze", let rtc,
                  let req = try? decoder.decode(Payload<RTCFreezeRequest>.self, from: line).body {
            rtc.handleFreeze(req) { [weak self] result in
                self?.controlQueue.async { [weak self] in
                    guard let self else { return }
                    switch result {
                    case .success: self.write(Response(id: id, ok: true))
                    case .failure: self.write(Response(id: id, ok: false, error: "rtc_failed"))
                    }
                }
            }
        } else if type == "rtcActivate", let rtc,
                  let req = try? decoder.decode(Payload<RTCActivateRequest>.self, from: line).body {
            rtc.handleActivate(req) { [weak self] result in
                self?.controlQueue.async { [weak self] in
                    guard let self else { return }
                    switch result {
                    case .success: self.write(Response(id: id, ok: true))
                    case .failure: self.write(Response(id: id, ok: false, error: "rtc_failed"))
                    }
                }
            }
        } else if type == "rtcClose", let rtc,
                  let req = try? decoder.decode(Payload<RTCCloseRequest>.self, from: line).body {
            rtc.handleClose(req) { [weak self] result in
                self?.controlQueue.async { [weak self] in
                    guard let self else { return }
                    switch result {
                    case .success: self.write(Response(id: id, ok: true))
                    case .failure: self.write(Response(id: id, ok: false, error: "rtc_failed"))
                    }
                }
            }
        } else {
            write(Response(id: id, ok: false, error: "invalid"))
        }
    }

    func didReceiveAVCCRecord(_ record: Data, isDescription: Bool, isKeyframe: Bool) {
        if session.check(), !media.send(record) { session.revoke() }
    }

    func didReceiveJPEGFrame(_ jpeg: Data) {
        var frame = Data("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: \(jpeg.count)\r\n\r\n".utf8)
        frame.append(jpeg)
        frame.append(contentsOf: [13, 10])
        if session.check(), !media.send(frame) { session.revoke() }
    }
}

import AppKit
import Darwin
import Foundation
import Testing
import os
@testable import EloWindowCapture

struct SessionTests {
    @Test func leaseCannotBeRevivedAfterDeadline() {
        let origin = ContinuousClock.now
        var lease = SessionLease(now: origin)
        #expect(lease.check(at: origin + .seconds(1), renew: true) == true)
        #expect(lease.check(at: origin + .milliseconds(2999)) == true)
        #expect(lease.check(at: origin + .seconds(3), renew: true) == false)
        #expect(lease.check(at: origin + .seconds(4), renew: true) == false)
        var revoked = SessionLease(now: origin)
        revoked.revoke()
        #expect(revoked.check(at: origin, renew: true) == false)
    }

    @Test func privacyNotificationsRevokeOnceAndNeverResume() {
        for name in PrivacyNotifications.distributedNames + PrivacyNotifications.workspaceNames {
            let distributed = NotificationCenter()
            let workspace = NotificationCenter()
            let closed = OSAllocatedUnfairLock(initialState: 0)
            let session = SessionGuard { closed.withLock { $0 += 1 } }
            let observers = PrivacyNotifications(session: session, distributed: distributed, workspace: workspace)
            withExtendedLifetime(observers) {
                let center = PrivacyNotifications.distributedNames.contains(name) ? distributed : workspace
                center.post(name: name, object: nil)
                #expect(!session.check())
                distributed.post(name: Notification.Name("com.apple.screenIsUnlocked"), object: nil)
                workspace.post(name: NSWorkspace.didWakeNotification, object: nil)
                #expect(!session.check(renew: true))
                #expect(closed.withLock { $0 } == 1)
            }
        }
    }

    @Test func socketpairFramingAndInput() throws {
        let io = try Harness()
        defer { io.close() }
        let ready = try io.response()
        #expect(ready["type"] as? String == "ready")
        #expect(ready["windowID"] as? UInt32 == target.windowID)
        #expect(ready["pid"] as? Int32 == target.pid)
        #expect(ready["bundleID"] as? String == target.bundleID)
        #expect(ready["port"] == nil && ready["path"] == nil)
        let record = AVCCWireFraming.encode(payload: Data([42]), width: 600, height: 400, flags: 2)
        io.ipc.didReceiveAVCCRecord(record, isDescription: false, isKeyframe: true)
        let received = try io.read(io.media, size: 17)
        #expect(received == Data([0,0,0,1, 0,0,0,2, 0,0,2,88, 0,0,1,144, 42]))
        try io.send(#"{"type":"lea"#)
        try io.send("se\"}\n" + #"{"type":"keyframe"}"# + "\n")
        let input = #"{"type":"input","id":"42","body":{"type":"tap","x":0,"y":1,"opId":"t","inputSeq":1}}"#
        for _ in 0...1 {
            try io.send(input + "\n")
            let reply = try io.response()
            #expect(reply["ok"] as? Bool == true && reply["id"] as? String == "42")
        }
        #expect(io.provider.keyframes.withLock { $0 } == 1)
        #expect(io.events.withLock { $0.map(\.opId) } == ["t"])
        try io.send(#"{"type":"input","id":"43","body":{"type":"tap","x":0,"y":2}}"# + "\n")
        #expect(try io.response()["ok"] as? Bool == false)
        #expect(io.events.withLock { $0.count } == 1)
    }

    @Test func stalledMediaCannotBlockRevoke() throws {
        let io = try Harness()
        defer { io.close() }
        _ = try io.response()
        io.ipc.didReceiveAVCCRecord(Data(repeating: 1, count: 3_000_000), isDescription: false, isKeyframe: true)
        #expect(io.ipc.session.check())
        try io.send(#"{"type":"revoke"}"# + "\n")
        #expect(io.closed.wait(timeout: .now() + 1) == .success)
        #expect(!io.ipc.session.check(renew: true))
        let rejected = DispatchSemaphore(value: 0)
        io.injector.submit([DesktopInputEvent(type: "tap", x: 0, y: 1)]) { result in
            #expect(throws: DesktopInputError.closed) { try result.get() }
            rejected.signal()
        }
        #expect(rejected.wait(timeout: .now() + 1) == .success)
        #expect(io.events.withLock { $0.isEmpty })
    }

    @Test func eitherPeerEOFAndOversizeRevoke() throws {
        for cause in ["control", "media", "oversize"] {
            let io = try Harness()
            defer { io.close() }
            _ = try io.response()
            if cause == "oversize" {
                try io.send(String(repeating: " ", count: DesktopInputEnvelope.maxBytes + 1))
            } else {
                shutdown(cause == "control" ? io.control : io.media, SHUT_RDWR)
            }
            #expect(io.closed.wait(timeout: .now() + 1) == .success)
            #expect(!io.ipc.session.check(renew: true))
        }
    }

    @Test func rejectsNonSockets() throws {
        var fds: [Int32] = [-1, -1]
        try #require(pipe(&fds) == 0)
        defer { for fd in fds { Darwin.close(fd) } }
        #expect(throws: POSIXError.self) { try SocketEndpoint.validate(fds[0]) }
        #expect(throws: POSIXError.self) { try SocketEndpoint.validate(1) }
    }
}

private final class Provider: CaptureTargetProvider {
    let keyframes = OSAllocatedUnfairLock(initialState: 0)
    func currentTarget() -> TargetWindowSnapshot? { target }
    func requestImmediateKeyframe() { keyframes.withLock { $0 += 1 } }
}

private final class Harness {
    let ipc: SocketIPC
    let injector: InputInjector
    let provider = Provider()
    let control: Int32
    let media: Int32
    let events = OSAllocatedUnfairLock(initialState: [DesktopInputEvent]())
    let closed = DispatchSemaphore(value: 0)

    init() throws {
        var c: [Int32] = [-1, -1]
        var m: [Int32] = [-1, -1]
        try #require(socketpair(AF_UNIX, SOCK_STREAM, 0, &c) == 0)
        try #require(socketpair(AF_UNIX, SOCK_STREAM, 0, &m) == 0)
        control = c[0]
        media = m[0]
        injector = InputInjector(target: target) { [events] event, _, _, _ in
            events.withLock { $0.append(event) }
        }
        ipc = try SocketIPC(controlFD: c[1], mediaFD: m[1], injector: injector) { [closed] in closed.signal() }
        ipc.start(provider: provider)
        ipc.announce(target)
    }

    func close() {
        ipc.session.revoke()
        Darwin.close(control)
        Darwin.close(media)
    }

    func read(_ fd: Int32, size: Int) throws -> Data {
        var pollFD = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        guard poll(&pollFD, 1, 1000) == 1 else { throw POSIXError(.ETIMEDOUT) }
        var bytes = [UInt8](repeating: 0, count: size)
        let count = Darwin.recv(fd, &bytes, size, 0)
        guard count > 0 else { throw POSIXError(.EPIPE) }
        return Data(bytes.prefix(count))
    }

    func response() throws -> [String: Any] {
        var data = Data()
        while data.last != 10 { data.append(try read(control, size: 1024)) }
        return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func send(_ message: String) throws {
        let data = Data(message.utf8)
        let count = data.withUnsafeBytes { Darwin.send(control, $0.baseAddress, $0.count, 0) }
        try #require(count == data.count)
    }
}

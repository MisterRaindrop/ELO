import Foundation
import Testing
import os
@testable import EloWindowCapture

let target = TargetWindowSnapshot(windowID: 7, pid: 123, appName: "Test", windowTitle: "Test",
                                  bundleID: "example.test", bounds: CGRect(x: 0, y: 0, width: 600, height: 400),
                                  cdpPort: nil)

private func packet(_ type: String, _ n: Int, gesture: String = "g", id: String? = nil) -> DesktopInputEvent {
    DesktopInputEvent(type: type, x: 0.25, y: 0.5, opId: id ?? "op-\(n)", inputSeq: n, gestureId: gesture)
}

struct DesktopInputTests {
    @Test func sharedTypeScriptVectors() throws {
        let url = try #require(Bundle.module.url(forResource: "DesktopInputVectors", withExtension: "json"))
        let vectors = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [[String: Any]])
        #expect(vectors.count >= 66)
        for (index, vector) in vectors.enumerated() {
            let input = try JSONSerialization.data(withJSONObject: vector["input"]!, options: [.fragmentsAllowed])
            let event = try? JSONDecoder().decode(DesktopInputEvent.self, from: input)
            if let expected = vector["expected"] as? NSDictionary {
                let output = try JSONSerialization.jsonObject(with: JSONEncoder().encode(event), options: [.fragmentsAllowed])
                #expect(expected.isEqual(output), "vector \(index)")
            } else {
                #expect(event == nil, "vector \(index)")
            }
        }
    }

    @Test func utf16AndNumbers() throws {
        let text = String(repeating: "👋", count: 256)
        try DesktopInputEvent(type: "text", text: text).validate()
        try DesktopInputEvent(type: "text", text: String(repeating: "界", count: 512)).validate()
        #expect(throws: DesktopInputError.invalid) { try DesktopInputEvent(type: "text", text: text + "!").validate() }
        #expect(throws: DesktopInputError.invalid) {
            try DesktopInputEvent(type: "key", key: String(repeating: "👋", count: 17)).validate()
        }
        for invalid in [Double.nan, .infinity, -.infinity] {
            #expect(throws: DesktopInputError.invalid) { try DesktopInputEvent(type: "hover", x: invalid, y: 0).validate() }
            #expect(throws: DesktopInputError.invalid) {
                try DesktopInputEvent(type: "scroll", x: 0, y: 1, dx: 0, dy: invalid).validate()
            }
        }
    }

    @Test func envelopeLimits() throws {
        func batch(_ count: Int) throws -> [DesktopInputEvent] {
            let data = try JSONEncoder().encode(["events": Array(repeating: packet("tap", 1), count: count)])
            return try JSONDecoder().decode(DesktopInputEnvelope.self, from: data).events
        }
        #expect(try batch(32).count == 32)
        #expect(throws: DesktopInputError.invalid) { try batch(33) }
        #expect(throws: DesktopInputError.invalid) { try batch(0) }
        let data = Data(#"{"events":[{"type":"tap","x":0,"y":1},{"type":"tap","x":-1,"y":0}]}"#.utf8)
        #expect(throws: DesktopInputError.invalid) { try JSONDecoder().decode(DesktopInputEnvelope.self, from: data) }
    }

    @Test func reorderedMovesAndReliableWatermark() {
        var order = InputSequencer()
        #expect(order.route(packet("move", 3)).isEmpty)
        #expect(order.route(packet("move", 4)).isEmpty)
        #expect(order.route(packet("move", 2)).isEmpty)
        #expect(order.route(packet("begin", 1)) == [packet("begin", 1), packet("move", 4)])
        #expect(order.route(packet("move", 5)) == [packet("move", 5)])
        #expect(order.route(packet("end", 9)) == [packet("end", 9)])
        #expect(order.route(packet("hover", 8)).isEmpty)
        #expect(order.route(packet("move", 7)).isEmpty)
        #expect(order.route(packet("tap", 6)).isEmpty)
        #expect(order.route(packet("begin", 10)) == [packet("begin", 10)])
        #expect(order.route(packet("tap", 11, id: "op-1")).isEmpty)
        #expect(order.route(DesktopInputEvent(type: "hover", x: 0, y: 0)).isEmpty)
    }

    @Test func gesturesStaySeparate() {
        var order = InputSequencer()
        #expect(order.route(packet("move", 3, gesture: "other")).isEmpty)
        #expect(order.route(packet("begin", 1)) == [packet("begin", 1)])
        #expect(order.route(packet("end", 4, gesture: "other")).isEmpty)
        #expect(order.route(packet("move", 5)) == [packet("move", 5)])
        #expect(order.route(packet("cancel", 6)) == [packet("cancel", 6)])
        #expect(order.route(packet("move", 7)).isEmpty)
        #expect(order.route(packet("begin", 8)) == [packet("begin", 8)])
        order.resetGesture()
        #expect(order.route(packet("move", 9)).isEmpty)
        #expect(order.route(packet("begin", 10, id: "op-8")).isEmpty)
    }

    @Test func tokenBucketAndQueueArePerSession() {
        var a = InputBudget()
        var b = InputBudget()
        #expect(a.admit(64, now: 10) == true)
        #expect(a.admit(1, now: 10) == false)
        a.complete(64)
        #expect(a.admit(56, now: 10) == true)
        a.complete(56)
        #expect(a.admit(1, now: 10) == false)
        #expect(b.admit(32, now: 10) == true)
        #expect(a.admit(24, now: 10.101) == true)
        #expect(a.admit(1, now: 10.101) == false)
        #expect(a.pending == 24)
    }

    @Test func channelsShareDedupAndOrdering() async throws {
        let received = OSAllocatedUnfairLock(initialState: [DesktopInputEvent]())
        let injector = InputInjector(target: target) { event, _, _, _ in received.withLock { $0.append(event) } }
        func send(_ packet: Data, _ channel: String) async -> Result<Void, DesktopInputError> {
            await withCheckedContinuation { continuation in
                injector.receive(packet, channel: channel) { continuation.resume(returning: $0) }
            }
        }
        let begin = try JSONEncoder().encode(packet("begin", 1))
        let move = try JSONEncoder().encode(packet("move", 2))
        for (body, channel) in [(begin, "input-realtime"), (move, "input-reliable"), (begin, "unknown"),
                                (Data(repeating: 32, count: 16385), "input-reliable"),
                                (Data(#"{"type":"tap","x":0,"y":1}"#.utf8), "input-reliable")] {
            let result = await send(body, channel)
            #expect(throws: DesktopInputError.invalid) { try result.get() }
        }
        try await send(move, "input-realtime").get()
        try await send(begin, "input-reliable").get()
        try await injector.handle(events: [packet("begin", 1), packet("end", 3)], target: target)
        try await send(move, "input-realtime").get()
        #expect(received.withLock { $0.map(\.type) } == ["begin", "move", "end"])
    }

    @Test func releaseOnceOnDisconnectAndRevoke() throws {
        let permit = InputPermit()
        let epoch = try #require(permit.current)
        var log = [String]()
        try permit.post(epoch, holding: .mouse, release: { log.append("end") }) { log.append("begin") }
        try permit.post(epoch, holding: .key(42), release: { log.append("up") }) { log.append("down") }
        permit.invalidate(permanent: false)
        #expect(log.count == 4)
        #expect(Set(log.suffix(2)) == ["end", "up"])
        #expect(throws: DesktopInputError.closed) { try permit.post(epoch) { log.append("stale") } }
        let next = try #require(permit.current)
        try permit.post(next, holding: .mouse, release: { log.append("end") }) { log.append("begin") }
        permit.invalidate(permanent: true)
        permit.invalidate(permanent: false)
        permit.release(.mouse, epoch: next)
        #expect(log.count == 6)
        #expect(permit.current == nil)
    }

    @Test func disconnectReleasesHeldDragAndPreservesDedup() async throws {
        let actions = OSAllocatedUnfairLock(initialState: [String]())
        let injector = InputInjector(target: target) { event, _, permit, epoch in
            if event.type == "begin" {
                try permit.post(epoch, holding: .mouse, release: { actions.withLock { $0.append("end") } }) {
                    actions.withLock { $0.append("begin") }
                }
            } else if event.type == "cancel" {
                permit.release(.mouse, epoch: epoch)
            } else {
                actions.withLock { $0.append("unexpected") }
            }
        }
        try await injector.handle(events: [packet("begin", 1)], target: target)
        injector.disconnect()
        #expect(actions.withLock { $0 } == ["begin", "end"])
        try await injector.handle(events: [packet("begin", 2, id: "op-1"), packet("move", 3),
                                            packet("begin", 4), packet("cancel", 5)], target: target)
        injector.revoke()
        #expect(actions.withLock { $0 } == ["begin", "end", "begin", "end"])
    }

    @Test func wholeBatchRejectedBeforeAnyDelivery() async {
        let injector = InputInjector(target: target) { _, _, _, _ in Issue.record("Invalid batch posted input") }
        let invalid = DesktopInputEvent(type: "key", key: "unsupported")
        await #expect(throws: DesktopInputError.invalid) {
            try await injector.handle(events: [packet("tap", 1), invalid], target: target)
        }
        let mismatched = TargetWindowSnapshot(windowID: 8, pid: target.pid, appName: target.appName,
                                              windowTitle: target.windowTitle, bundleID: target.bundleID,
                                              bounds: target.bounds, cdpPort: nil)
        await #expect(throws: DesktopInputError.unavailable) {
            try await injector.handle(events: [packet("tap", 1)], target: mismatched)
        }
    }

    @Test func pendingWorkCannotPostAfterRevoke() {
        let entered = DispatchSemaphore(value: 0)
        let resume = DispatchSemaphore(value: 0)
        let finished = DispatchGroup()
        let posted = OSAllocatedUnfairLock(initialState: 0)
        let injector = InputInjector(target: target) { _, _, permit, epoch in
            entered.signal()
            _ = resume.wait(timeout: .now() + 2)
            try permit.post(epoch) { posted.withLock { $0 += 1 } }
        }
        for index in 1...2 {
            finished.enter()
            injector.submit([packet("tap", index)]) { result in
                #expect(throws: DesktopInputError.closed) { try result.get() }
                finished.leave()
            }
        }
        #expect(entered.wait(timeout: .now() + 1) == .success)
        injector.revoke()
        resume.signal()
        #expect(finished.wait(timeout: .now() + 1) == .success)
        #expect(posted.withLock { $0 } == 0)
    }
}

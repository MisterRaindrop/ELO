import Foundation
import Testing
@testable import MoshiCore

struct SimulatorInputTests {
    private func point(_ type: String, x: Double = 0.5) -> [String: JSONValue] {
        ["type": .string(type), "x": .number(x), "y": 1]
    }

    @Test func channelsAndGesturesShareOneSequence() throws {
        var input = SimulatorInputSequencer(desktop: false)
        let events = [point("begin"), point("move"), point("cancel"), point("hover"), point("begin"), point("end"),
                      point("tap"), point("doubleTap"), point("rightClick"),
                      ["type": "scroll", "x": 0, "y": 1, "dx": -4000, "dy": 4000],
                      ["type": "key", "key": "k", "modifiers": ["cmd", "opt"]],
                      ["type": "text", "text": "保存"], ["button": "home"]]
        let packets = events.compactMap { input.make($0) }
        try #require(packets.count == events.count)
        #expect(Set(packets.map(\.kind)) == Set(SimulatorInputKind.allCases))
        #expect(packets.map(\.inputSeq) == Array(1...UInt64(events.count)))
        #expect(Set(packets.map(\.opId)).count == events.count)
        for packet in packets {
            let lossy = packet.kind == .move || packet.kind == .hover
            #expect(packet.channel.rawValue == (lossy ? "input-realtime" : "input-reliable"))
            #expect(packet.channel.isOrdered == !lossy)
            #expect(packet.channel.maxRetransmits == (lossy ? 0 : nil))
        }
        #expect(packets[0].gestureId != nil)
        #expect(packets[0].gestureId == packets[1].gestureId)
        #expect(packets[0].gestureId == packets[2].gestureId)
        #expect(packets[3].gestureId == nil)
        #expect(packets[4].gestureId != packets[0].gestureId)
        #expect(packets[4].gestureId == packets[5].gestureId)
        #expect(packets[2].payload(generation: 2)["type"] == "cancel")
        #expect(packets[2].payload(generation: 0, legacy: true)["type"] == "end")
        #expect(packets.last?.payload(generation: 1)["button"] == "home")
        #expect(input.disconnected() == nil)
    }

    @Test func disconnectSynthesizesExactlyOneReleaseAcrossGenerations() throws {
        var input = SimulatorInputSequencer(desktop: true)
        let downResult = input.make(point("begin"), opId: "op-1")
        let down = try #require(downResult)
        #expect(input.make(point("begin")) == nil)
        let moveResult = input.make(point("move", x: 0.75))
        let move = try #require(moveResult)
        let releaseResult = input.disconnected()
        let release = try #require(releaseResult)
        #expect(release.kind == .end)
        #expect(release.channel == .reliable)
        #expect(release.inputSeq == move.inputSeq + 1)
        #expect(release.gestureId == down.gestureId)
        #expect(release.event["x"] == .number(0.75))
        #expect(input.disconnected() == nil)
        #expect(input.make(point("move")) == nil)
        #expect(input.make(point("end")) == nil)
        #expect(input.make(point("tap"), opId: "op-1") == nil)
        let retry = release.payload(generation: 3)
        for key in ["opId", "gestureId", "inputSeq"] {
            #expect(retry[key] == release.payload(generation: 1)[key])
            #expect(retry[key] == release.payload(generation: 0)[key])
        }
        #expect(retry["generation"] == 3)
        #expect(input.make(point("tap"))?.inputSeq == 4)
    }

    @Test func rejectsInvalidEventsAndPreservesPreviousGestureForCancel() throws {
        var input = SimulatorInputSequencer(desktop: true)
        let invalid: [[String: JSONValue]] = [
            ["button": "home"], ["type": "home"], point("unknown"), point("move"), point("cancel"),
            point("tap", x: .nan), point("tap", x: 1.1), ["type": "tap", "x": 0],
            ["type": "scroll", "x": 0, "y": 1, "dx": 4001, "dy": 0],
            ["type": "text", "text": .string(String(repeating: "🚀", count: 257))],
            ["type": "key", "keyCode": 256], ["type": "key", "keyCode": .number(2.5)],
            ["type": "key", "key": "x", "modifiers": ["cmd", "cmd"]],
            ["type": "key", "key": "x", "modifiers": ["meta"]],
            ["type": "begin", "x": 0, "y": 0, "inputSeq": 4]
        ]
        for event in invalid { #expect(input.make(event) == nil) }
        #expect(input.make(point("tap"), opId: "bad id") == nil)
        #expect(input.make(point("tap"), opId: String(repeating: "a", count: 65)) == nil)
        #expect(input.make(point("begin"))?.inputSeq == 1)
        let cancelResult = input.make(["type": "cancel"])
        let cancel = try #require(cancelResult)
        #expect(cancel.event["x"] == .number(0.5))
        #expect(cancel.inputSeq == 2)
        #expect(input.disconnected() == nil)
    }

    @Test func independentFrameRatesAndSynchronizedInputLatency() throws {
        var meters = SimulatorMetrics(now: 0)
        meters.record(.capture, count: 240)
        meters.record(.encode, count: 200)
        meters.record(.receive, count: 160)
        meters.record(.decode, count: 120)
        meters.recordTotal(.present, total: 100)
        meters.recordTotal(.present, total: 190)
        meters.sent(opId: "a", now: 0.25)
        meters.sent(opId: "a", now: 0.35)
        meters.acknowledged(opId: "a", now: 0.75, hostReceived: 0.375, hostSent: 0.5)
        meters.acknowledged(opId: "a", now: 1)
        meters.sent(opId: "b", now: 1.75)
        #expect(meters.sample(now: 0) == nil)
        let snapshotResult = meters.sample(now: 2)
        let snapshot = try #require(snapshotResult)
        #expect(snapshot.fps == [.capture: 120, .encode: 100, .receive: 80, .decode: 60, .present: 45])
        #expect(snapshot.inputRTTMilliseconds == 500)
        #expect(snapshot.inputToHostMilliseconds == 125)
        #expect(snapshot.hostToClientMilliseconds == 250)
        meters.recordTotal(.present, total: 3)
        meters.recordTotal(.present, total: 8)
        meters.acknowledged(opId: "b", now: 2.25)
        let nextResult = meters.sample(now: 3)
        let next = try #require(nextResult)
        #expect(next.fps[.present] == 5)
        #expect(next.fps[.receive] == 0)
        #expect(next.inputRTTMilliseconds == 500)
        #expect(next.inputToHostMilliseconds == nil)
        #expect(next.hostToClientMilliseconds == nil)
    }

    @Test func missingStagesAreNotEstimatedFromDisplayTicks() throws {
        var meters = SimulatorMetrics(now: 0)
        meters.reportSource(captureFPS: 120, encodeFPS: 90)
        meters.record(.receive, count: 60)
        let snapshotResult = meters.sample(now: 1)
        let snapshot = try #require(snapshotResult)
        #expect(snapshot.fps == [.capture: 120, .encode: 90, .receive: 60])
        #expect(snapshot.inputRTTMilliseconds == nil)
        meters.reportSource(captureFPS: .nan, encodeFPS: -1)
        #expect(meters.sample(now: 2)?.fps == [.receive: 0])
    }
}

import Foundation
import Testing
@testable import MoshiCore

struct SimulatorRTCSignalTests {
    private let offer = #"{"simulatorID":"sim","generation":1,"sdpOffer":"v=0","iceServers":[{"urls":["turn:example.invalid"],"username":"temporary","credential":"fixture"}]}"#
    private let poll = #"{"simulatorID":"sim","generation":1,"cursor":7,"state":"L2","candidates":[{"candidate":"candidate:1","ufrag":"abcd","sdpMLineIndex":0,"sdpMid":"data"}]}"#

    @Test func modelsRoundTripWithoutLosingCandidateOrTemporaryCredentials() throws {
        let decoder = JSONDecoder()
        let response = try decoder.decode(SimulatorRTCOffer.self, from: Data(offer.utf8))
        #expect(response.simulatorID == "sim")
        #expect(response.iceServers.first?.urls == ["turn:example.invalid"])
        #expect(response.iceServers.first?.credential == "fixture")
        let encoded = try JSONEncoder().encode(response)
        #expect(try decoder.decode(SimulatorRTCOffer.self, from: encoded) == response)
        let delta = try decoder.decode(SimulatorRTCPoll.self, from: Data(poll.utf8))
        #expect(delta.state == .l2)
        #expect(delta.candidates.first?.ufrag == "abcd")
        #expect(delta.candidates.first?.sdpMLineIndex == 0)
        let updates = try JSONEncoder().encode(delta)
        #expect(try decoder.decode(SimulatorRTCPoll.self, from: updates) == delta)
    }

    @Test func typedCallsUseDedicatedAuthenticatedPostsWithoutReceipts() async throws {
        let candidate = SimulatorICECandidate(candidate: "candidate:1", sdpMid: "data", sdpMLineIndex: 0, ufrag: "abcd")
        let operations = ["open", "answer", "ice", "poll", "restart", "close"]
        let responses = [offer, #"{"ok":true,"generation":1}"#, #"{"ok":true,"generation":1}"#, poll,
                         #"{"generation":2,"sdpOffer":"v=0","iceServers":[]}"#, #"{"closed":true,"state":"L3","generation":2}"#]
        for (operation, response) in zip(operations, responses) {
            let socket = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data(response.utf8))]))
            let client = scriptedMacClient(using: socket)
            #expect(client.supportsSimulatorRTC(capabilities: ["mobile:simulator-rtc"]))
            #expect(!client.supportsSimulatorRTC(capabilities: ["mobile:simulator-direct"]))
            switch operation {
            case "open":
                let result = try await client.openSimulatorRTC(simulatorID: "sim", preferredFPS: 120)
                #expect(result.generation == 1)
            case "answer": try await client.answerSimulatorRTC(simulatorID: "sim", generation: 1, sdpAnswer: "v=0")
            case "ice": try await client.sendSimulatorICE(simulatorID: "sim", generation: 1, candidate: candidate)
            case "poll":
                let result = try await client.pollSimulatorRTC(simulatorID: "sim", generation: 1, cursor: 5)
                #expect(result.candidates == [candidate])
                #expect(result.cursor == 7)
            case "restart":
                let result = try await client.restartSimulatorRTC(simulatorID: "sim", generation: 1)
                #expect(result.generation == 2)
            default: try await client.closeSimulatorRTC(simulatorID: "sim", generation: 2, fallbackToL3: true)
            }
            try #require(socket.sent.count == 1)
            let parts = String(decoding: socket.sent[0], as: UTF8.self).components(separatedBy: "\r\n\r\n")
            try #require(parts.count == 2)
            #expect(parts[0].hasPrefix("POST /v1/simulator/rtc/\(operation) HTTP/1.1\r\n"))
            #expect(parts[0].lowercased().contains("authorization: bearer token"))
            let body = try JSONDecoder().decode(JSONValue.self, from: Data(parts[1].utf8))
            #expect(body["simulatorID"] == "sim")
            #expect(body["requestId"] == .null)
            #expect(body["generation"] == (operation == "open" ? .null : operation == "close" ? 2 : 1))
            switch operation {
            case "open":
                #expect(body["preferredFPS"] == 120)
                #expect(body["preferredCodec"] == "h264")
            case "answer": #expect(body["sdpAnswer"] == "v=0")
            case "ice": #expect(body["candidate"]["ufrag"] == "abcd")
            case "poll": #expect(body["cursor"] == 5)
            case "close": #expect(body["fallbackToL3"] == true)
            default: break
            }
        }
    }

    @Test func rejectsStaleOrMisboundResponses() async {
        let stale = scriptedMacClient(using: TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data(offer.utf8))])))
        await #expect(throws: SimulatorRTCError.invalidBinding) {
            try await stale.restartSimulatorRTC(simulatorID: "sim", generation: 1)
        }
        let wrongID = scriptedMacClient(using: TestPinnedConnection(.scripted([scriptedHTTPResponse(body: Data(poll.utf8))])))
        await #expect(throws: SimulatorRTCError.invalidBinding) {
            try await wrongID.pollSimulatorRTC(simulatorID: "another", generation: 1, cursor: 0)
        }
    }

    @Test(arguments: [401, 403, 410])
    func simulatorHTTPStatusSurvivesEmptyResponse(status: Int) async {
        let client = scriptedMacClient(using: TestPinnedConnection(.scripted([scriptedHTTPResponse(status: status)])))
        do {
            _ = try await client.openSimulatorRTC(simulatorID: "sim")
            Issue.record("Expected terminal HTTP failure")
        } catch {
            #expect((error as? MacError)?.statusCode == status)
            #expect(SimulatorRTCError.isTerminal(error))
        }
    }

    @Test func malformedReceiptsCannotConfirmANewTransport() async {
        let falseClose = Data(#"{"generation":1,"state":"closed","closed":true}"#.utf8)
        let client = scriptedMacClient(using: TestPinnedConnection(.scripted([scriptedHTTPResponse(body: falseClose)])))
        await #expect(throws: SimulatorRTCError.sessionClosed) {
            try await client.closeSimulatorRTC(simulatorID: "sim", generation: 1, fallbackToL3: true)
        }
        let stale = Data(#"{"generation":1,"ok":true}"#.utf8)
        let staleClient = scriptedMacClient(using: TestPinnedConnection(.scripted([scriptedHTTPResponse(body: stale)])))
        await #expect(throws: SimulatorRTCError.invalidBinding) {
            try await staleClient.answerSimulatorRTC(simulatorID: "sim", generation: 2, sdpAnswer: "v=0")
        }
    }

    @Test func deniedMediaStreamIsTerminalForWebAndNativePlayers() async {
        let client = scriptedMacClient(using: TestPinnedConnection(.scripted([scriptedHTTPResponse(status: 403)])))
        do {
            _ = try await client.openSimulatorStream(simulatorID: "sim", preservingHTTPStatus: true)
            Issue.record("Forbidden stream was opened")
        } catch {
            #expect(SimulatorRTCError.isTerminal(error))
        }
    }
}

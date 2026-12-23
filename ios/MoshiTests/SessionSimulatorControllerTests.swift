import XCTest
import SwiftUI
import MoshiCore
@testable import Moshi

@MainActor final class SessionSimulatorControllerTests: XCTestCase {
    func testLayoutTransitions() {
        let simulator = SessionSimulatorController()
        XCTAssertEqual(simulator.layout, .off)
        XCTAssertFalse(simulator.isActive)

        simulator.activate(store: WorkspaceStore())
        XCTAssertEqual(simulator.layout, .expanded)
        XCTAssertTrue(simulator.isActive)

        simulator.setLayout(.pip)
        XCTAssertEqual(simulator.layout, .pip)
        simulator.setLayout(.stashed(.left))
        XCTAssertEqual(simulator.layout, .stashed(.left))
        simulator.restorePiP()
        XCTAssertEqual(simulator.layout, .pip)
        XCTAssertEqual(simulator.corner, .topLeft)
        simulator.setLayout(.split)
        XCTAssertEqual(simulator.layout, .split)
        simulator.stop()
        XCTAssertEqual(simulator.layout, .off)
        XCTAssertFalse(simulator.isActive)
    }

    func testPickingKeepsDistinctAnnotationsInTheSharedDraft() throws {
        let simulator = SessionSimulatorController()
        simulator.activate(store: WorkspaceStore())
        XCTAssertNil(simulator.queueSelection(at: CGPoint(x: 0.2, y: 0.3), deviceName: "iPhone"))

        simulator.togglePicking()
        let first = try XCTUnwrap(simulator.queueSelection(at: CGPoint(x: 0.2, y: 0.3), deviceName: "iPhone"))
        simulator.togglePicking()
        simulator.togglePicking()
        let second = try XCTUnwrap(simulator.queueSelection(at: CGPoint(x: 0.2, y: 0.3), deviceName: "iPhone"))
        simulator.setLayout(.pip)
        XCTAssertFalse(simulator.pickMode)
        XCTAssertEqual(simulator.queuedAnnotations, [first, second])
        XCTAssertFalse(simulator.isSubmitting)

        simulator.setLayout(.split)
        simulator.togglePicking()
        let third = try XCTUnwrap(simulator.queueSelection(at: CGPoint(x: 0.8, y: 0.9), deviceName: "iPhone"))
        XCTAssertEqual(simulator.queuedAnnotations, [first, second, third])
        simulator.removeAnnotation(second.id)
        XCTAssertEqual(simulator.queuedAnnotations, [first, third])
        XCTAssertEqual(third.label, "区域 3")
        simulator.stop()
    }

    func testStoppingDuringOpenClosesLateStreamOnOriginalMac() async throws {
        let store = try connectedStore()
        let client = try XCTUnwrap(store.macClient)
        let opening = expectation(description: "simulator open request")
        let closed = expectation(description: "late simulator ID closed")
        var releaseOpen: CheckedContinuation<Void, Never>?
        let simulator = SessionSimulatorController { requestClient, feature, input in
            XCTAssertTrue(requestClient === client)
            switch feature {
            case .simulatorList:
                return ["devices": [["id": "device-1", "name": "iPhone 16 Pro"]]]
            case .simulatorOpen:
                XCTAssertEqual(input["deviceID"].string, "device-1")
                await withCheckedContinuation { continuation in
                    releaseOpen = continuation
                    opening.fulfill()
                }
                XCTAssertFalse(Task.isCancelled)
                return ["simulatorID": "late-stream"]
            case .simulatorClose:
                XCTAssertEqual(input["simulatorID"].string, "late-stream")
                closed.fulfill()
                return [:]
            default:
                XCTFail("Unexpected simulator request \(feature)")
                return [:]
            }
        }

        simulator.activate(store: store)
        await fulfillment(of: [opening], timeout: 2)
        simulator.setLayout(.split)
        simulator.setLayout(.pip)
        simulator.setLayout(.stashed(.right))
        simulator.stop()
        releaseOpen?.resume()
        await fulfillment(of: [closed], timeout: 2)
        XCTAssertEqual(simulator.layout, .off)
        XCTAssertNil(simulator.url)
    }

    func testBusyAgentGetsOneQueuedMessageForAllSelections() async throws {
        let store = try connectedStore()
        let sessionID = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let agent = AgentSessionModel()
        try agent.transcript.apply(["available": true, "identity": "test-agent", "cursor": "0", "state": "working"])
        let simulator = SessionSimulatorController { _, _, _ in ["devices": []] }
        simulator.activate(store: store)
        simulator.togglePicking()
        simulator.queueSelection(at: CGPoint(x: 0.3, y: 0.1), deviceName: "iPhone")
        simulator.queueSelection(at: CGPoint(x: 0.7, y: 0.4), deviceName: "iPhone")
        var draft = "调整两处间距"
        let binding = Binding(get: { draft }, set: { draft = $0 })

        let sent = await simulator.submit(draft: binding, agent: agent, store: store, sessionID: sessionID)

        XCTAssertTrue(sent)
        let messages = try XCTUnwrap(agent.queue(store: store, sessionID: sessionID)?.messages)
        XCTAssertEqual(messages.count, 1)
        XCTAssertTrue(messages[0].text.hasPrefix("调整两处间距"))
        XCTAssertTrue(messages[0].text.contains("x=0.300, y=0.100"))
        XCTAssertTrue(messages[0].text.contains("x=0.700, y=0.400"))
        XCTAssertEqual(draft, "")
        XCTAssertTrue(simulator.queuedAnnotations.isEmpty)
        XCTAssertEqual(simulator.layout, .pip)
        simulator.stop()
    }

    func testPromptCombinesTextCoordinatesAndLatestSnapshot() {
        let first = SimulatorUIAnnotation(number: 1, deviceName: "iPhone 16 Pro", x: 0.125, y: 0.75)
        let second = SimulatorUIAnnotation(number: 3, deviceName: "iPhone 16 Pro", x: 1, y: 0.005)
        let result = SessionSimulatorController.prompt(text: "  调整间距  ", annotations: [first, second],
                                                       snapshot: (second, "'/tmp/annotated screen.jpg'"))
        XCTAssertEqual(result, """
        调整间距

        模拟器 UI 标注（坐标已归一化，原点在画面左上角）
        - 区域 1 · iPhone 16 Pro · x=0.125, y=0.750
        - 区域 3 · iPhone 16 Pro · x=1.000, y=0.005
        最新画面（区域 3）：'/tmp/annotated screen.jpg'
        """)
        XCTAssertTrue(SessionSimulatorController.prompt(text: " ", annotations: [first])
            .hasPrefix("请检查并优化以下模拟器 UI 区域。"))
        XCTAssertEqual(SessionSimulatorController.prompt(text: " /status ", annotations: []), " /status ")
    }

    func testAttachmentOnlyMessageCanSendAndQueuesTheQuotedPath() async throws {
        let store = try connectedStore()
        let sessionID = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let agent = AgentSessionModel()
        try agent.transcript.apply(["available": true, "identity": "test-agent", "cursor": "0", "state": "working"])
        let simulator = SessionSimulatorController()
        let quotedPath = "'/Users/dev/.moshi/uploads/a screenshot.png'"
        let message = SessionAttachmentParser.compose(draft: "", quotedPaths: [quotedPath])

        XCTAssertFalse(simulator.canSubmit("", agent: agent, store: store, sessionID: sessionID))
        XCTAssertTrue(simulator.canSubmit("", hasAttachments: true, agent: agent, store: store, sessionID: sessionID))
        let sent = await simulator.submit(message: message, agent: agent, store: store, sessionID: sessionID)

        XCTAssertTrue(sent)
        let queued = try XCTUnwrap(agent.queue(store: store, sessionID: sessionID)?.messages)
        XCTAssertEqual(queued.map(\.text), [quotedPath])
        let rendered = SessionAttachmentParser.parse(try XCTUnwrap(queued.first).text)
        XCTAssertEqual(rendered.cleanText, "")
        XCTAssertEqual(rendered.attachments.first?.fileName, "a screenshot.png")
    }

    func testMacChangeClearsAnnotationsAndAllowsImmediateReopenAcrossMacs() async throws {
        let store = try connectedStore(fingerprint: "mac-a")
        let firstClient = try XCTUnwrap(store.macClient)
        let listStarted = expectation(description: "first mac list started")
        let secondListDone = expectation(description: "second mac list completed")
        var holdFirstList: CheckedContinuation<Void, Never>?

        let simulator = SessionSimulatorController { requestClient, feature, _ in
            guard feature == .simulatorList else { return [:] }
            if requestClient === firstClient {
                await withCheckedContinuation { continuation in
                    holdFirstList = continuation
                    listStarted.fulfill()
                }
                return ["devices": []]
            } else {
                secondListDone.fulfill()
                return ["devices": []]
            }
        }

        simulator.activate(store: store)
        await fulfillment(of: [listStarted], timeout: 2)
        simulator.togglePicking()
        simulator.queueSelection(at: CGPoint(x: 0.4, y: 0.5), deviceName: "iPhone")
        XCTAssertEqual(simulator.queuedAnnotations.count, 1)

        // Switch paired Mac while the previous list RPC is stalled.
        let secondCredentials = try JSONDecoder().decode(PairedMac.self, from: Data(
            #"{ "baseURL": "https://127.0.0.1:2", "fingerprint": "mac-b", "token": "", "name": "Second Mac", "deviceID": "test-2" }"#.utf8))
        try store.connect(to: MacClient(credentials: secondCredentials), persistence: SimulatorTestPersistence())
        simulator.macChanged()
        XCTAssertTrue(simulator.queuedAnnotations.isEmpty)
        XCTAssertEqual(simulator.layout, .off)

        // Reopening on the new Mac must NOT block on the stalled RPC from the old Mac.
        simulator.activate(store: store)
        await fulfillment(of: [secondListDone], timeout: 2)
        holdFirstList?.resume()
        simulator.stop()
    }

    func testQueueSubmitFailureWhenDisconnectedPreservesDraftAndChips() async throws {
        let store = WorkspaceStore()
        let sessionID = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let agent = AgentSessionModel()
        try agent.transcript.apply(["available": true, "identity": "test-agent", "cursor": "0", "state": "working"])
        let simulator = SessionSimulatorController { _, _, _ in ["devices": []] }
        simulator.activate(store: store)
        simulator.togglePicking()
        simulator.queueSelection(at: CGPoint(x: 0.25, y: 0.5), deviceName: "iPhone")

        var draft = "保留草稿"
        let binding = Binding(get: { draft }, set: { draft = $0 })
        let sent = await simulator.submit(draft: binding, agent: agent, store: store, sessionID: sessionID)

        XCTAssertFalse(sent)
        XCTAssertEqual(draft, "保留草稿")
        XCTAssertEqual(simulator.queuedAnnotations.count, 1)
        simulator.stop()
    }

    private func connectedStore(fingerprint: String = "test") throws -> WorkspaceStore {
        let credentials = try JSONDecoder().decode(PairedMac.self, from: Data(
            #"{ "baseURL": "https://127.0.0.1:1", "fingerprint": "\#(fingerprint)", "token": "", "name": "Test Mac", "deviceID": "test" }"#.utf8))
        let store = WorkspaceStore()
        try store.connect(to: MacClient(credentials: credentials), persistence: SimulatorTestPersistence())
        return store
    }
}

private final class SimulatorTestPersistence: WorkspacePersistence {
    func load() throws -> WorkspaceDocument? { WorkspaceDocument(snapshot: PreviewData.workspace()) }
    func save(_ document: WorkspaceDocument) throws {}
}

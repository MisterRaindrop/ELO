import XCTest
import SwiftUI
import Observation
@testable import MoshiCore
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
        let store = try await connectedStore()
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
        let store = try await connectedStore()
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
        let store = try await connectedStore()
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
        let store = try await connectedStore(fingerprint: "mac-a")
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
        try await store.connect(to: MacClient(credentials: secondCredentials), persistence: SimulatorTestPersistence())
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

    func testAgentQueueStopsWhenReceiptCannotBeSavedOrTranscriptChanges() async throws {
        let disk = SimulatorTestPersistence()
        let store = try await connectedStore(persistence: disk)
        let id = try XCTUnwrap(store.snapshot.sessions.first?.id)
        let agent = AgentSessionModel()
        try agent.transcript.apply(["available": true, "identity": "first", "cursor": "live", "state": "idle"])
        let target = try XCTUnwrap(agent.scope(store: store, sessionID: id))
        let committed = await agent.enqueue("original", in: target, store: store)
        XCTAssertTrue(committed)
        await disk.setFailWrites(true)
        await agent.deliverQueued(store: store, sessionID: id)
        let paused = try XCTUnwrap(agent.queue(store: store, sessionID: id)?.messages.first)
        XCTAssertNotNil(store.persistenceError)
        XCTAssertNotNil(agent.queueError)
        XCTAssertNil(paused.failure, "A failed reservation must leave the last committed item untouched")
        XCTAssertNil(agent.error)
        XCTAssertNil(agent.inFlightID)

        await disk.setFailWrites(false)
        try agent.transcript.apply(["available": true, "identity": "restart", "cursor": "new", "state": "idle"])
        await agent.deliverQueued(store: store, sessionID: id)
        let stopped = try XCTUnwrap(agent.queue(store: store, sessionID: id)?.messages.first)
        XCTAssertTrue(stopped.failure?.contains("已暂停") == true)
        XCTAssertEqual(stopped.scope, target)
        XCTAssertEqual(stopped.text, "original")
        XCTAssertNil(agent.error)
    }

    private func connectedStore(fingerprint: String = "test",
                                persistence: SimulatorTestPersistence = SimulatorTestPersistence()) async throws -> WorkspaceStore {
        let credentials = try JSONDecoder().decode(PairedMac.self, from: Data(
            #"{ "baseURL": "https://127.0.0.1:1", "fingerprint": "\#(fingerprint)", "token": "", "name": "Test Mac", "deviceID": "test" }"#.utf8))
        let store = WorkspaceStore()
        try await store.connect(to: MacClient(credentials: credentials), persistence: persistence)
        return store
    }
}

private actor SimulatorTestPersistence: WorkspacePersistence {
    var failWrites: Bool
    func setFailWrites(_ value: Bool) { failWrites = value }
    init(failWrites: Bool = false) { self.failWrites = failWrites }
    func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { WorkspaceDocument(snapshot: PreviewData.workspace()) }
    private(set) var stored: WorkspaceDocument?
    private var pause = false
    private let arrived = AsyncStream<Void>.makeStream()
    private let release = AsyncStream<Void>.makeStream()

    func pauseNextSave() { pause = true }
    func waitForPause() async { for await _ in arrived.stream { break } }
    func resume() { release.continuation.finish() }

    func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) async throws {
        if pause {
            pause = false
            arrived.continuation.yield()
            for await _ in release.stream {}
        }
        if failWrites { throw CocoaError(.fileWriteOutOfSpace) }
        stored = document
    }
}

extension SessionSimulatorControllerTests {
    private static let macWindow: JSONValue = [
        "id": "win:101", "kind": "macos", "platform": "macos", "name": "ELO — Workspace",
        "appName": "ELO", "windowTitle": "Workspace", "bundleID": "com.misterraindrop.moshihub",
        "width": 1280, "height": 720, "supportsCDP": true
    ]

    private static let inspection: JSONValue = [
        "kind": "macos", "appName": "ELO", "windowTitle": "Workspace", "bundleID": "com.misterraindrop.moshihub",
        "windowWidth": 1280, "windowHeight": 720, "x": .number(0.4), "y": .number(0.2),
        "ax": [
            "role": "AXButton", "title": "保存", "identifier": "saveButton",
            "path": ["AXWindow", "AXToolbar", "AXButton"],
            "pixelFrame": ["x": 480, "y": 128, "width": 64, "height": 32]
        ],
        "cdp": [
            "tagName": "button", "selector": "#save", "text": "保存",
            "styles": ["padding": "8px", "fontSize": "14px", "color": "rgb(1, 2, 3)"]
        ]
    ]

    func testLiveScreenPermissionsRespectDenialsAndDefaultMissingFlagsForOlderHosts() {
        let noInput = LiveScreenPermissions(screenRecording: true, accessibility: false)
        let noVideo = LiveScreenPermissions(screenRecording: false, accessibility: true)
        XCTAssertEqual(LiveScreenPermissions.parse(["permissions": ["screenRecording": true, "accessibility": false]]), noInput)
        XCTAssertEqual(LiveScreenPermissions.parse(["permissions": ["screenRecording": false, "accessibility": true]]), noVideo)
        XCTAssertEqual(LiveScreenPermissions.parse(["permissions": ["accessibility": false]]), noInput)
        XCTAssertEqual(LiveScreenPermissions.parse(["permissions": ["screenRecording": false]]), noVideo)
        XCTAssertEqual(LiveScreenPermissions.parse(["devices": []]), .unknown)
    }

    func testLiveScreenInspectionParsesAccessibilityAndComputedStylesForThePrompt() throws {
        let inspection = try XCTUnwrap(LiveScreenInspection.parse(Self.inspection))
        XCTAssertEqual(inspection.axRole, "AXButton")
        XCTAssertEqual(inspection.axTitle, "保存")
        XCTAssertEqual(inspection.axIdentifier, "saveButton")
        XCTAssertEqual(inspection.axPath, ["AXWindow", "AXToolbar", "AXButton"])
        XCTAssertEqual(inspection.cdpSelector, "#save")
        XCTAssertEqual(inspection.cdpStyles, ["fontSize": "14px", "color": "rgb(1, 2, 3)", "padding": "8px"])
        XCTAssertEqual(inspection.promptDetailLines(), [
            "应用 ELO · com.misterraindrop.moshihub · Workspace · 1280×720",
            "AX AXButton · 保存 · identifier=saveButton · 64×32 px (x=480, y=128)",
            "AX 路径 AXWindow › AXToolbar › AXButton",
            "CDP 选择器 #save",
            "CSS fontSize=14px · color=rgb(1, 2, 3) · padding=8px"
        ])
        XCTAssertNil(LiveScreenInspection.parse(["unsupported": true, "ax": ["role": "AXButton"]]))
    }

    func testLiveScreenCatalogOffersBootedSimulatorsAndMacWindowsTogether() async throws {
        let store = try await connectedStore()
        let simulator = SessionSimulatorController { _, feature, _ in
            XCTAssertEqual(feature, .simulatorList)
            return [
                "permissions": ["screenRecording": true, "accessibility": false],
                "devices": [
                    ["id": "device-1", "kind": "ios-simulator", "name": "iPhone", "state": "booted"],
                    ["id": "device-2", "name": "iPad", "state": "Shutdown"],
                    Self.macWindow
                ]
            ]
        }
        defer { simulator.stop() }
        simulator.activate(store: store)
        await waitForLiveScreenConnection(simulator)

        guard case let .choose(devices) = simulator.connection else {
            return XCTFail("Expected a choice of screens, got \(simulator.connection)")
        }
        XCTAssertEqual(devices.count, 2)
        XCTAssertTrue(devices.contains(.init(id: "device-1", name: "iPhone", kind: .iosSimulator)))
        let window = try XCTUnwrap(devices.first { $0.id == "win:101" })
        XCTAssertEqual(window, .init(id: "win:101", name: "ELO — Workspace", kind: .macWindow,
                                     appName: "ELO", windowTitle: "Workspace", bundleID: "com.misterraindrop.moshihub",
                                     width: 1280, height: 720, supportsCDP: true))
        XCTAssertTrue(simulator.permissions.screenRecording)
        XCTAssertFalse(simulator.permissions.accessibility)
    }

    func testMacWindowStreamUsesWindowAspectAndSendsScopedDesktopInputs() async throws {
        let store = try await connectedStore()
        let received = expectation(description: "desktop inputs delivered")
        received.expectedFulfillmentCount = 2
        var inputs: [JSONValue] = []
        let simulator = await streamingMacWindow(store: store) { feature, input in
            XCTAssertEqual(feature, .simulatorInput)
            inputs.append(input)
            received.fulfill()
            return ["ok": true]
        }
        defer { simulator.stop() }
        XCTAssertTrue(simulator.isMacWindow)
        XCTAssertEqual(simulator.screenAspect, 1280.0 / 720.0, accuracy: 0.0001)

        simulator.sendDesktopInput(["type": "scroll", "x": .number(0.5), "y": .number(0.5), "dx": 0, "dy": -120])
        simulator.sendDesktopInput(["type": "text", "text": "保存更改"])
        await fulfillment(of: [received], timeout: 2)
        XCTAssertEqual(inputs.map { $0["simulatorID"].string }, ["window-stream", "window-stream"])
        let requestIDs = inputs.compactMap { $0["requestId"].string.flatMap(UUID.init(uuidString:)) }
        XCTAssertEqual(Set(requestIDs).count, 2)
        XCTAssertEqual(inputs.map { $0["type"].string }, ["scroll", "text"])
        let scroll = try XCTUnwrap(inputs.first)
        XCTAssertEqual(scroll["x"].number, 0.5)
        XCTAssertEqual(scroll["y"].number, 0.5)
        XCTAssertEqual(scroll["dx"].number, 0)
        XCTAssertEqual(scroll["dy"].number, -120)
        XCTAssertEqual(inputs.last?["text"].string, "保存更改")
    }

    func testPickingMacWindowAttachesInspectionToTheQueuedAnnotationAndPrompt() async throws {
        let store = try await connectedStore()
        var inspections: [JSONValue] = []
        let simulator = await streamingMacWindow(store: store) { feature, input in
            XCTAssertEqual(feature, .simulatorInspect)
            inspections.append(input)
            return Self.inspection
        }
        defer { simulator.stop() }
        simulator.togglePicking()
        let annotation = try XCTUnwrap(simulator.queueSelection(at: CGPoint(x: 0.4, y: 0.2), deviceName: "ELO — Workspace"))
        let inspected = expectation(description: "inspection attached to the queued region")
        withObservationTracking {
            _ = simulator.queuedAnnotations
        } onChange: { inspected.fulfill() }
        await fulfillment(of: [inspected], timeout: 2)

        XCTAssertEqual(inspections, [["simulatorID": "window-stream", "x": .number(0.4), "y": .number(0.2)]])
        let queued = try XCTUnwrap(simulator.queuedAnnotations.first)
        XCTAssertEqual(queued.id, annotation.id)
        XCTAssertEqual(queued.kind, .macWindow)
        let inspection = try XCTUnwrap(queued.inspection)
        XCTAssertEqual(inspection.axIdentifier, "saveButton")
        XCTAssertEqual(inspection.cdpSelector, "#save")
        let prompt = SessionSimulatorController.prompt(text: "  调整按钮  ", annotations: simulator.queuedAnnotations,
                                                       snapshot: (queued, "'/tmp/window.jpg'"))
        XCTAssertTrue(prompt.hasPrefix("调整按钮\n\nMac 窗口 UI 标注（坐标已归一化，原点在窗口左上角）"))
        XCTAssertTrue(prompt.contains("- 区域 1 · ELO — Workspace · x=0.400, y=0.200"))
        XCTAssertTrue(prompt.contains("  AX AXButton · 保存 · identifier=saveButton"))
        XCTAssertTrue(prompt.contains("  AX 路径 AXWindow › AXToolbar › AXButton"))
        XCTAssertTrue(prompt.contains("  CDP 选择器 #save"))
        XCTAssertTrue(prompt.contains("  CSS fontSize=14px · color=rgb(1, 2, 3) · padding=8px"))
        XCTAssertTrue(prompt.hasSuffix("最新画面（区域 1）：'/tmp/window.jpg'"))
    }

    private func streamingMacWindow(store: WorkspaceStore, handle: @escaping @MainActor (MobileFeature, JSONValue) -> JSONValue)
        async -> SessionSimulatorController {
        // Use the local direct bridge so opening a stream needs no preview lease on a real Mac.
        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: store.snapshot, name: "Test Mac", version: "test", protocol: 1,
                                capabilities: ["mobile:simulator-direct", "mobile:mac-window-direct"])
        })
        let simulator = SessionSimulatorController { client, feature, input in
            XCTAssertTrue(client === store.macClient)
            switch feature {
            case .simulatorList:
                return ["devices": [Self.macWindow]]
            case .simulatorOpen:
                XCTAssertEqual(input["deviceID"].string, "win:101")
                return ["simulatorID": "window-stream", "kind": "macos"]
            case .simulatorClose:
                XCTAssertEqual(input["simulatorID"].string, "window-stream")
                return [:]
            default:
                return handle(feature, input)
            }
        }
        simulator.activate(store: store)
        await waitForLiveScreenConnection(simulator)
        guard case .streaming = simulator.connection else {
            XCTFail("Expected an open Mac window, got \(simulator.connection)")
            return simulator
        }
        return simulator
    }

    private func waitForLiveScreenConnection(_ simulator: SessionSimulatorController) async {
        guard simulator.connection == .loading else { return }
        let connected = expectation(description: "Live Screen finished loading")
        withObservationTracking {
            _ = simulator.connection
        } onChange: { connected.fulfill() }
        await fulfillment(of: [connected], timeout: 2)
    }
}

extension SessionSimulatorControllerTests {
    func testFailedEnqueueAndWithdrawalNeverPublishOrDiscardInput() async throws {
        let disk = SimulatorTestPersistence(failWrites: true)
        let store = try await connectedStore(persistence: disk)
        let id = try XCTUnwrap(store.sessions.first?.id)
        let agent = AgentSessionModel()
        try agent.transcript.apply(["available": true, "identity": "a", "cursor": "live", "state": "working"])
        let simulator = SessionSimulatorController { _, _, _ in ["devices": []] }
        defer { simulator.stop() }
        simulator.activate(store: store)
        simulator.togglePicking()
        simulator.queueSelection(at: CGPoint(x: 0.3, y: 0.4), deviceName: "phone")
        var text = "preserve"
        let draft = Binding(get: { text }, set: { text = $0 })
        let rejected = await simulator.submit(draft: draft, agent: agent, store: store, sessionID: id)
        XCTAssertFalse(rejected)
        XCTAssertEqual(text, "preserve")
        XCTAssertEqual(simulator.queuedAnnotations.count, 1)
        XCTAssertNil(agent.queue(store: store, sessionID: id))
        await disk.setFailWrites(false)
        let accepted = await simulator.submit(draft: draft, agent: agent, store: store, sessionID: id)
        XCTAssertTrue(accepted)
        XCTAssertEqual(text, "")
        let queued = try XCTUnwrap(agent.queue(store: store, sessionID: id)?.messages.first)
        await disk.setFailWrites(true)
        let revoked = await agent.updateQueue(store: store, sessionID: id) { $0.remove(queued.id) }
        XCTAssertFalse(revoked)
        XCTAssertEqual(agent.queue(store: store, sessionID: id)?.messages.first, queued)
        XCTAssertNotNil(agent.queueError)
    }

    func testCancelledPreflightRestoresQueuedHeadBeforeAnyRequest() async throws {
        let disk = SimulatorTestPersistence()
        let store = try await connectedStore(persistence: disk)
        let id = try XCTUnwrap(store.sessions.first?.id)
        let agent = AgentSessionModel()
        try agent.transcript.apply(["available": true, "identity": "a", "cursor": "live", "state": "idle"])
        let scope = try XCTUnwrap(agent.scope(store: store, sessionID: id))
        let accepted = await agent.enqueue("first", in: scope, store: store)
        XCTAssertTrue(accepted)
        await disk.pauseNextSave()
        let attempt = Task { await agent.deliverQueued(store: store, sessionID: id) }
        await disk.waitForPause()
        XCTAssertNotNil(agent.inFlightID)
        attempt.cancel()
        await disk.resume()
        await attempt.value
        XCTAssertNil(agent.inFlightID)
        XCTAssertNil(agent.error)
        let queued = await disk.stored?.preferences.agentMessageQueues?[scope.session.storageKey]?.messages
        XCTAssertEqual(queued?.first?.text, "first")
        XCTAssertNil(queued?.first?.failure)
    }

    func testMoveToDraftPausesDurablyOnWriteFailureThenCompletesOnce() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let disk = SimulatorTestPersistence()
        let store = try await connectedStore(persistence: disk)
        let id = try XCTUnwrap(store.sessions.first?.id)
        let agent = AgentSessionModel()
        try agent.transcript.apply(["available": true, "identity": "a", "cursor": "live", "state": "working"])
        let scope = try XCTUnwrap(agent.scope(store: store, sessionID: id))
        let accepted = await agent.enqueue("queued", in: scope, store: store)
        XCTAssertTrue(accepted)
        let queued = try XCTUnwrap(agent.queue(store: store, sessionID: id)?.messages.first)
        try Data([0]).write(to: root)
        let url = root.appending(path: "drafts.json")
        let pool = SessionScratch.Pool(drafts: DraftPersistenceHelper(fileURL: url))
        let failed = await agent.moveToDraft(queued, in: scope, scratch: pool.session(scope), store: store)
        XCTAssertFalse(failed)
        let paused = try XCTUnwrap(agent.queue(store: store, sessionID: id)?.messages.first)
        XCTAssertNotNil(paused.failure)
        try FileManager.default.removeItem(at: root)
        let fresh = SessionScratch.Pool(drafts: DraftPersistenceHelper(fileURL: url))
        let scratch = fresh.session(scope)
        scratch.chatDraft = "original"
        let result = await agent.moveToDraft(paused, in: scope, scratch: scratch, store: store)
        XCTAssertTrue(result)
        let latest = await DraftPersistenceHelper(fileURL: url).load(for: .scoped(.chat, scope))
        XCTAssertEqual(latest, "original\n\nqueued")
        let removed = await disk.stored?.preferences.agentMessageQueues
        XCTAssertNil(removed)
    }
}

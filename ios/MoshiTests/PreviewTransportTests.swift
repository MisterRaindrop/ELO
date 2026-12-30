import XCTest
import WebKit
import SwiftUI
import Network
@testable import MoshiCore
@testable import Moshi

@MainActor final class PreviewTransportTests: XCTestCase {
    private func waitFor(_ check: () async throws -> Bool) async throws {
        for _ in 0..<100 {
            if (try? await check()) == true { return }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTFail("Preview did not reach the expected real rendered state")
        throw NSError(domain: "PreviewTestTimeout", code: 1)
    }
    private func webView(in view: UIView) -> WKWebView? {
        if let web = view as? WKWebView { return web }
        return view.subviews.lazy.compactMap { self.webView(in: $0) }.first
    }

    func testDirectSimulatorWebKitFallsBackAndKeepsGesturesOrderedAfterInputFailure() async throws {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 64)).image { context in
            context.fill(CGRect(x: 0, y: 0, width: 32, height: 64))
        }
        let hub = DirectSimulatorFixture(jpeg: try XCTUnwrap(image.jpegData(compressionQuality: 1)), failFirstInput: true)
        let bridge = HostPreviewBridge()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        defer { bridge.stop(); window.isHidden = true }
        try await bridge.startDirectSimulator(client: hub.client(), simulatorID: "fixture-simulator")
        window.rootViewController = UIHostingController(rootView: LocalPreviewWebView(url: try XCTUnwrap(bridge.url), cookie: bridge.cookieValue))
        window.makeKeyAndVisible()
        try await waitFor {
            guard let web = self.webView(in: window) else { return false }
            return try await web.evaluateJavaScript("document.querySelector('img')?.naturalWidth > 0") as? Bool == true
        }
        let web = try XCTUnwrap(webView(in: window))
        _ = try await web.evaluateJavaScript("""
            (() => {
              const img = document.querySelector('img');
              img.setPointerCapture = () => {};
              window.simulateTouch = (type, x) => img['onpointer' + type]({
                isPrimary:true, button:0, pointerId:1, clientX:x, clientY:20, preventDefault() {}
              });
              simulateTouch('down', 20);
              simulateTouch('up', 20);
              return true;
            })()
            """)
        try await waitFor {
            try await web.evaluateJavaScript("document.querySelector('#state').textContent.includes('操作未送达')") as? Bool == true
        }
        _ = try await web.evaluateJavaScript("""
            simulateTouch('down', 20); simulateTouch('move', 40); simulateTouch('up', 40); true;
            """)
        try await waitFor { hub.inputs.count == 4 }
        XCTAssertEqual(hub.inputs.compactMap { $0["type"].string }, ["tap", "begin", "move", "end"])
        XCTAssertTrue(hub.inputs.allSatisfy { $0["simulatorID"].string == "fixture-simulator" })
        let ids = hub.inputs.compactMap { $0["requestId"].string.flatMap(UUID.init(uuidString:)) }
        XCTAssertEqual(Set(ids).count, 4)
        XCTAssertEqual(hub.inputs.map { $0["inputSeq"].number }, [1, 2, 3, 4])
        XCTAssertEqual(Set(hub.inputs.compactMap { $0["opId"].string }).count, 4)
        XCTAssertEqual(Set(hub.inputs.dropFirst().compactMap { $0["gestureId"].string }).count, 1)
    }

    // AVC configuration and one 32×64 keyframe using the Hub's 16-byte envelope.
    private let sample = "AAAAJwAAAAEAAAAgAAAAQAFCwAr/4QAXZ0LACtkImwEQAAADABAAAAMDKPEiZIABAAVoy4PLIAAAAB0AAAACAAAAIAAAAEAAAAAZZYiEBLxGKAAKi8cAASjY4AAvrSddddddeA=="

    func testRevocationClearsTheNativeFrameAndRejectsFurtherInput() async throws {
        let hub = DirectSimulatorFixture(avc: try XCTUnwrap(Data(base64Encoded: sample)))
        let player = NativeSimulatorPlayer(client: hub.client(), simulatorID: "fixture-simulator", isDesktopMode: true)
        defer { player.stop() }
        player.start()
        try await waitFor { player.hasFrame }
        XCTAssertFalse(player.displayLayer.isHidden)
        player.transport.failed(RelaySessionError.revoked)
        XCTAssertEqual(player.transport.state, .closed)
        XCTAssertTrue(player.displayLayer.isHidden)
        XCTAssertNil(player.displayLayer.controlTimebase)
        XCTAssertFalse(player.hasFrame)
        XCTAssertNil(player.captureCurrentFrameImage())
        XCTAssertFalse(player.hasActivePiP)
        XCTAssertFalse(player.isPiPPossible)
        XCTAssertFalse(player.hasPendingPiPStart)
        XCTAssertFalse(player.sendInput(["type": "tap", "x": 0, "y": 1]))
        player.start()
        XCTAssertEqual(player.transport.state, .closed)
    }

    func testDirectSimulatorWebKitDecodesAChunkedAVCFrame() async throws {
        let hub = DirectSimulatorFixture(avc: try XCTUnwrap(Data(base64Encoded: sample)))
        let bridge = HostPreviewBridge()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        defer { bridge.stop(); window.isHidden = true }
        try await bridge.startDirectSimulator(client: hub.client(), simulatorID: "fixture-simulator")
        window.rootViewController = UIHostingController(rootView: LocalPreviewWebView(url: try XCTUnwrap(bridge.url), cookie: bridge.cookieValue))
        window.makeKeyAndVisible()
        try await waitFor {
            guard let web = self.webView(in: window) else { return false }
            return try await web.evaluateJavaScript("""
                (() => { const canvas = document.querySelector('canvas');
                  return !!canvas && !canvas.hidden && canvas.width === 32 && canvas.height === 64;
                })()
                """) as? Bool == true
        }
    }

    func testDirectSimulatorValidatesOriginAndServesMultipleInputsOnOneSocket() async throws {
        let hub = DirectSimulatorFixture()
        let bridge = HostPreviewBridge()
        defer { bridge.stop() }
        try await bridge.startDirectSimulator(client: hub.client(), simulatorID: "fixture-simulator")
        let port = try XCTUnwrap(bridge.url?.port)
        func input(origin: String, value: String, close: Bool = false) -> String {
            "POST /input HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nOrigin: \(origin)\r\n" +
            "Cookie: MoshiPreview=\(bridge.cookieValue)\r\nContent-Type: application/json\r\n" +
            "Content-Length: \(value.utf8.count)\r\nConnection: \(close ? "close" : "keep-alive")\r\n\r\n\(value)"
        }
        func exchange(_ request: String) async throws -> String {
            let endpoint = try XCTUnwrap(NWEndpoint.Port(rawValue: UInt16(port)))
            let connection = NWConnection(host: "127.0.0.1", port: endpoint, using: .tcp)
            connection.start(queue: DispatchQueue(label: "app.moshi.direct-preview-test"))
            defer { connection.cancel() }
            try await PreviewSocket.send(Data(request.utf8), to: connection)
            var response = Data()
            while let data = try await PreviewSocket.receive(connection) { response.append(data) }
            return String(decoding: response, as: UTF8.self)
        }
        let value = #"{"type":"tap","x":0.5,"y":0.5}"#
        let forbidden = try await exchange(input(origin: "http://example.test", value: value))
        XCTAssertTrue(forbidden.hasPrefix("HTTP/1.1 403 Forbidden"))
        XCTAssertTrue(hub.inputs.isEmpty)
        let origin = "http://127.0.0.1:\(port)"
        let responses = try await exchange(input(origin: origin, value: value) + input(origin: origin, value: value, close: true))
        XCTAssertTrue(responses.hasPrefix("HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\n"))
        XCTAssertTrue(responses.contains("\r\n\r\nHTTP/1.1 204 No Content\r\nConnection: close\r\n"))
        XCTAssertEqual(hub.inputs.count, 2)
    }

    func testPairedWebAndSimulatorPreview() async throws {
        guard let path = Bundle(for: Self.self).url(forResource: "CapabilitiesFixture", withExtension: "json") else {
            throw XCTSkip("Requires isolated capability gateway")
        }
        let fixture = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: path))
        let invitation = try PairingInvitation(try XCTUnwrap(fixture["invitation"].string))
        let client = try await MacClient.pair(invitation, deviceName: "isolated preview test")
        let bridge = HostPreviewBridge()
        guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene else { throw XCTSkip("No test scene") }
        let window = UIWindow(windowScene: scene)
        defer { bridge.stop(); window.isHidden = true }
        try await bridge.start(client: client, hostID: "h", port: Int(try XCTUnwrap(fixture["webPort"].number)))
        window.rootViewController = UIHostingController(rootView: LocalPreviewWebView(url: try XCTUnwrap(bridge.url), cookie: bridge.cookieValue))
        window.makeKeyAndVisible()
        try await waitFor { self.webView(in: window)?.url != nil }
        let web = try XCTUnwrap(webView(in: window))
        try await waitFor { try await web.evaluateJavaScript("document.body.innerText") as? String == "fetch=通过;socket=通过" }
        let webShot = XCTAttachment(image: try await web.takeSnapshot(configuration: nil))
        webShot.name = "real-paired-web-preview"; webShot.lifetime = .keepAlways; add(webShot)
        bridge.stop()
        let simulator = try await client.mobileFeature(.simulatorOpen, input: ["deviceID": fixture["deviceID"], "requestId": .string(UUID().uuidString)])
        defer {
            Task { _ = try? await client.mobileFeature(.simulatorClose, input: ["simulatorID": simulator["simulatorID"]]) }
        }
        try await bridge.start(client: client, hostID: "h", port: Int(try XCTUnwrap(simulator["port"].number)),
                               initialPath: try XCTUnwrap(simulator["path"].string))
        window.rootViewController = UIHostingController(rootView: LocalPreviewWebView(url: try XCTUnwrap(bridge.url), cookie: bridge.cookieValue))
        try await waitFor { self.webView(in: window)?.url != nil }
        let video = try XCTUnwrap(webView(in: window))
        try await waitFor { try await video.evaluateJavaScript("document.querySelector('#state')?.textContent") as? String == "实时画面 · H.264" }
        let dimensions = try await video.evaluateJavaScript("[document.querySelector('canvas').width,document.querySelector('canvas').height]") as? [Int]
        XCTAssertGreaterThan(dimensions?.first ?? 0, 200)
        _ = try await video.evaluateJavaScript("send({type:'begin',x:0.5,y:0.5}); 'sent'")
        try await Task.sleep(for: .milliseconds(80))
        _ = try await video.evaluateJavaScript("send({type:'end',x:0.5,y:0.5}); 'sent'")
        let touchURL = try XCTUnwrap(URL(string: "http://127.0.0.1:\(Int(try XCTUnwrap(fixture["webPort"].number)))/touch-count"))
        try await waitFor {
            let (data, _) = try await URLSession.shared.data(from: touchURL)
            return String(data: data, encoding: .utf8) == "1"
        }
        let touchedShot = XCTAttachment(image: try await video.takeSnapshot(configuration: nil))
        touchedShot.name = "real-simulator-touch-confirmed"; touchedShot.lifetime = .keepAlways; add(touchedShot)
        _ = try await video.evaluateJavaScript("document.querySelector('#home').click(); 'clicked'")
        try await Task.sleep(for: .milliseconds(500))
        let simulatorShot = XCTAttachment(image: try await video.takeSnapshot(configuration: nil))
        simulatorShot.name = "real-h264-simulator-preview"; simulatorShot.lifetime = .keepAlways; add(simulatorShot)
        XCTAssertNil(bridge.error)
    }
}

private final class DirectSimulatorFixture: @unchecked Sendable {
    private let jpeg: Data
    private let avc: Data?
    private let failFirstInput: Bool
    private let lock = NSLock()
    private var events: [JSONValue] = []
    var inputs: [JSONValue] { lock.withLock { events } }

    init(jpeg: Data = Data(), avc: Data? = nil, failFirstInput: Bool = false) {
        self.jpeg = jpeg
        self.avc = avc
        self.failFirstInput = failFirstInput
    }

    func client() -> MacClient {
        let url = URL(string: "https://127.0.0.1:1")!
        let pin = String(repeating: "a", count: 64)
        let credentials = PairedMac(baseURL: url, fingerprint: pin, token: "fixture", name: "Fixture", deviceID: "phone")
        let transport = PinnedHTTPTransport(origin: url, fingerprint: pin, pool: PinnedConnectionPool(),
                                            makeConnection: { _, _, _ in FixtureConnection(reply: self.reply) })
        return MacClient(credentials: credentials, transport: transport)
    }

    private func reply(_ request: Data) -> Data {
        let text = String(decoding: request, as: UTF8.self)
        if text.hasPrefix("POST /v1/simulator/input "), let end = request.range(of: Data("\r\n\r\n".utf8)),
           let event = try? JSONDecoder().decode(JSONValue.self, from: request[end.upperBound...]) {
            let count = lock.withLock { events.append(event); return events.count }
            let status = count == 1 && failFirstInput ? "503 Service Unavailable" : "204 No Content"
            return Data("HTTP/1.1 \(status)\r\nContent-Length: 0\r\n\r\n".utf8)
        }
        if let avc, text.hasPrefix("GET "), text.contains("codec=h264 HTTP/1.1") {
            var response = Data("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n".utf8)
            for part in [avc.prefix(7), avc.dropFirst(7)] {
                response.append(Data("\(String(part.count, radix: 16))\r\n".utf8))
                response.append(part)
                response.append(Data("\r\n".utf8))
            }
            return response
        }
        if text.hasPrefix("GET "), text.contains("codec=mjpeg HTTP/1.1") {
            var body = Data("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: \(jpeg.count)\r\n\r\n".utf8)
            body.append(jpeg)
            body.append(Data("\r\n--frame--\r\n".utf8))
            var response = Data(("HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\n" +
                                 "Content-Length: \(body.count)\r\n\r\n").utf8)
            response.append(body)
            return response
        }
        return Data("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n".utf8)
    }
}

// The production request driver invokes these methods on its serial queue.
final class FixtureConnection: PinnedConnection, @unchecked Sendable {
    private let reply: @Sendable (Data) -> Data
    private var response: Data?
    var stateUpdateHandler: (@Sendable (NWConnection.State) -> Void)?
    var unsatisfiedReason: NWPath.UnsatisfiedReason? { nil }

    init(reply: @escaping @Sendable (Data) -> Data) { self.reply = reply }
    func start(queue: DispatchQueue) { stateUpdateHandler?(.ready) }
    func send(_ data: Data, completion: @escaping @Sendable (NWError?) -> Void) {
        response = reply(data)
        completion(nil)
    }
    func receive(completion: @escaping @Sendable (Data?, Bool, NWError?) -> Void) {
        guard let response else { return }
        self.response = nil
        completion(response, false, nil)
    }
    func cancel() {}
}

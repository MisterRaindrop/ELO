import CryptoKit
import Network
import Security
import XCTest

@MainActor final class W10FluidityAndOfflinePerfUITests: XCTestCase {
    func testOpenAndSwitchLongConversationsAtBottom() throws {
        let app = launchMoshi()
        app.tabBars.buttons["Bot"].tap()
        let chats = [("code", "Aurora 验证正在等待你的批准。"), ("product", "iOS 配对流程还有 1 个问题待确认。")]
        for (id, _) in chats {
            app.buttons["bot.\(id)"].tap()
            let draft = app.element("chatDraft")
            draft.tap()
            let history = (1...8).map { "entry \($0)" + String(repeating: "\nline", count: 2 + $0 % 4) }
            for text in history + ["latest \(id)"] {
                draft.typeText(text)
                app.buttons["保存预览消息"].tap()
            }
            XCTAssertTrue(app.staticTexts["latest \(id)"].appears(within: 5))
            app.navigationBars.buttons.firstMatch.tap()
        }
        app.terminate()
        let restored = launchMoshi([])
        for (id, first) in chats {
            restored.buttons["bot.\(id)"].tap()
            // A wait for the last bubble would hide a jump. Use one accessibility
            // snapshot for the first observable positions of both ends and the composer.
            let snapshot = try restored.snapshot()
            screenshot("initial-\(id)")
            let draft = try XCTUnwrap(snapshot.find { $0.identifier == "chatDraft" })
            let tail = try XCTUnwrap(snapshot.find { $0.elementType == .staticText && $0.label == "latest \(id)" })
            let top = snapshot.find { $0.elementType == .staticText && $0.label == first }
            let bar = try XCTUnwrap(snapshot.find { $0.elementType == .navigationBar })
            XCTAssertFalse(tail.frame.isEmpty)
            XCTAssertGreaterThan(tail.frame.minY, bar.frame.maxY)
            XCTAssertLessThanOrEqual(tail.frame.maxY, draft.frame.minY)
            XCTAssertLessThan(draft.frame.minY - tail.frame.maxY, 100)
            if let top { XCTAssertLessThanOrEqual(top.frame.maxY, bar.frame.maxY) }
            restored.navigationBars.buttons.firstMatch.tap()
        }
    }

    func testLongListScrolling() {
        let app = launchMoshi()
        app.tabBars.buttons["System"].tap()
        let row = app.buttons["system.connection"]
        XCTAssertTrue(row.appears(within: 5))
        let list = app.collectionViews.firstMatch
        XCTAssertTrue(list.exists)
        list.swipeUp(velocity: .fast)
        XCTAssertFalse(row.isHittable, "The first row must leave the viewport")
        list.swipeDown(velocity: .fast)
        XCTAssertTrue(row.isHittable)
        measureScroll(list, in: app)
    }

    func testTerminalScrolling() {
        let app = launchMoshi()
        app.openPreviewTerminal()
        let input = app.textFields["terminalInput"]
        for index in 1...16 {
            input.tap()
            input.typeText("log\(index)\n")
        }
        let last = app.staticTexts["❯ log16"]
        XCTAssertTrue(last.appears(within: 5))
        let terminal = app.scrollViews["terminalOutput"]
        XCTAssertTrue(terminal.exists)
        let heading = app.staticTexts["terminalHeading"]
        XCTAssertFalse(heading.isHittable)
        terminal.swipeDown(velocity: .fast)
        XCTAssertTrue(heading.isHittable, "The gesture must scroll through the terminal output")
        measureScroll(terminal, in: app)
    }

    private func measureScroll(_ list: XCUIElement, in app: XCUIApplication) {
        let options = XCTMeasureOptions()
        options.iterationCount = 3
        measure(metrics: [XCTOSSignpostMetric.scrollingAndDecelerationMetric,
                          XCTClockMetric(), XCTMemoryMetric(application: app)], options: options) {
            for _ in 0..<1 {
                list.swipeUp(velocity: .fast)
                list.swipeDown(velocity: .fast)
            }
        }
    }

    // The real Mac client requires pinned HTTPS. Supply a disposable, passwordless
    // localhost identity on the simulator host, never check a key into the target.
    // dir=$(mktemp -d)
    // /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 -addext extendedKeyUsage=serverAuth -keyout "$dir/key" -out "$dir/crt"
    // /usr/bin/openssl pkcs12 -export -inkey "$dir/key" -in "$dir/crt" -passout pass: -out "$dir/W10.p12"
    // TEST_RUNNER_MOSHI_W10_P12="$dir/W10.p12" xcodebuild ... test
    func testDisconnectedMacStillShowsCachedWorkspaceAndTerminal() throws {
        guard let path = ProcessInfo.processInfo.environment["MOSHI_W10_P12"] else {
            throw XCTSkip("Set TEST_RUNNER_MOSHI_W10_P12 to a disposable simulator test identity")
        }
        let bridge = try LoopbackMac(identityURL: URL(fileURLWithPath: path))
        defer { bridge.listener.cancel() }
        let app = launchMoshi()
        app.tabBars.buttons["System"].tap()
        app.buttons["system.connection"].tap()
        // A previous interrupted simulator run may leave the disposable pairing in
        // the keychain. Clear it through the same user-visible control before pairing.
        let unpair = app.buttons["解除这台手机与 Mac 的连接"]
        if unpair.exists {
            unpair.tap()
            app.buttons["解除连接"].tap()
            XCTAssertTrue(unpair.waitForNonExistence(timeout: 10))
        }
        let input = app.element("macPairingInput")
        XCTAssertTrue(input.appears(within: 15))
        input.tap(); input.typeText(bridge.invitation); app.buttons["pairMac"].tap()
        let connected = app.buttons.matching(identifier: "system.connection").matching(NSPredicate(format: "label CONTAINS %@", "已连接")).firstMatch
        XCTAssertTrue(connected.appears(within: 20))
        app.tabBars.buttons["Task"].tap()
        let session = app.buttons["home.session.w10"]
        XCTAssertTrue(session.appears(within: 10))
        session.tap()
        let status = app.staticTexts["terminal.status"]
        XCTAssertTrue(status.wait(for: \.label, toEqual: "已连接 · SSH", timeout: 10))
        XCTAssertTrue(app.element("liveTerminal").exists)

        // Persist an unsent local draft, then stop the private bridge before relaunch.
        // The next launch must render the last cached terminal without a live transport.
        let draft = app.textViews["terminal.draft"]
        let token = "unsent-" + UUID().uuidString.prefix(8)
        replace(draft, with: token)
        bridge.listener.cancel()
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5))
        app.terminate()

        let offline = launchMoshi(["--restore-ui-test-connection"])
        let cached = offline.scrollViews["terminal.cachedPreview"]
        XCTAssertTrue(cached.appears(within: 10))
        XCTAssertTrue(cached.staticTexts.matching(NSPredicate(format: "label CONTAINS 'W10 terminal output'")).firstMatch.exists)
        let saved = offline.textViews["terminal.draft"]
        waitUntil { saved.exists && saved.value as? String == token }
        XCTAssertFalse(offline.buttons["terminal.send"].isEnabled)
        screenshot("disconnected-terminal-cache")
        offline.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(offline.buttons["home.server.w10"].appears(within: 5))
        XCTAssertFalse(offline.buttons["home.server.aurora"].exists)
        offline.tabBars.buttons["System"].tap()
        XCTAssertTrue(offline.buttons["system.connection"].appears(within: 10))
        screenshot("disconnected-workspace-cache")
    }

    func testOfflineTerminalDraftSurvivesRelaunch() {
        let app = launchMoshi(["--reset-preview", "--live-terminal-preview"])
        let row = app.buttons["home.session.build-package"]
        row.tap()
        let draft = app.textViews["terminal.draft"]
        XCTAssertTrue(draft.appears(within: 5))
        let token = "offline-" + UUID().uuidString.prefix(8)
        replace(draft, with: token)
        XCTAssertFalse(app.buttons["terminal.send"].isEnabled)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5))
        app.terminate()
        let restored = launchMoshi(["--live-terminal-preview"])
        restored.buttons["home.session.build-package"].tap()
        let saved = restored.textViews["terminal.draft"]
        waitUntil { saved.exists && saved.value as? String == token }
        XCTAssertFalse(restored.buttons["terminal.send"].isEnabled)
        screenshot("offline-draft-restored")
        saved.tap()
        saved.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: token.count))
        XCUIDevice.shared.press(.home)
    }
}

private extension XCUIElementSnapshot {
    func find(_ matches: (XCUIElementSnapshot) -> Bool) -> XCUIElementSnapshot? {
        if matches(self) { return self }
        for child in children {
            if let result = child.find(matches) { return result }
        }
        return nil
    }
}

/// Minimal local bridge for a successful sync followed by a genuine connection refusal.
/// The listener and test session are private to this test. Each response closes its socket.
private struct LoopbackMac {
    let listener: NWListener
    let invitation: String

    init(identityURL: URL) throws {
        let data = try Data(contentsOf: identityURL)
        var items: CFArray?
        let options = [kSecImportExportPassphrase as String: ""]
        let result = SecPKCS12Import(data as CFData, options as CFDictionary, &items)
        XCTAssertEqual(result, errSecSuccess)
        let item = try XCTUnwrap((items as? [[String: Any]])?.first)
        let identity = try XCTUnwrap(item[kSecImportItemIdentity as String]) as! SecIdentity
        var certificate: SecCertificate?
        XCTAssertEqual(SecIdentityCopyCertificate(identity, &certificate), errSecSuccess)
        let bytes = SecCertificateCopyData(try XCTUnwrap(certificate)) as Data
        let fingerprint = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let tls = NWProtocolTLS.Options()
        sec_protocol_options_set_local_identity(tls.securityProtocolOptions, try XCTUnwrap(sec_identity_create(identity)))
        let parameters = NWParameters(tls: tls, tcp: .init())
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let server = try NWListener(using: parameters)
        let ready = XCTestExpectation(description: "Local test bridge is ready")
        server.stateUpdateHandler = { state in
            if case .ready = state { ready.fulfill() }
            if case .failed(let error) = state { XCTFail("Local bridge: \(error)") }
        }
        let queue = DispatchQueue(label: "moshi.w10.loopback")
        server.newConnectionHandler = { connection in
            connection.start(queue: queue)
            Self.respond(to: connection, prefix: Data())
        }
        server.start(queue: queue)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 5), .completed)
        let port = try XCTUnwrap(server.port)
        invitation = "moshi://pair?url=https://127.0.0.1:\(port)&fingerprint=\(fingerprint)&code=\(UUID().uuidString)"
        listener = server
    }

    private static func respond(to connection: NWConnection, prefix: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { chunk, _, complete, error in
            guard let chunk, error == nil else { connection.cancel(); return }
            let data = prefix + chunk
            guard let end = data.range(of: Data("\r\n\r\n".utf8)) else {
                if complete || data.count > 16_384 { connection.cancel(); return }
                respond(to: connection, prefix: data)
                return
            }
            let header = String(decoding: data[..<end.lowerBound], as: UTF8.self)
            let path = header.split(separator: " ").dropFirst().first
            let body: String
            switch path {
            case "/v1/pair":
                body = #"{"name":"W10","deviceId":"w10","token":"local-test","protocol":1}"#
            case "/v1/snapshot":
                body = #"""
                {"name":"W10","protocol":1,"version":"test","capabilities":["mobile:warm-terminal-pool"],
                 "workspace":{"tasks":[],"stages":[],"messages":[],"bots":[],
                   "hosts":[{"id":"w10","name":"W10","online":true,"address":"127.0.0.1","port":22,"username":"test"}],
                   "sessions":[{"id":"w10","hostID":"w10","kind":"tmux","name":"w10-fixture","state":"working","directory":"/work/w10/main"}]}}
                """#
            case "/v1/terminal/open":
                body = #"{"connectionId":"w10","transport":"ssh","initialOutput":{"cursor":1,"data":"W10 terminal output\r\n$ "}}"#
            case "/v1/terminal/poll":
                body = #"{"cursor":1,"data":""}"#
            default:
                body = "{}"
            }
            let response = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n" + body
            // Emulate long polling so a connected terminal cannot spin in a tight loop.
            let delay: DispatchTimeInterval = path == "/v1/terminal/poll" ? .milliseconds(500) : .never
            let send: @Sendable () -> Void = {
                connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in connection.cancel() })
            }
            if delay == .never { send() } else { DispatchQueue.global().asyncAfter(deadline: .now() + delay, execute: send) }
        }
    }
}

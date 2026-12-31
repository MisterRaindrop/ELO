import CryptoKit
import Foundation
import Security
import Testing
@testable import MoshiCore

struct UplinkHTTPTests {
    private let url = URL(string: "https://127.0.0.1:8443/api/a%2Fb?key=x%2By")!
    private func send(_ request: URLRequest, over socket: TestPinnedConnection) async throws -> (Data, Int) {
        try await UplinkHTTP.send(request, fingerprint: String(repeating: "A", count: 64),
                                  configuration: .ephemeral, makeConnection: { _, _, _ in socket })
    }

    @Test(arguments: ["GET", "POST", "PUT", "DELETE"])
    func framesRequestsAndReturnsRedirectsWithoutReplay(_ method: String) async throws {
        let response = "HTTP/1.1 302 Found\r\nLocation: https://elsewhere.test/\r\nContent-Length: 0\r\n\r\n"
        let socket = TestPinnedConnection(.scripted([Data(response.utf8)]))
        var req = URLRequest(url: url)
        req.httpMethod = method
        let body = ["POST", "PUT"].contains(method) ? #"{"name":"钥匙"}"# : ""
        req.httpBody = Data(body.utf8)
        req.allHTTPHeaderFields = ["Authorization": "Bearer test", "Content-Type": "application/json",
                                   "Host": "elsewhere.test", "Content-Length": "900", "Transfer-Encoding": "chunked",
                                   "Connection": "keep-alive"]
        let (bytes, status) = try await send(req, over: socket)
        #expect(status == 302 && bytes.isEmpty)
        #expect(socket.sent.count == 1 && socket.cancelCount == 1)
        let message = String(decoding: try #require(socket.sent.first), as: UTF8.self)
        #expect(message.hasPrefix("\(method) /api/a%2Fb?key=x%2By HTTP/1.1\r\nHost: 127.0.0.1:8443\r\n"))
        #expect(message.contains("Content-Length: \(body.utf8.count)\r\n"))
        #expect(message.contains("Authorization: Bearer test\r\n"))
        #expect(message.contains("Connection: close\r\n"))
        #expect(!message.contains("elsewhere") && !message.contains("chunked") && !message.contains("900"))
        #expect(message.hasSuffix("\r\n\r\n" + body))
    }

    @Test func fragmentedChunkedBody() async throws {
        let fragments = ["HTTP/1.1 200 OK\r\nTransfer-Enc", "oding: chunked\r\n\r\n2;ext=x\r", "\n{}\r\n0\r\nX-Final: 1\r\n\r\n"]
        let socket = TestPinnedConnection(.scripted(fragments.map { Data($0.utf8) }))
        let (bytes, status) = try await send(URLRequest(url: url), over: socket)
        #expect(status == 200 && bytes == Data("{}".utf8))
    }

    @Test func acceptsOnlyCleanEOFForCloseDelimitedBodies() async throws {
        let bytes = Data("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\neof".utf8)
        let response = try await send(URLRequest(url: url), over: TestPinnedConnection(.closeDelimited(bytes)))
        #expect(response.0 == Data("eof".utf8) && response.1 == 200)
        await #expect(throws: (any Error).self) {
            try await send(URLRequest(url: url), over: TestPinnedConnection(.streamResetAfterHeaders(bytes)))
        }
    }

    @Test func rejectsInvalidPinsAndPlaintextBeforeConnecting() async throws {
        await #expect(throws: RelayWebSocketError.invalidFingerprint) {
            try await UplinkHTTP.send(URLRequest(url: url), fingerprint: "")
        }
        let http = URLRequest(url: URL(string: "http://127.0.0.1")!)
        await #expect(throws: MacError.invalidInvitation) {
            try await UplinkHTTP.send(http, fingerprint: String(repeating: "a", count: 64))
        }
    }

    @Test(arguments: [
        "HTTP/1.1 200 OK\r\nContent-Length: 4194305\r\n\r\n",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n400001\r\n",
        "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n",
        "HTTP/1.1 0200 OK\r\nContent-Length: 0\r\n\r\n",
        "HTTP/1.1 200 OK\r\nFoo: bad\nInjected: value\r\nContent-Length: 0\r\n\r\n"
    ])
    func rejectsAmbiguousOrOversizeResponses(_ wire: String) async {
        let socket = TestPinnedConnection(.scripted([Data(wire.utf8)]))
        await #expect(throws: MacError.invalidResponse) {
            try await send(URLRequest(url: url, timeoutInterval: 1), over: socket)
        }
    }

    @Test func timeoutAndTaskCancellationCloseTheConnection() async throws {
        let timeout = TestPinnedConnection(.scripted([]))
        await #expect(throws: URLError(.timedOut)) {
            try await send(URLRequest(url: url, timeoutInterval: 0.03), over: timeout)
        }
        #expect(timeout.cancelCount == 1)
        let socket = TestPinnedConnection(.scripted([]))
        let task = Task { try await send(URLRequest(url: url, timeoutInterval: 2), over: socket) }
        while socket.receiveCount == 0 && socket.cancelCount == 0 { await Task.yield() }
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(socket.cancelCount == 1)
    }
}

#if os(macOS)
import XCTest

// Use the repo's Node runtime for a real TLS 1.3 listener. Generate a fresh key
// for each run, never store a TLS identity in the user's keychain or repository.
final class UplinkHTTPIntegrationTests: XCTestCase {
    func testLongLivedSelfSignedIPRelay() async throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: dir) }
        let server = Process()
        let pipe = Pipe()
        server.executableURL = URL(filePath: "/usr/bin/env")
        server.currentDirectoryURL = dir
        server.standardOutput = pipe
        server.arguments = ["node", "-e", #"""
        const fs = require("node:fs");
        fs.writeFileSync("req.cnf", "[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
        require("node:child_process").execFileSync("/usr/bin/openssl", [
          "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-subj", "/CN=127.0.0.1",
          "-config", "req.cnf", "-keyout", "key.pem", "-out", "cert.pem"
        ], {stdio: "pipe"});
        const key = fs.readFileSync("key.pem"), cert = fs.readFileSync("cert.pem");
        const server = require("node:https").createServer({key, cert, minVersion:"TLSv1.3", ALPNProtocols:["http/1.1"]}, async (req, res) => {
          if (req.socket.alpnProtocol !== "http/1.1" || req.headers.connection !== "close" ||
              req.headers.host !== "127.0.0.1:" + server.address().port || req.headers.authorization !== "Bearer fixture")
            return res.writeHead(400).end();
          if (req.url === "/redirect") return res.writeHead(302, {Location:"/chunked"}).end();
          if (req.url === "/chunked") { res.write("{"); return res.end("}"); }
          if (req.url === "/eof") return req.socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\neof");
          if (req.method === "POST" && req.headers["content-type"] === "application/json") {
            const parts = [];
            for await (const part of req) parts.push(part);
            return res.writeHead(201).end(Buffer.concat(parts));
          }
          if (req.method === "GET" && req.url === "/a%2Fb?q=x%2By") return res.end("ok");
          res.writeHead(404).end();
        });
        const leaf = new (require("node:crypto").X509Certificate)(cert);
        if (!leaf.checkIP("127.0.0.1") || Date.parse(leaf.validTo) - Date.parse(leaf.validFrom) <= 825 * 86400000)
          throw new Error("Expected a long-lived IP certificate");
        const report = port => console.log(JSON.stringify({port, der:leaf.raw.toString("base64")}));
        server.on("error", err => { if (err.code === "EPERM") report(0); else throw err; });
        server.listen(0, "127.0.0.1", () => report(server.address().port));
        """#]
        try server.run()
        defer {
            if server.isRunning { server.terminate() }
            server.waitUntilExit()
        }
        struct Fixture: Decodable { let port: Int; let der: Data }
        var line = Data()
        while !line.contains(10) {
            let data = pipe.fileHandleForReading.availableData
            guard !data.isEmpty else { throw URLError(.cannotConnectToHost) }
            line.append(data)
        }
        let fixture = try JSONDecoder().decode(Fixture.self, from: line)
        let digest = Data(SHA256.hash(data: fixture.der))
        let pin = digest.map { String(format: "%02x", $0) }.joined()
        let cert = try XCTUnwrap(SecCertificateCreateWithData(nil, fixture.der as CFData))
        var trust: SecTrust?
        XCTAssertEqual(SecTrustCreateWithCertificates(cert, SecPolicyCreateBasicX509(), &trust), errSecSuccess)
        let leaf = try XCTUnwrap(trust)
        XCTAssertTrue(RelayWebSocketClient.matchesLeaf(leaf, fingerprint: digest))
        XCTAssertFalse(RelayWebSocketClient.matchesLeaf(leaf, fingerprint: Data(count: 32)))
        try XCTSkipIf(fixture.port == 0, "Localhost listener denied by sandbox (EPERM)")

        func request(_ path: String) -> URLRequest {
            var req = URLRequest(url: URL(string: "https://127.0.0.1:\(fixture.port)" + path)!, timeoutInterval: 5)
            req.setValue("Bearer fixture", forHTTPHeaderField: "Authorization")
            return req
        }
        for (path, status, expected) in [("/a%2Fb?q=x%2By", 200, "ok"), ("/chunked", 200, "{}"),
                                         ("/eof", 200, "eof"), ("/redirect", 302, "")] {
            let result = try await UplinkHTTP.send(request(path), fingerprint: pin)
            XCTAssertEqual(result.1, status)
            XCTAssertEqual(result.0, Data(expected.utf8))
        }
        var post = request("/enroll")
        post.httpMethod = "POST"
        post.httpBody = Data(#"{"name":"iPhone"}"#.utf8)
        post.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let result = try await UplinkHTTP.send(post, fingerprint: pin.uppercased())
        XCTAssertEqual(result.1, 201)
        XCTAssertEqual(result.0, post.httpBody)
        do {
            _ = try await UplinkHTTP.send(request("/chunked"), fingerprint: String(repeating: "0", count: 64))
            XCTFail("A different leaf must not be trusted")
        } catch { XCTAssertFalse(error is CancellationError) }
    }
}
#endif

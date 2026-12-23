import Foundation
import Testing
@testable import MoshiCore

struct PinnedHTTPTransportTests {
    private static let helloGzip = Data(base64Encoded: "H4sIAAAAAAAC/8tIzcnJBwCGphA2BQAAAA==")!

    @Test func parsesFragmentedUTF8AndChunkedBinary() throws {
        let expected = Data([0, 255, 13, 10, 228, 184, 150, 231, 149, 140])
        var wire = Data("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/octet-stream\r\n\r\n3;ext=x\r\n".utf8)
        wire.append(expected.prefix(3)); wire.append(Data("\r\n7\r\n".utf8)); wire.append(expected.suffix(7))
        wire.append(Data("\r\n0\r\nX-Trace: fixture\r\n\r\n".utf8))
        var parser = HTTPResponseDecoder()
        for byte in wire { try parser.append(Data([byte])) }
        #expect(parser.finished); #expect(parser.statusCode == 200); #expect(parser.body == expected)
    }
    @Test func acceptsFixedLengthAndCloseDelimitedResponses() throws {
        for header in ["Content-Length: 6\r\n", ""] {
            var parser = HTTPResponseDecoder()
            try parser.append(Data("HTTP/1.1 200 OK\r\n\(header)\r\n".utf8))
            try parser.append(Data("你好".utf8), eof: true)
            #expect(parser.finished); #expect(parser.body == Data("你好".utf8))
        }
    }
    @Test func rejectsTruncationAndAmbiguousFraming() throws {
        for wire in [
            "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nabc",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nab",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 1\r\n\r\n0\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 1\r\ncontent-length: 2\r\n\r\na",
            "HTTP/1.1 200 OK\r\nContent-Length: 67371021\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nab",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n-1\r\n",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Encoding: gzip, identity\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Encoding: br\r\n\r\n"
        ] {
            #expect(throws: (any Error).self) { var parser = HTTPResponseDecoder(); try parser.append(Data(wire.utf8), eof: true) }
        }
    }
    @Test func refusesOversizedHeadersAndTrailers() throws {
        #expect(throws: (any Error).self) {
            var parser = HTTPResponseDecoder(); try parser.append(Data(("HTTP/1.1 200 OK\r\nX: " + String(repeating: "a", count: 33000)).utf8))
        }
        #expect(throws: (any Error).self) {
            var parser = HTTPResponseDecoder(); try parser.append(Data(("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nX: " + String(repeating: "a", count: 9000)).utf8))
        }
    }
    @Test func doesNotTreatRedirectAsSuccess() throws {
        var parser = HTTPResponseDecoder()
        try parser.append(Data("HTTP/1.1 302 Found\r\nLocation: https://example.com/\r\nContent-Length: 0\r\n\r\n".utf8))
        #expect(parser.finished); #expect(parser.statusCode == 302)
    }
    @Test func rejectsChangedOriginBeforeNetwork() async throws {
        let transport = PinnedHTTPTransport(origin: URL(string: "https://100.100.1.2:48847")!, fingerprint: String(repeating: "a", count: 64))
        for target in ["http://100.100.1.2:48847", "https://100.100.1.3:48847", "https://100.100.1.2:48848", "https://user@100.100.1.2:48847"] {
            await #expect(throws: MacError.invalidInvitation) { try await transport.data(for: URLRequest(url: URL(string: target)!)) }
        }
    }

    @Test func inflatesGzipWithOptionalHeaderFieldsAndWithNoPayload() throws {
        let optionalFields = Data(base64Encoded: "H4sIHwAAAAAC/wQAQUIAAGZpbGUudHh0AGNvbW1lbnQABrrLSM3JyQcAhqYQNgUAAAA=")!
        let empty = Data(base64Encoded: "H4sIAAAAAAAC/wMAAAAAAAAAAAA=")!
        #expect(try HTTPGzipDecoder.decompress(optionalFields, maxBytes: 5) == Data("hello".utf8))
        #expect(try HTTPGzipDecoder.decompress(empty, maxBytes: 0).isEmpty)
    }

    @Test func enforcesTheOutputLimitRegardlessOfTheTrailerSize() throws {
        let large = Data(base64Encoded: "H4sIAAAAAAAC/+3BMQEAAADCoKzrX8IO3kABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPAYKbfX5QBoAQA=")!
        let limit = 90 * 1024
        #expect(try HTTPGzipDecoder.decompress(large, maxBytes: limit) == Data(repeating: 97, count: limit))
        var falseSize = large
        falseSize.replaceSubrange((falseSize.count - 4)..<falseSize.count, with: [1, 0, 0, 0])
        #expect(throws: URLError(.dataLengthExceedsMaximum)) {
            try HTTPGzipDecoder.decompress(falseSize, maxBytes: limit - 1)
        }
    }

    @Test func rejectsInvalidGzipHeadersDeflateAndTrailers() {
        let valid = Self.helloGzip
        for index in [0, 1, 2, 10, valid.count - 8, valid.count - 4] {
            var corrupted = valid
            corrupted[index] ^= 0xff
            #expect(throws: MacError.invalidResponse) { try HTTPGzipDecoder.decompress(corrupted, maxBytes: 100) }
        }
        var reservedFlags = valid
        reservedFlags[3] = 0x20
        var invalidExtraLength = valid
        invalidExtraLength[3] = 0x04
        var invalidHeaderCRC = valid
        invalidHeaderCRC[3] = 0x02
        var invalidDeflateEnd = valid
        invalidDeflateEnd.remove(at: valid.count - 9)
        var extraDeflateByte = valid
        extraDeflateByte.insert(0xff, at: valid.count - 8)
        for invalid in [reservedFlags, invalidExtraLength, invalidHeaderCRC, invalidDeflateEnd, extraDeflateByte, valid.dropLast()] {
            #expect(throws: MacError.invalidResponse) { try HTTPGzipDecoder.decompress(invalid, maxBytes: 100) }
        }
        for flag in [UInt8(0x08), 0x10] {
            var unterminated = valid.prefix(10)
            unterminated[3] = flag
            unterminated.append(contentsOf: [65, 66])
            unterminated.append(valid.suffix(8))
            #expect(throws: MacError.invalidResponse) { try HTTPGzipDecoder.decompress(unterminated, maxBytes: 100) }
        }
    }

    @Test func bufferedTransportInflatesChunkedGzipAndRewritesItsHeaders() async throws {
        let gzip = Self.helloGzip
        let head = Data("HTTP/1.1 200 OK\r\nContent-Encoding: GzIp\r\nTransfer-Encoding: chunked\r\nEtag: \"tag\"\r\n\r\n19\r\n".utf8)
        let connection = TestPinnedConnection(.scripted([head, gzip.prefix(7), gzip.dropFirst(7), Data("\r\n0\r\n\r\n".utf8)]))
        let transport = transport(using: connection)
        var request = URLRequest(url: transport.origin)
        request.setValue("br", forHTTPHeaderField: "Accept-Encoding")
        let (body, response) = try await transport.data(for: request)
        let http = try #require(response as? HTTPURLResponse)
        #expect(body == Data("hello".utf8))
        #expect(http.value(forHTTPHeaderField: "Content-Encoding") == nil)
        #expect(http.value(forHTTPHeaderField: "Transfer-Encoding") == nil)
        #expect(http.value(forHTTPHeaderField: "Content-Length") == "5")
        #expect(http.value(forHTTPHeaderField: "ETag") == "\"tag\"")
        let sent = String(decoding: try #require(connection.sent.first), as: UTF8.self)
        #expect(sent.components(separatedBy: "\r\n").filter { $0.lowercased().hasPrefix("accept-encoding:") } == ["Accept-Encoding: gzip"])
    }

    @Test func corruptBufferedGzipSurfacesAsInvalidResponse() async throws {
        let wire = scriptedHTTPResponse(body: Self.helloGzip.dropLast(), headers: "Content-Encoding: gzip\r\n")
        let transport = transport(using: TestPinnedConnection(.scripted([wire])))
        await #expect(throws: MacError.invalidResponse) {
            try await transport.data(for: URLRequest(url: transport.origin))
        }
    }

    @Test(arguments: [200, 204, 304]) func emptyGzipResponseNeedsNoInflation(status: Int) async throws {
        let wire = scriptedHTTPResponse(status: status, headers: "Content-Encoding: gzip\r\n")
        let transport = transport(using: TestPinnedConnection(.scripted([wire])))
        let (data, response) = try await transport.data(for: URLRequest(url: transport.origin))
        #expect(data.isEmpty)
        #expect((response as? HTTPURLResponse)?.statusCode == status)
    }

    @Test func streamsDownloadsAndUploadsRequestIdentityAndRejectGzip() async throws {
        let wire = scriptedHTTPResponse(body: Self.helloGzip, headers: "Content-Encoding: gzip\r\nContent-Type: application/octet-stream\r\n")
        let uploadFile = FileManager.default.temporaryDirectory.appending(path: "gzip-test-\(UUID().uuidString)")
        try Data("upload".utf8).write(to: uploadFile)
        defer { try? FileManager.default.removeItem(at: uploadFile) }
        let stream = TestPinnedConnection(.scripted([wire]))
        let download = TestPinnedConnection(.scripted([wire]))
        let upload = TestPinnedConnection(.scripted([wire]))
        for (connection, method) in [(stream, "stream"), (download, "download"), (upload, "upload")] {
            let transport = transport(using: connection)
            var request = URLRequest(url: transport.origin)
            if method == "upload" { request.httpMethod = "POST" }
            let prepared = request
            await #expect(throws: MacError.invalidResponse) {
                switch method {
                case "stream": _ = try await transport.openStream(for: prepared)
                case "download": _ = try await transport.download(for: prepared)
                default: _ = try await transport.upload(for: prepared, fromFile: uploadFile)
                }
            }
            let sent = String(decoding: try #require(connection.sent.first), as: UTF8.self)
            #expect(sent.contains("\r\nAccept-Encoding: identity\r\n"))
        }
    }

    private func transport(using connection: TestPinnedConnection) -> PinnedHTTPTransport {
        PinnedHTTPTransport(origin: URL(string: "https://127.0.0.1")!, fingerprint: String(repeating: "a", count: 64),
                            makeConnection: { _, _, _ in connection })
    }
}

func scriptedHTTPResponse(status: Int = 200, body: Data = Data(), headers: String = "") -> Data {
    Data("HTTP/1.1 \(status) Response\r\nContent-Length: \(body.count)\r\n\(headers)\r\n".utf8) + body
}

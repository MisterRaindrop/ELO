import Compression
import Foundation
import Testing
@testable import MoshiCore

struct TerminalStreamCodecTests {
    @Test func nativeBytesPreserveModeSequencesAndCarryAcrossFrames() throws {
        var decoder = TerminalStreamDecoder(preserveBytes: true)
        let prefix = Data("\u{1b}[?2004h".utf8), marker = Data("密".utf8)
        let frames = terminalStreamFrame(2, flags: 1, cursor: 1, payload: prefix + marker.prefix(1))
            + terminalStreamFrame(4, cursor: 1)
            + terminalStreamFrame(1, cursor: 2, payload: marker.dropFirst() + Data("码".utf8))
            + terminalStreamFrame(1, cursor: 3, payload: Data([0xf0]))
            + terminalStreamFrame(2, cursor: 4, payload: Data("new".utf8))
        #expect(try decoder.append(frames) == [
            .bytes(cursor: 1, data: prefix, reset: true, truncated: true),
            .heartbeat(cursor: 1),
            .bytes(cursor: 2, data: Data("密码".utf8), reset: false, truncated: false),
            .bytes(cursor: 3, data: Data(), reset: false, truncated: false),
            .bytes(cursor: 4, data: Data("new".utf8), reset: true, truncated: false),
        ])
    }

    @Test func readsAFrameOneByteAtATime() throws {
        var decoder = TerminalStreamDecoder()
        let cursor: UInt64 = 0x01_23_45_67_89_ab_cd_ef
        let bytes = terminalStreamFrame(1, flags: 1, cursor: cursor, payload: Data("hello 😀".utf8))
        for byte in bytes.dropLast() {
            #expect(try decoder.append(Data([byte])).isEmpty)
        }
        #expect(try decoder.append(Data(bytes.suffix(1))) == [.data(cursor: Int(cursor), text: "hello 😀", truncated: true)])
        #expect(try decoder.append(Data()).isEmpty)
        #expect(!decoder.hasIncompleteFrame)
    }

    @Test func readsMultipleFramesFromOneSlicedChunk() throws {
        let frames = terminalStreamFrame(2, flags: 1, cursor: 700, payload: Data("snapshot".utf8))
            + terminalStreamFrame(1, cursor: 701, payload: Data("more".utf8))
            + terminalStreamFrame(4, cursor: 701)
            + terminalStreamFrame(3, cursor: 701, payload: Data([0xff, 0xff, 0xff, 0xef]))
            + terminalStreamFrame(5, cursor: 702)
        var decoder = TerminalStreamDecoder()
        let slice = (Data([0xff]) + frames).dropFirst()
        #expect(try decoder.append(slice) == [
            .reset(cursor: 700, text: "snapshot", truncated: true),
            .data(cursor: 701, text: "more", truncated: false),
            .heartbeat(cursor: 701),
            .exit(cursor: 701, exitCode: -17),
            .gapError(cursor: 702),
        ])
    }

    @Test func decodesRawDeflateFromNodeZlib() throws {
        // node:zlib deflateRawSync(Buffer.from("Hello 世界"))
        let payload = Data([243, 72, 205, 201, 201, 87, 120, 178, 99, 218, 243, 169, 61, 0])
        var decoder = TerminalStreamDecoder()
        #expect(try decoder.append(terminalStreamFrame(2, flags: 3, cursor: 3, payload: payload))
                == [.reset(cursor: 3, text: "Hello 世界", truncated: true)])
        #expect(try decoder.append(terminalStreamFrame(1, flags: 2, cursor: 4, payload: Data([3, 0])))
                == [.data(cursor: 4, text: "", truncated: false)])
    }

    @Test func rejectsOversizedPayloadAsSoonAsTheHeaderArrives() throws {
        var decoder = TerminalStreamDecoder()
        let header = terminalStreamFrame(1, cursor: 1, declaredLength: 4 * 1024 * 1024 + 1)
        #expect(try decoder.append(header.dropLast()).isEmpty)
        #expect(throws: URLError(.dataLengthExceedsMaximum)) { try decoder.append(Data(header.suffix(1))) }
    }

    @Test func limitsExpansionToEightMiB() throws {
        let limit = 8 * 1024 * 1024
        var decoder = TerminalStreamDecoder()
        let full = try compressedRun(count: limit)
        let event = try #require(try decoder.append(terminalStreamFrame(1, flags: 2, cursor: 6, payload: full)).first)
        guard case .data(cursor: 6, text: let text, truncated: false) = event else {
            Issue.record("Expected a DATA frame at the decompression limit")
            return
        }
        #expect(text.utf8.count == limit)
        #expect(text.utf8.allSatisfy { $0 == 65 })

        let bomb = try compressedRun(count: limit + 1)
        #expect(throws: URLError(.dataLengthExceedsMaximum)) {
            try decoder.append(terminalStreamFrame(1, flags: 2, cursor: 7, payload: bomb))
        }
    }

    @Test func preservesUTF8AcrossFramesAndHeartbeats() throws {
        var decoder = TerminalStreamDecoder()
        let bytes = Data("é界😀".utf8)
        let frames = terminalStreamFrame(1, cursor: 1, payload: bytes.prefix(1))
            + terminalStreamFrame(1, cursor: 2, payload: bytes.dropFirst(1).prefix(2))
            + terminalStreamFrame(4, cursor: 2)
            + terminalStreamFrame(1, cursor: 3, payload: bytes.dropFirst(3).prefix(4))
            + terminalStreamFrame(1, cursor: 4, payload: bytes.dropFirst(7))
        #expect(try decoder.append(frames) == [
            .data(cursor: 1, text: "", truncated: false),
            .data(cursor: 2, text: "é", truncated: false),
            .heartbeat(cursor: 2),
            .data(cursor: 3, text: "界", truncated: false),
            .data(cursor: 4, text: "😀", truncated: false),
        ])
    }

    @Test func resetAndGapDiscardUTF8CarryFromTheOldScreen() throws {
        var decoder = TerminalStreamDecoder()
        let frames = terminalStreamFrame(1, cursor: 1, payload: Data([0xf0, 0x9f]))
            + terminalStreamFrame(2, flags: 1, cursor: 8, payload: Data("new screen".utf8) + Data([0xe7]))
            + terminalStreamFrame(1, cursor: 9, payload: Data([0x95, 0x8c, 0xc3]))
            + terminalStreamFrame(5, cursor: 9)
            + terminalStreamFrame(1, cursor: 10, payload: Data("next".utf8))
        #expect(try decoder.append(frames) == [
            .data(cursor: 1, text: "", truncated: false),
            .reset(cursor: 8, text: "new screen", truncated: true),
            .data(cursor: 9, text: "界", truncated: false),
            .gapError(cursor: 9),
            .data(cursor: 10, text: "next", truncated: false),
        ])
    }

    @Test func rejectsInvalidHeadersAndPayloads() {
        let frames = [
            terminalStreamFrame(0xff, cursor: 0),
            terminalStreamFrame(1, flags: 0x80, cursor: 0),
            terminalStreamFrame(4, cursor: UInt64.max),
            terminalStreamFrame(3, cursor: 0, payload: Data([0])),
            terminalStreamFrame(4, cursor: 0, payload: Data([0])),
            terminalStreamFrame(5, cursor: 0, payload: Data([0])),
            terminalStreamFrame(1, flags: 2, cursor: 0, payload: Data([0xff, 0xff])),
            terminalStreamFrame(1, flags: 2, cursor: 0, payload: Data([243, 72, 205])),
            terminalStreamFrame(1, flags: 2, cursor: 0, payload: Data([3, 0, 0xff, 0xff])),
        ]
        for frame in frames {
            var decoder = TerminalStreamDecoder()
            #expect(throws: MacError.invalidResponse) { try decoder.append(frame) }
        }
    }

    private func compressedRun(count: Int) throws -> Data {
        let source = Data(repeating: 65, count: count)
        var destination = Data(count: 64 * 1024)
        let result = destination.withUnsafeMutableBytes { output in
            source.withUnsafeBytes { input in
                compression_encode_buffer(output.bindMemory(to: UInt8.self).baseAddress!, output.count,
                                          input.bindMemory(to: UInt8.self).baseAddress!, input.count, nil, COMPRESSION_ZLIB)
            }
        }
        try #require(result > 0)
        return destination.prefix(result)
    }
}

func terminalStreamFrame(
    _ type: UInt8, flags: UInt8 = 0, cursor: UInt64, payload: Data = Data(), declaredLength: UInt32? = nil
) -> Data {
    var frame = Data([type, flags])
    var cursor = cursor.bigEndian
    var length = (declaredLength ?? UInt32(payload.count)).bigEndian
    withUnsafeBytes(of: &cursor) { frame.append(contentsOf: $0) }
    withUnsafeBytes(of: &length) { frame.append(contentsOf: $0) }
    frame.append(payload)
    return frame
}

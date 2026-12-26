import Compression
import Foundation

public enum TerminalStreamEvent: Equatable, Sendable {
    case data(cursor: Int, text: String, truncated: Bool)
    /// Opt-in native renderer path. The decoder retains an incomplete UTF-8
    /// suffix across DATA frames, exactly as it does for the text API.
    case bytes(cursor: Int, data: Data, reset: Bool, truncated: Bool)
    case reset(cursor: Int, text: String, truncated: Bool)
    case exit(cursor: Int, exitCode: Int)
    case heartbeat(cursor: Int)
    case gapError(cursor: Int)
}

public struct TerminalStreamDecoder: Sendable {
    private static let headerBytes = 14
    private static let maxFrameBytes = 4 * 1024 * 1024
    private static let maxDecompressedBytes = 8 * 1024 * 1024

    private enum FrameType: UInt8, Sendable {
        case data = 1, reset, exit, heartbeat, gapError
    }

    private struct Frame: Sendable {
        let type: FrameType
        let truncated: Bool
        let compressed: Bool
        let cursor: Int
        let length: Int

        init(_ header: Data) throws {
            let start = header.startIndex
            let flags = header[start + 1]
            guard let type = FrameType(rawValue: header[start]), flags & ~0x03 == 0 else {
                throw MacError.invalidResponse
            }
            let (wireCursor, wireLength) = header.withUnsafeBytes { bytes in
                (UInt64(bigEndian: bytes.loadUnaligned(fromByteOffset: 2, as: UInt64.self)),
                 UInt32(bigEndian: bytes.loadUnaligned(fromByteOffset: 10, as: UInt32.self)))
            }
            guard let cursor = Int(exactly: wireCursor) else { throw MacError.invalidResponse }
            guard wireLength <= TerminalStreamDecoder.maxFrameBytes else {
                throw URLError(.dataLengthExceedsMaximum)
            }
            self.type = type
            self.cursor = cursor
            truncated = flags & 0x01 != 0
            compressed = flags & 0x02 != 0
            length = Int(wireLength)
        }
    }

    private var frame: Frame?
    private var buffer = Data()
    private var utf8Tail = Data()

    private let preserveBytes: Bool

    public init(preserveBytes: Bool = false) {
        self.preserveBytes = preserveBytes
    }

    var hasIncompleteFrame: Bool { frame != nil || !buffer.isEmpty }

    public mutating func append(_ chunk: Data) throws -> [TerminalStreamEvent] {
        var remaining = chunk[...]
        var events: [TerminalStreamEvent] = []
        while !remaining.isEmpty {
            // Most reads already contain a full frame. Borrow both slices
            // directly, copying only fragments that must outlive this call.
            if frame == nil {
                guard let header = take(Self.headerBytes, from: &remaining) else { break }
                frame = try Frame(header)
            }
            guard let frame, let bytes = take(frame.length, from: &remaining) else { break }
            let payload = try frame.compressed ? Self.inflate(bytes) : bytes
            events.append(try decode(frame, payload: payload))
            self.frame = nil
        }
        return events
    }

    private mutating func take(_ length: Int, from input: inout Data) -> Data? {
        if buffer.isEmpty, input.count >= length {
            let slice = input.prefix(length)
            input = input.dropFirst(length)
            return slice
        }
        let count = min(length - buffer.count, input.count)
        buffer.append(input.prefix(count))
        input = input.dropFirst(count)
        guard buffer.count == length else { return nil }
        defer { buffer = Data() }
        return buffer
    }

    private mutating func decode(_ frame: Frame, payload: Data) throws -> TerminalStreamEvent {
        switch frame.type {
        case .data, .reset:
            if frame.type == .reset || frame.truncated { utf8Tail.removeAll() }
            let bytes = completeUTF8(payload)
            if preserveBytes {
                return .bytes(cursor: frame.cursor, data: bytes, reset: frame.type == .reset, truncated: frame.truncated)
            }
            let text = String(decoding: bytes, as: UTF8.self)
            return frame.type == .reset ? .reset(cursor: frame.cursor, text: text, truncated: frame.truncated)
                                        : .data(cursor: frame.cursor, text: text, truncated: frame.truncated)
        case .exit:
            guard payload.count == 4 else { throw MacError.invalidResponse }
            let code = payload.withUnsafeBytes { Int32(bigEndian: $0.loadUnaligned(as: Int32.self)) }
            utf8Tail.removeAll()
            return .exit(cursor: frame.cursor, exitCode: Int(code))
        case .heartbeat:
            guard payload.isEmpty else { throw MacError.invalidResponse }
            return .heartbeat(cursor: frame.cursor)
        case .gapError:
            guard payload.isEmpty else { throw MacError.invalidResponse }
            utf8Tail.removeAll()
            return .gapError(cursor: frame.cursor)
        }
    }

    private mutating func completeUTF8(_ payload: Data) -> Data {
        let bytes = utf8Tail.isEmpty ? payload : utf8Tail + payload
        return bytes.withUnsafeBytes { raw in
            let tailCount = Self.incompleteUTF8SuffixLength(raw)
            if tailCount != 0 {
                utf8Tail = Data(raw.suffix(tailCount))
            } else if !utf8Tail.isEmpty {
                utf8Tail.removeAll()
            }
            return bytes.dropLast(tailCount)
        }
    }

    private static func incompleteUTF8SuffixLength(_ bytes: UnsafeRawBufferPointer) -> Int {
        // A partial scalar occupies at most three bytes at the end of the frame.
        guard !bytes.isEmpty else { return 0 }
        for length in 1...min(3, bytes.count) {
            let start = bytes.count - length
            let lead = bytes[start]
            if (0x80...0xbf).contains(lead) { continue }

            let width: Int
            switch lead {
            case 0xc2...0xdf: width = 2
            case 0xe0...0xef: width = 3
            case 0xf0...0xf4: width = 4
            default: return 0
            }
            guard length < width else { return 0 }
            if length > 1 {
                let second = bytes[start + 1]
                switch lead {
                case 0xe0 where second < 0xa0, 0xed where second > 0x9f,
                     0xf0 where second < 0x90, 0xf4 where second > 0x8f: return 0
                default: break
                }
            }
            return length
        }
        return 0
    }

    private static func inflate(_ payload: Data) throws -> Data {
        try payload.withUnsafeBytes { bytes in
            guard let source = bytes.bindMemory(to: UInt8.self).baseAddress, !bytes.isEmpty else {
                throw MacError.invalidResponse
            }
            let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
            defer { stream.deallocate() }
            guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else {
                throw MacError.invalidResponse
            }
            defer { compression_stream_destroy(stream) }

            let capacity = 32 * 1024
            let destination = UnsafeMutablePointer<UInt8>.allocate(capacity: capacity)
            defer { destination.deallocate() }
            // Compression may read past the DEFLATE terminator. It must need
            // the last byte of this frame to reach the end of the stream.
            stream.pointee.src_ptr = source
            stream.pointee.src_size = bytes.count - 1
            var suppliedLastByte = false
            var output = Data()
            while true {
                let remaining = stream.pointee.src_size
                stream.pointee.dst_ptr = destination
                stream.pointee.dst_size = capacity
                let flags = suppliedLastByte ? Int32(COMPRESSION_STREAM_FINALIZE.rawValue) : 0
                let status = compression_stream_process(stream, flags)
                let produced = capacity - stream.pointee.dst_size
                guard produced <= maxDecompressedBytes - output.count else {
                    throw URLError(.dataLengthExceedsMaximum)
                }
                output.append(destination, count: produced)
                if status == COMPRESSION_STATUS_END {
                    guard suppliedLastByte, stream.pointee.src_size == 0 else { throw MacError.invalidResponse }
                    return output
                }
                guard status == COMPRESSION_STATUS_OK else { throw MacError.invalidResponse }
                if produced == 0, stream.pointee.src_size == remaining {
                    guard !suppliedLastByte, remaining == 0 else { throw MacError.invalidResponse }
                    stream.pointee.src_ptr = source.advanced(by: bytes.count - 1)
                    stream.pointee.src_size = 1
                    suppliedLastByte = true
                }
            }
        }
    }
}

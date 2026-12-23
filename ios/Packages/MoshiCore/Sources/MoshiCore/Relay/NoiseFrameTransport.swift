import Foundation

/// StreamMuxSession owns the adapter and serializes each direction. One WebSocket
/// message can yield zero or more complete mux records. nil denotes a remote FIN.
protocol NoiseFrameTransport: Sendable {
    mutating func sealFrames(_ record: Data) throws -> [Data]
    mutating func openFrames(_ message: Data) throws -> [Data]?
    func close()
}

extension NoiseTransport: NoiseFrameTransport {
    func sealFrames(_ record: Data) throws -> [Data] { [try seal(record)] }
    func openFrames(_ message: Data) throws -> [Data]? { [try open(message)] }
}

struct NoiseIKFrameTransport: NoiseFrameTransport {
    private let session: NoiseIKSession
    private var pending = Data()
    private static let lengths = StreamMuxFrame.header...(StreamMuxFrame.header + StreamMuxFrame.maxPayload)

    init(session: NoiseIKSession) throws {
        guard session.selectedFlags == NoiseIK.flagMuxCore else { throw NoiseIKError.coreUnsupported }
        self.session = session
    }

    func sealFrames(_ record: Data) throws -> [Data] {
        guard Self.lengths.contains(record.count) else { throw StreamMuxError.invalidFrame }
        var bytes = Data(capacity: record.count + 2)
        withUnsafeBytes(of: UInt16(record.count).bigEndian) { bytes.append(contentsOf: $0) }
        bytes.append(record)
        var messages: [Data] = []
        while !bytes.isEmpty {
            let chunk = bytes.prefix(NoiseIK.maxPayload)
            messages.append(try session.seal(.data(chunk)))
            bytes.removeFirst(chunk.count)
        }
        return messages
    }

    mutating func openFrames(_ message: Data) throws -> [Data]? {
        switch try session.open(message) {
        case .keepalive: return []
        case .fin:
            session.close()
            return nil
        case .ready, .readyAck: throw NoiseIKError.invalidMessage
        case .data(let bytes):
            if pending.isEmpty { pending = bytes }
            else { pending.append(bytes) }
        }
        var records: [Data] = []
        while pending.count >= 2 {
            let length = pending.withUnsafeBytes { Int($0.loadUnaligned(as: UInt16.self).bigEndian) }
            guard Self.lengths.contains(length) else { throw StreamMuxError.invalidFrame }
            guard pending.count >= 2 + length else { break }
            records.append(pending.dropFirst(2).prefix(length))
            pending.removeFirst(2 + length)
        }
        return records
    }

    func close() { session.close() }
}

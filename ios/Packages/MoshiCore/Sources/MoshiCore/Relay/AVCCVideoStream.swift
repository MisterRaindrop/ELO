import CoreMedia
import Foundation

public enum AVCCVideoError: Error, Equatable, Sendable {
    case oversizedRecord(UInt32)
    case incompleteRecord
    case malformedConfiguration
    case malformedAccessUnit
    case coreMedia(OSStatus)
}

public struct AVCCVideoRecord: Equatable, Sendable {
    public let flags: UInt32
    public let width: UInt32
    public let height: UInt32
    public let payload: Data
    public var isConfig: Bool { flags & 1 != 0 }
    public var isKeyframe: Bool { flags & 2 != 0 }
}

public struct AVCCRecordParser: Sendable {
    public static let maxRecordBytes = 4_000_000
    private static let headerBytes = 16
    private var header = Data()
    private var payload = Data()
    private var length: Int?

    public init() {}

    public mutating func append(_ input: Data) throws -> [AVCCVideoRecord] {
        var records: [AVCCVideoRecord] = []
        var offset = input.startIndex
        while offset < input.endIndex {
            if length == nil {
                let end = min(input.endIndex, offset + Self.headerBytes - header.count)
                header.append(contentsOf: input[offset..<end])
                offset = end
                guard header.count == Self.headerBytes else { break }
                let count = Self.word(header, at: 0)
                guard count <= Self.maxRecordBytes else {
                    self = Self()
                    throw AVCCVideoError.oversizedRecord(count)
                }
                length = Int(count)
            }
            guard let length else { break }
            let end = min(input.endIndex, offset + length - payload.count)
            payload.append(contentsOf: input[offset..<end])
            offset = end
            if payload.count == length {
                records.append(AVCCVideoRecord(flags: Self.word(header, at: 4), width: Self.word(header, at: 8),
                                               height: Self.word(header, at: 12), payload: payload))
                header.removeAll(keepingCapacity: true)
                payload = Data()
                self.length = nil
            }
        }
        return records
    }

    public func finish() throws {
        guard header.isEmpty else { throw AVCCVideoError.incompleteRecord }
    }

    private static func word(_ bytes: Data, at offset: Int) -> UInt32 {
        UInt32(bytes[offset]) << 24 | UInt32(bytes[offset + 1]) << 16 |
        UInt32(bytes[offset + 2]) << 8 | UInt32(bytes[offset + 3])
    }
}

public struct AVCCConfigParser: Sendable {
    public let nalUnitHeaderLength: Int
    public let sequenceParameterSets: [Data]
    public let pictureParameterSets: [Data]

    public init(_ avcC: Data) throws {
        let bytes = Array(avcC)
        let malformed = AVCCVideoError.malformedConfiguration
        guard bytes.count >= 7, bytes[0] == 1, bytes[4] & 0xfc == 0xfc, bytes[5] & 0xe0 == 0xe0 else {
            throw malformed
        }
        nalUnitHeaderLength = Int(bytes[4] & 3) + 1
        guard nalUnitHeaderLength != 3 else { throw malformed }

        var offset = 6
        func sets(_ count: Int, type: UInt8) throws -> [Data] {
            try (0..<count).map { _ in
                guard bytes.count - offset >= 2 else { throw malformed }
                let length = Int(bytes[offset]) << 8 | Int(bytes[offset + 1])
                offset += 2
                guard length > 0, length <= bytes.count - offset, bytes[offset] & 0x1f == type else {
                    throw malformed
                }
                defer { offset += length }
                return Data(bytes[offset..<(offset + length)])
            }
        }
        sequenceParameterSets = try sets(Int(bytes[5] & 0x1f), type: 7)
        guard !sequenceParameterSets.isEmpty, offset < bytes.count else { throw malformed }
        let count = Int(bytes[offset])
        offset += 1
        pictureParameterSets = try sets(count, type: 8)
        guard !pictureParameterSets.isEmpty else { throw malformed }

        // High profiles can append chroma format, bit depths and SPS extensions.
        if offset < bytes.count {
            let extendedProfiles: [UInt8] = [44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 144]
            guard extendedProfiles.contains(bytes[1]), bytes.count - offset >= 4,
                  bytes[offset] & 0xfc == 0xfc, bytes[offset + 1] & 0xf8 == 0xf8,
                  bytes[offset + 2] & 0xf8 == 0xf8 else { throw malformed }
            let extensionCount = Int(bytes[offset + 3])
            offset += 4
            _ = try sets(extensionCount, type: 13)
            guard offset == bytes.count else { throw malformed }
        }
    }
}

public struct AVCCSampleBufferBuilder {
    public private(set) var formatDescription: CMVideoFormatDescription?
    public private(set) var configEpoch = 0
    public private(set) var awaitingKeyframe = true
    private let clock: () -> CMTime
    private var config: AVCCVideoRecord?
    private var nalUnitHeaderLength = 0
    private var lastPTS = CMTime.invalid

    public init(clock: @escaping () -> CMTime = { CMClockGetTime(CMClockGetHostTimeClock()) }) {
        self.clock = clock
    }

    /// Keep the current format and timestamp across a decoder flush.
    public mutating func reset() { awaitingKeyframe = true }

    public mutating func sampleBuffer(for record: AVCCVideoRecord) throws -> CMSampleBuffer? {
        if record.isConfig {
            try configure(record)
            return nil
        }
        guard let config, let formatDescription, record.width == config.width, record.height == config.height,
              !awaitingKeyframe || record.isKeyframe else { return nil }
        try validateAccessUnit(record.payload)

        var block: CMBlockBuffer?
        let size = record.payload.count
        let allocation = CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil,
            blockLength: size, blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0,
            dataLength: size, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block)
        guard allocation == noErr, let block else { throw AVCCVideoError.coreMedia(allocation) }
        let copy = record.payload.withUnsafeBytes { bytes in
            CMBlockBufferReplaceDataBytes(with: bytes.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: size)
        }
        guard copy == noErr else { throw AVCCVideoError.coreMedia(copy) }

        var pts = clock()
        if lastPTS.isValid, CMTimeCompare(pts, lastPTS) <= 0 {
            pts = CMTimeAdd(lastPTS, CMTime(value: 1, timescale: 1_000_000_000))
        }
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: pts, decodeTimeStamp: .invalid)
        var sampleSize = size
        var sample: CMSampleBuffer?
        let status = CMSampleBufferCreateReady(allocator: kCFAllocatorDefault, dataBuffer: block,
            formatDescription: formatDescription, sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
            sampleSizeEntryCount: 1, sampleSizeArray: &sampleSize, sampleBufferOut: &sample)
        guard status == noErr, let sample else { throw AVCCVideoError.coreMedia(status) }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true) {
            // CoreMedia exposes one mutable attachment dictionary per sample through this CFArray.
            let values = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
            let sync = record.isKeyframe ? kCFBooleanFalse! : kCFBooleanTrue!
            CFDictionarySetValue(values, Unmanaged.passUnretained(kCMSampleAttachmentKey_NotSync).toOpaque(),
                                 Unmanaged.passUnretained(sync).toOpaque())
            CFDictionarySetValue(values, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                                 Unmanaged.passUnretained(kCFBooleanTrue!).toOpaque())
        }
        lastPTS = pts
        awaitingKeyframe = false
        return sample
    }

    private mutating func configure(_ record: AVCCVideoRecord) throws {
        if let config, config.width == record.width, config.height == record.height, config.payload == record.payload { return }
        let parsed = try AVCCConfigParser(record.payload)
        let sets = parsed.sequenceParameterSets + parsed.pictureParameterSets
        // Keep contiguous backing storage alive for the whole CoreMedia call.
        var bytes = Data()
        let offsets = sets.map { set in
            let start = bytes.count
            bytes.append(set)
            return start
        }
        let sizes = sets.map(\.count)
        var description: CMVideoFormatDescription?
        let status = bytes.withUnsafeBytes { (storage: UnsafeRawBufferPointer) in
            let start = storage.bindMemory(to: UInt8.self).baseAddress!
            let pointers = offsets.map { start.advanced(by: $0) }
            return CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: kCFAllocatorDefault,
                parameterSetCount: sets.count, parameterSetPointers: pointers, parameterSetSizes: sizes,
                nalUnitHeaderLength: Int32(parsed.nalUnitHeaderLength), formatDescriptionOut: &description)
        }
        guard status == noErr, let description else { throw AVCCVideoError.coreMedia(status) }
        formatDescription = description
        config = record
        nalUnitHeaderLength = parsed.nalUnitHeaderLength
        configEpoch += 1
        reset()
    }

    private func validateAccessUnit(_ payload: Data) throws {
        guard !payload.isEmpty else { throw AVCCVideoError.malformedAccessUnit }
        var offset = payload.startIndex
        while offset < payload.endIndex {
            guard payload.endIndex - offset >= nalUnitHeaderLength else { throw AVCCVideoError.malformedAccessUnit }
            let end = offset + nalUnitHeaderLength
            let length = payload[offset..<end].reduce(0) { ($0 << 8) | Int($1) }
            guard length > 0, length <= payload.endIndex - end else { throw AVCCVideoError.malformedAccessUnit }
            offset = end + length
        }
    }
}

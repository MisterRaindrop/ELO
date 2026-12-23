import CoreMedia
import Foundation
import Testing
@testable import MoshiCore

struct AVCCVideoStreamTests {
    // A 32x48 H.264 baseline clip encoded from two black frames.
    private let sps = Data([0x67, 0x42, 0xc0, 0x0a, 0xda, 0x27, 0xb0, 0x11, 0, 0, 3,
                            0, 1, 0, 0, 3, 0, 0x1e, 0x8f, 0x12, 0x26, 0xa0])
    private let pps = Data([0x68, 0xce, 0x0f, 0xc8])
    private let idr = Data([0, 0, 0, 14, 0x65, 0x88, 0x84, 0x3a, 0x26, 0x28, 0, 9, 2, 0xc9, 0xd7, 0x5d, 0x75, 0xe0])
    private let delta = Data([0, 0, 0, 5, 0x41, 0x9a, 0x20, 0x2e, 0x8f])
    private var avcC: Data {
        Data([1, 0x42, 0xc0, 0x0a, 0xff, 0xe1, 0, UInt8(sps.count)]) + sps + Data([1, 0, UInt8(pps.count)]) + pps
    }

    @Test func parsesEverySplitAndMultipleRecords() throws {
        let expected = [record(1, avcC), record(2, idr), record(0, delta), record(0, Data())]
        let wire = expected.reduce(into: Data()) { $0.append(packet($1)) }
        var bytewise = AVCCRecordParser()
        var output: [AVCCVideoRecord] = []
        for byte in wire { output += try bytewise.append(Data([byte])) }
        try bytewise.finish()
        #expect(output == expected)
        for offset in 0...wire.count {
            var parser = AVCCRecordParser()
            let first = try parser.append(wire.prefix(offset))
            let second = try parser.append(wire.dropFirst(offset))
            #expect(first + second == expected)
            try parser.finish()
        }
    }

    @Test(arguments: [1, 2])
    func validatesAccessUnitsWithShortNALLengths(_ length: Int) throws {
        var config = avcC
        config[4] = 0xfc | UInt8(length - 1)
        var builder = AVCCSampleBufferBuilder()
        _ = try builder.sampleBuffer(for: record(1, config))
        let shortIDR = Data(idr.dropFirst(4 - length))
        let decoded = try builder.sampleBuffer(for: record(2, shortIDR))
        let sample = try #require(decoded)
        #expect(CMSampleBufferGetTotalSampleSize(sample) == shortIDR.count)
        #expect(throws: AVCCVideoError.malformedAccessUnit) {
            try builder.sampleBuffer(for: record(2, shortIDR.dropLast()))
        }
    }

    @Test func acceptsMultipleSPSAndPPS() throws {
        let spsEntry = Data([0, UInt8(sps.count)]) + sps
        let ppsEntry = Data([0, UInt8(pps.count)]) + pps
        let config = Data([1, 0x42, 0xc0, 0x0a, 0xff, 0xe2]) + spsEntry + spsEntry + Data([2]) + ppsEntry + ppsEntry
        let parsed = try AVCCConfigParser(config)
        #expect(parsed.sequenceParameterSets == [sps, sps])
        #expect(parsed.pictureParameterSets == [pps, pps])
        var builder = AVCCSampleBufferBuilder()
        _ = try builder.sampleBuffer(for: record(1, config))
        #expect(try builder.sampleBuffer(for: record(2, idr)) != nil)
    }

    @Test func failedConfigurePreservesThePreviousFormatAndDecodeState() throws {
        var builder = AVCCSampleBufferBuilder()
        _ = try builder.sampleBuffer(for: record(1, avcC))
        #expect(try builder.sampleBuffer(for: record(2, idr)) != nil)
        let previous = try #require(builder.formatDescription)
        var invalid = avcC
        invalid[4] = 0xfe
        #expect(throws: AVCCVideoError.malformedConfiguration) {
            try builder.sampleBuffer(for: record(1, invalid, width: 48, height: 32))
        }
        #expect(builder.formatDescription === previous)
        #expect(builder.configEpoch == 1)
        #expect(!builder.awaitingKeyframe)
        #expect(try builder.sampleBuffer(for: record(0, delta)) != nil)
    }

    @Test func enforcesTheWireLimitAndRejectsTruncatedRecords() throws {
        let limit = AVCCRecordParser.maxRecordBytes
        var parser = AVCCRecordParser()
        let maximum = record(0, Data(repeating: 5, count: limit))
        #expect(try parser.append(packet(maximum)) == [maximum])
        let header = words(UInt32(limit + 1), 2, 32, 48)
        #expect(try parser.append(header.prefix(15)).isEmpty)
        #expect(throws: AVCCVideoError.oversizedRecord(UInt32(limit + 1))) { try parser.append(header.suffix(1)) }
        for length in [1, 15, 16, 17] {
            var truncated = AVCCRecordParser()
            #expect(try truncated.append(packet(record(2, idr)).prefix(length)).isEmpty)
            #expect(throws: AVCCVideoError.incompleteRecord) { try truncated.finish() }
        }
    }

    @Test func parsesParameterSetsAndRejectsMalformedConfigurations() throws {
        let parsed = try AVCCConfigParser(avcC)
        #expect(parsed.nalUnitHeaderLength == 4)
        #expect(parsed.sequenceParameterSets == [sps])
        #expect(parsed.pictureParameterSets == [pps])
        for length in 0..<avcC.count {
            #expect(throws: AVCCVideoError.malformedConfiguration) { try AVCCConfigParser(avcC.prefix(length)) }
        }
        for (offset, byte): (Int, UInt8) in [(0, 2), (4, 0xfe), (5, 0xe0), (7, 0xff), (8, 0x68)] {
            var bad = avcC
            bad[offset] = byte
            #expect(throws: AVCCVideoError.malformedConfiguration) { try AVCCConfigParser(bad) }
        }
        var extended = avcC
        extended[1] = 100
        extended.append(contentsOf: [0xfd, 0xf8, 0xf8, 0])
        #expect(try AVCCConfigParser(extended).pictureParameterSets == [pps])
        #expect(throws: AVCCVideoError.malformedConfiguration) { try AVCCConfigParser(extended.dropLast()) }
    }

    @Test func producesCoreMediaSamplesWithTimingAndSyncAttachments() throws {
        let start = CMTime(seconds: 5, preferredTimescale: 1_000)
        var builder = AVCCSampleBufferBuilder(clock: { start })
        #expect(try builder.sampleBuffer(for: record(2, idr)) == nil)
        #expect(try builder.sampleBuffer(for: record(1, avcC)) == nil)
        let format = try #require(builder.formatDescription)
        #expect(CMFormatDescriptionGetMediaSubType(format) == kCMVideoCodecType_H264)
        #expect(CMVideoFormatDescriptionGetDimensions(format).width == 32)
        #expect(CMVideoFormatDescriptionGetDimensions(format).height == 48)
        #expect(try builder.sampleBuffer(for: record(0, delta)) == nil)
        let keySample = try builder.sampleBuffer(for: record(2, idr))
        let deltaSample = try builder.sampleBuffer(for: record(0, delta))
        let key = try #require(keySample)
        let p = try #require(deltaSample)
        #expect(key.presentationTimeStamp == start)
        #expect(CMTimeCompare(p.presentationTimeStamp, key.presentationTimeStamp) > 0)
        for (sample, payload, notSync) in [(key, idr, false), (p, delta, true)] {
            let block = try #require(sample.dataBuffer)
            var bytes = Data(count: payload.count)
            let status = bytes.withUnsafeMutableBytes { storage in
                CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: payload.count, destination: storage.baseAddress!)
            }
            #expect(status == noErr)
            #expect(bytes == payload)
            let attachments = try #require(CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[String: Bool]])
            #expect(attachments.first?[kCMSampleAttachmentKey_NotSync as String] == notSync)
        }
        #expect(throws: AVCCVideoError.malformedAccessUnit) {
            try builder.sampleBuffer(for: record(0, delta.dropLast()))
        }
    }

    @Test func waitsForAKeyframeOfTheCurrentEpochAfterRotationAndReset() throws {
        var builder = AVCCSampleBufferBuilder()
        _ = try builder.sampleBuffer(for: record(1, avcC))
        #expect(builder.configEpoch == 1)
        #expect(try builder.sampleBuffer(for: record(2, idr)) != nil)
        _ = try builder.sampleBuffer(for: record(3, avcC))
        #expect(builder.configEpoch == 1)
        builder.reset()
        #expect(builder.awaitingKeyframe)
        #expect(try builder.sampleBuffer(for: record(0, delta)) == nil)
        #expect(try builder.sampleBuffer(for: record(2, idr)) != nil)

        _ = try builder.sampleBuffer(for: record(1, avcC, width: 48, height: 32))
        #expect(builder.configEpoch == 2)
        #expect(try builder.sampleBuffer(for: record(2, idr)) == nil)
        #expect(try builder.sampleBuffer(for: record(0, delta, width: 48, height: 32)) == nil)
        #expect(try builder.sampleBuffer(for: record(2, idr, width: 48, height: 32)) != nil)
        #expect(!builder.awaitingKeyframe)

        var changed = avcC
        changed[3] += 1
        _ = try builder.sampleBuffer(for: record(1, changed, width: 48, height: 32))
        #expect(builder.configEpoch == 3)
        #expect(builder.awaitingKeyframe)
    }

    private func record(_ flags: UInt32, _ payload: Data, width: UInt32 = 32, height: UInt32 = 48) -> AVCCVideoRecord {
        AVCCVideoRecord(flags: flags, width: width, height: height, payload: payload)
    }

    private func packet(_ record: AVCCVideoRecord) -> Data {
        words(UInt32(record.payload.count), record.flags, record.width, record.height) + record.payload
    }

    private func words(_ values: UInt32...) -> Data {
        values.reduce(into: Data()) { data, value in
            withUnsafeBytes(of: value.bigEndian) { data.append(contentsOf: $0) }
        }
    }
}

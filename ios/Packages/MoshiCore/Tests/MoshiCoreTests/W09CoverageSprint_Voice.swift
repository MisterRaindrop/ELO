import Foundation
import Testing
@testable import MoshiCore

struct W09VoiceTests {
    @Test func legacySettingsAndHotwordSourcesRespectBudget() throws {
        var p = try JSONDecoder().decode(VoicePreferences.self, from: Data(#"{"model":"1.0"}"#.utf8))
        #expect(p.mode == .auto && p.resourceID == "volc.bigasr.sauc.duration")
        #expect(VoiceMode.allCases.map(\.id) == ["auto", "online", "offline"])
        #expect(VoiceMode.allCases.map(\.title) == ["自动", "只用在线", "只用离线"])
        p.autoCommands = false
        p.myWords = [String(repeating: "声", count: 64), String(repeating: "词", count: 37)]
        let plan = HotwordPlan(preferences: p, context: VoiceContext(recentText: "a.b src/util.swift SRC/util.swift"))
        #expect(plan.sent == [p.myWords[0], "SRC/util.swift"])
        #expect(plan.overflowed && plan.used <= HotwordPlan.budget)
        var transcript = SegmentedTranscript()
        transcript.update("first sentence")
        #expect(transcript.update("new") == "first sentence new")
        #expect(transcript.update("ne") == "first sentence ne")
    }

    @Test func truncatedHeadersAndPayloadsFailBeforeDecoding() throws {
        for frame in [Data(), Data([0x11, 0x91, 0, 0, 0]), Data([0x11, 0x90, 0, 0, 0, 0, 0, 2, 1]),
                      Data([0x11, 0x90, 1, 0, 0, 0, 0, 1, 7])] {
            #expect(throws: VolcanoFrame.DecodeError.short, "\(Array(frame))") { try VolcanoFrame.decode(frame) }
        }
        #expect(VolcanoFrame.DecodeError.short.errorDescription?.contains("不完整") == true)
        for flag: UInt8 in [2, 4] {
            let empty = VolcanoFrame.frame(.response, flags: flag, json: true, payload: Data())
            #expect(try VolcanoFrame.decode(empty) == .init(text: "", settled: "", isFinal: true))
        }
    }

    @Test func compressedServerErrorsAndTextFallbacksPreserveDiagnostic() {
        let code = Data([0x11, 0xf0, 0x11, 0, 0, 0, 0, 42])
        let message = storedBlock(Data(#"{"error":"busy"}"#.utf8))
        let frame = code + Data([0, 0, 0, UInt8(message.count)]) + message
        let busy = VolcanoFrame.DecodeError.server(code: 42, message: "busy")
        #expect(throws: busy) { try VolcanoFrame.decode(frame) }
        #expect(busy.errorDescription == "busy（42）")
        let missing = VolcanoFrame.DecodeError.server(code: nil, message: "火山返回了错误")
        #expect(throws: missing) { try VolcanoFrame.decode(Data([0x11, 0xf0, 0, 0])) }
        #expect(missing.errorDescription == "火山返回了错误")
        let plain = Data([0x11, 0xf0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 5]) + Data(" try ".utf8)
        #expect(throws: VolcanoFrame.DecodeError.server(code: 1, message: "try")) { try VolcanoFrame.decode(plain) }
    }

    @Test func inflaterReadsMultiplePagesAndSkipsOptionalGzipFields() {
        let bytes = Data(repeating: 0x41, count: 40_000)
        let raw = storedBlock(bytes)
        #expect(VolcanoFrame.gunzip(raw) == bytes)
        #expect(VolcanoFrame.gunzip(Data([0x78, 0x01]) + raw) == bytes)
        #expect(VolcanoFrame.gunzip(Data()) == Data())
        let header = Data([0x1f, 0x8b, 8, 0x1e, 0, 0, 0, 0, 0, 0])
        #expect(VolcanoFrame.gunzip(header) == nil)
        for length: UInt16 in [3, 511] {
            let extra = Data([UInt8(truncatingIfNeeded: length), UInt8(length >> 8)]) + Data(repeating: 0, count: Int(length))
            let fields = Data("audio\0test\0".utf8) + Data([0, 0])
            let inflated = VolcanoFrame.gunzip(header + extra + fields + raw)
            #expect(inflated?.count == bytes.count)
            #expect(inflated == bytes)
        }
    }

    // One final, uncompressed DEFLATE block, followed by LEN and its one's complement.
    private func storedBlock(_ body: Data) -> Data {
        let size = UInt16(body.count)
        let lo = UInt8(truncatingIfNeeded: size), hi = UInt8(size >> 8)
        return Data([1, lo, hi, ~lo, ~hi]) + body
    }
}

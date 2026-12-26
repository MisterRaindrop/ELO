import Foundation
import Testing
@testable import MoshiCore

@Suite struct VolcanoFrameTests {
    @Test func requestAndAudioFramesFollowTheDocumentedLayout() throws {
        let payload = Data("{}".utf8)
        let request = VolcanoFrame.request(payload)
        #expect(Array(request.prefix(8)) == [0x11, 0x10, 0x10, 0x00, 0, 0, 0, 2])
        #expect(request.dropFirst(8) == payload)

        let audio = VolcanoFrame.audio(Data([1, 2, 3]), last: false)
        #expect(Array(audio) == [0x11, 0x20, 0x00, 0x00, 0, 0, 0, 3, 1, 2, 3])
        let last = VolcanoFrame.audio(Data(), last: true)
        #expect(Array(last) == [0x11, 0x22, 0x00, 0x00, 0, 0, 0, 0])
    }

    @Test func responsesWithASequenceNumberAndGzipDecode() throws {
        let json = #"{"result":{"text":"帮我跑 cargo test","utterances":[{"text":"帮我跑","definite":true},{"text":" cargo test","definite":false}]}}"#
        let gz = try #require(Self.gzip(Data(json.utf8)))
        var frame = Data([0x11, 0x91, 0x11, 0x00, 0, 0, 0, 7])
        var size = UInt32(gz.count).bigEndian
        withUnsafeBytes(of: &size) { frame.append(contentsOf: $0) }
        frame.append(gz)
        let response = try VolcanoFrame.decode(frame)
        #expect(response == .init(text: "帮我跑 cargo test", settled: "帮我跑", isFinal: false))

        // The last response: negative sequence flag; `result` as a list.
        let final = #"{"result":[{"text":"好了"}]}"#
        var last = Data([0x11, 0x93, 0x10, 0x00, 0xff, 0xff, 0xff, 0xf8, 0, 0, 0, UInt8(final.utf8.count)])
        last.append(Data(final.utf8))
        #expect(try VolcanoFrame.decode(last) == .init(text: "好了", settled: "", isFinal: true))
    }

    @Test func serverErrorsCarryTheirCodeAndMessage() {
        let message = #"{"message":"quota exceeded"}"#
        var frame = Data([0x11, 0xF0, 0x10, 0x00, 0x02, 0xFA, 0xF0, 0x80, 0, 0, 0, UInt8(message.utf8.count)])
        frame.append(Data(message.utf8))
        #expect(throws: VolcanoFrame.DecodeError.server(code: 0x02FAF080, message: "quota exceeded")) { try VolcanoFrame.decode(frame) }
    }

    @Test func theFirstRequestCarriesSwitchesWordsAndContext() throws {
        var p = VoicePreferences()
        p.myWords = ["df_core"]; p.autoCommands = false; p.twoPass = false; p.boostingTableID = " table-1 "
        let plan = HotwordPlan(preferences: p, context: VoiceContext(names: ["个人助手"], agentLine: "要我跑 cargo test 吗？"))
        let data = VolcanoFrame.requestPayload(uid: "phone", preferences: p, plan: plan)
        let body = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        let audio = try #require(body["audio"] as? [String: Any])
        #expect(audio["rate"] as? Int == 16000 && audio["format"] as? String == "pcm")
        let request = try #require(body["request"] as? [String: Any])
        #expect(request["enable_nonstream"] as? Bool == false)
        let corpus = try #require(request["corpus"] as? [String: Any])
        #expect(corpus["boosting_table_id"] as? String == "table-1")
        let context = try #require(try JSONSerialization.jsonObject(with: Data((corpus["context"] as? String ?? "").utf8)) as? [String: Any])
        #expect((context["hotwords"] as? [[String: String]])?.map { $0["word"] } == ["df_core", "个人助手"])
        #expect((context["context_data"] as? [[String: String]])?.first?["text"] == "要我跑 cargo test 吗？")
    }

    private static func gzip(_ data: Data) -> Data? {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("p")
        guard (try? data.write(to: file)) != nil else { return nil }
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/gzip")
        task.arguments = ["-n", file.path]
        guard (try? task.run()) != nil else { return nil }
        task.waitUntilExit()
        return try? Data(contentsOf: dir.appendingPathComponent("p.gz"))
    }
}

@Suite struct HotwordPlanTests {
    @Test func myWordsComeFirstAndTheBudgetCutsFromTheEnd() {
        var p = VoicePreferences()
        p.myWords = ["df_core", "Datafusion", "df_core"]
        p.agentContext = false
        let recent = "modified: src/main/terminal/AgentTerminal.ts and mobile-session-chat, waiting_permission " + (1...40).map { "word_\($0)" }.joined(separator: " ")
        let plan = HotwordPlan(preferences: p, context: VoiceContext(names: ["个人助手"], recentText: recent))
        #expect(plan.words.prefix(3).map(\.text) == ["df_core", "Datafusion", "个人助手"])
        #expect(plan.words.filter { $0.text == "df_core" }.count == 1)
        #expect(plan.used <= HotwordPlan.budget)
        #expect(plan.overflowed)
        #expect(plan.words.first { !$0.fits } != nil)
        // Newest words first among the recent ones.
        #expect(plan.words.first { $0.source == .recent }?.text == "word_40")
    }

    @Test func theAgentLineKeepsItsEndAndAThirdOfTheBudget() {
        var p = VoicePreferences(); p.autoCommands = false
        let line = String(repeating: "很长的上下文", count: 20) + "最后一句"
        let plan = HotwordPlan(preferences: p, context: VoiceContext(agentLine: line))
        let context = plan.context ?? ""
        #expect(context.hasSuffix("最后一句"))
        #expect(HotwordPlan.tokens(context) <= HotwordPlan.budget / 3)
    }

    @Test func codeWordsAreIdentifiersNotPlainWords() {
        let words = HotwordPlan.codeWords(in: "run npm run package:mac then open AgentTerminal.ts, the df_core crate and moshiHub; plain words stay out")
        #expect(words.contains("AgentTerminal.ts"))
        #expect(words.contains("df_core"))
        #expect(words.contains("package:mac"))
        #expect(words.contains("moshiHub"))
        #expect(!words.contains("plain"))
    }

    @Test func tokensCountChineseByCharacterAndLatinByThrees() {
        #expect(HotwordPlan.tokens("个人助手") == 4)
        #expect(HotwordPlan.tokens("cargo") == 2)
        #expect(HotwordPlan.tokens("df_core") == 3)
    }

    @Test func olderSettingsDecodeWithDefaults() throws {
        // The first version stored `release: send` as its default; letting go now fills the input box.
        let p = try JSONDecoder().decode(VoicePreferences.self, from: Data(#"{"mode":"offline","release":"send"}"#.utf8))
        #expect(p.mode == .offline && p.twoPass && p.afterRelease == .draft)
        #expect(p.triggerStyle == .hold && !p.talkBar)
        #expect(p.resourceID == "volc.seedasr.sauc.duration")
    }

    @Test func triggerStyleAndTalkBarRoundTrip() throws {
        var p = VoicePreferences()
        p.triggerStyle = .tap
        p.talkBar = true
        p.afterRelease = .send
        let encoded = try JSONEncoder().encode(p)
        let decoded = try JSONDecoder().decode(VoicePreferences.self, from: encoded)
        #expect(decoded.triggerStyle == .tap)
        #expect(decoded.talkBar == true)
        #expect(decoded.afterRelease == .send)
    }
}

@Suite struct SegmentedTranscriptTests {
    @Test func aPauseKeepsWhatWasSaidBeforeIt() {
        var t = SegmentedTranscript()
        for partial in ["帮我", "帮我把 cargo", "帮我把 cargo test 跑一下"] { t.update(partial) }
        #expect(t.update("") == "帮我把 cargo test 跑一下")
        t.update("失败")
        #expect(t.update("失败的话把报错贴给我") == "帮我把 cargo test 跑一下失败的话把报错贴给我")
        #expect(t.update("") == "帮我把 cargo test 跑一下失败的话把报错贴给我")
    }

    @Test func revisionsWithinAStretchAreNotPauses() {
        var t = SegmentedTranscript()
        t.update("帮我吧 cargo test")
        #expect(t.update("帮我把 cargo test") == "帮我把 cargo test")
        #expect(t.committed.isEmpty)
    }

    @Test func englishStretchesGetASpace() {
        var t = SegmentedTranscript()
        t.update("run cargo test")
        t.update("")
        #expect(t.update("then push") == "run cargo test then push")
    }
}

@Suite struct VoiceZoneTests {
    @Test func theArcSendsTheLeftCancelsTheRightEdits() {
        #expect(VoiceZone.at(x: 200, y: 800, width: 390, height: 844, canEdit: true) == .send)
        #expect(VoiceZone.at(x: 60, y: 600, width: 390, height: 844, canEdit: true) == .cancel)
        #expect(VoiceZone.at(x: 330, y: 600, width: 390, height: 844, canEdit: true) == .edit)
        #expect(VoiceZone.at(x: 330, y: 600, width: 390, height: 844, canEdit: false) == .cancel)
    }
}

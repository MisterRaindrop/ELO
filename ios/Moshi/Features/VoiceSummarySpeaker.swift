import AVFoundation
import Foundation
import NaturalLanguage
import Observation

extension Notification.Name {
    static let moshiVoiceSummarySpeakingChanged = Notification.Name("moshi.voiceSummary.speakingChanged")
}

enum VoiceSummaryFormatter {
    fileprivate static let codePlaceholder = "已附代码片段"

    @concurrent fileprivate static func prepareForPlayback(_ markdown: String) async -> String {
        guard !Task.isCancelled else { return "" }
        return summarize(markdown)
    }

    static func summarize(_ markdown: String, maxCharacters: Int = 220) -> String {
        guard maxCharacters > 0, let parsed = try? AttributedString(markdown: markdown) else { return "" }

        var text = ""
        var previousBlock: Int?
        var mentionedCode = false
        for run in parsed.runs {
            let block = run.presentationIntent?.components.first
            if let block, case .codeBlock = block.kind {
                if !mentionedCode {
                    text += " \(codePlaceholder) "
                    mentionedCode = true
                }
            } else {
                if previousBlock != block?.identity { text += " " }
                text += String(parsed[run.range].characters)
            }
            previousBlock = block?.identity
        }

        let clean = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard clean.count > maxCharacters else { return clean }

        let limit = clean.index(clean.startIndex, offsetBy: maxCharacters)
        let tokenizer = NLTokenizer(unit: .sentence)
        tokenizer.string = clean
        var sentenceEnd: String.Index?
        tokenizer.enumerateTokens(in: clean.startIndex..<clean.endIndex) { range, _ in
            let sentence = clean[range].trimmingCharacters(in: .whitespaces)
            let end = clean.index(range.lowerBound, offsetBy: sentence.count)
            guard end <= limit else { return false }
            sentenceEnd = end
            return true
        }
        if let sentenceEnd { return String(clean[..<sentenceEnd]) }

        let prefix = clean.prefix(maxCharacters - 1)
        let next = clean[prefix.endIndex]
        if let lastSpace = prefix.lastIndex(of: " "), !next.isWhitespace, prefix.last != " " {
            return String(prefix[..<lastSpace]) + "…"
        }
        return prefix.trimmingCharacters(in: .whitespaces) + "…"
    }
}

@MainActor @Observable
final class VoiceSummarySpeaker: NSObject, AVSpeechSynthesizerDelegate {
    static let shared = VoiceSummarySpeaker()
    private static let autoSpeakKey = "moshi.voiceSummary.autoSpeakEnabled"

    var autoSpeakEnabled: Bool {
        didSet { UserDefaults.standard.set(autoSpeakEnabled, forKey: Self.autoSpeakKey) }
    }
    private(set) var isSpeaking = false
    private(set) var lastSpokenText: String?

    @ObservationIgnored private let synthesizer = AVSpeechSynthesizer()
    @ObservationIgnored private var currentUtterance: AVSpeechUtterance?
    @ObservationIgnored private var pendingSummary: Task<Void, Never>?

    override init() {
        autoSpeakEnabled = UserDefaults.standard.bool(forKey: Self.autoSpeakKey)
        super.init()
        synthesizer.delegate = self
        // Let synthesis manage a separate, ducking session so playback and
        // Bluetooth HFP capture keep their existing AVAudioSession settings.
        synthesizer.usesApplicationAudioSession = false
    }

    func speakSummary(of markdown: String) {
        pendingSummary?.cancel()
        pendingSummary = Task { @MainActor [weak self] in
            let summary = await VoiceSummaryFormatter.prepareForPlayback(markdown)
            guard !Task.isCancelled, let self else { return }
            pendingSummary = nil
            speak(summary)
        }
    }

    private func speak(_ summary: String) {
        guard !summary.isEmpty else { return }

        let prose = summary.replacingOccurrences(of: VoiceSummaryFormatter.codePlaceholder, with: "")
            .trimmingCharacters(in: .whitespaces)
        let spokenLanguage = prose.isEmpty || prose.range(of: #"\p{Han}"#, options: .regularExpression) != nil
            ? "zh-CN" : "en-US"
        let utterance = AVSpeechUtterance(string: summary)
        utterance.voice = AVSpeechSynthesisVoice(language: spokenLanguage)
        // Keep capture paused while replacing an utterance already in progress.
        cancelUtterance()
        currentUtterance = utterance
        lastSpokenText = summary
        setSpeaking(true)
        synthesizer.speak(utterance)
    }

    func stop() {
        pendingSummary?.cancel()
        pendingSummary = nil
        cancelUtterance()
        setSpeaking(false)
    }

    private func cancelUtterance() {
        currentUtterance = nil
        synthesizer.stopSpeaking(at: .immediate)
    }

    private func setSpeaking(_ speaking: Bool) {
        guard isSpeaking != speaking else { return }
        isSpeaking = speaking
        NotificationCenter.default.post(name: .moshiVoiceSummarySpeakingChanged,
                                        object: self, userInfo: ["speaking": isSpeaking])
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        finishUtterance(ObjectIdentifier(utterance))
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        finishUtterance(ObjectIdentifier(utterance))
    }

    private nonisolated func finishUtterance(_ id: ObjectIdentifier) {
        Task { @MainActor [weak self] in
            guard let self, let currentUtterance, ObjectIdentifier(currentUtterance) == id else { return }
            self.currentUtterance = nil
            setSpeaking(false)
        }
    }
}

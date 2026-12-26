import Foundation

public struct TerminalEchoPrediction: Equatable, Sendable {
    public let text: String
    public let epoch: UInt64
    public let isActive: Bool
}

public struct TerminalEchoPredictor: Sendable {
    private struct PredictedKeystroke: Sendable {
        let text: String
        let timestamp: Date
        let isBackspace: Bool
    }

    private enum EscapeState: Sendable {
        case text, escape, escapeIntermediate, csi, osc, oscEscape
    }

    private enum EraseEcho: Sendable {
        case none, afterBackspace, afterSpace
    }

    private static let maxInputCharacters = 64
    private static let maxPendingCharacters = 128
    private static let maxPendingKeystrokes = 2 * maxPendingCharacters
    private static let passwordHints = ["password:", "passphrase", "pin:", "密码"].map { Array($0.unicodeScalars) }
    private static let longestPasswordHint = passwordHints.map(\.count).max()!

    private var pending: [PredictedKeystroke] = []
    private var nextEchoScalar: String.Index?
    private var epoch: UInt64 = 0
    private var alternateScreen = false
    private var passwordSuspected = false
    // The rolling suffix survives packet and escape boundaries. Matching a hint
    // never needs to allocate or lowercase a String on the output path.
    private var promptSuffix = [Unicode.Scalar](repeating: "\0", count: longestPasswordHint)
    private var suffixEnd = 0
    private var suffixCount = 0
    private var carriageReturnWhileLocked = false
    private var escapeState = EscapeState.text
    private var eraseEcho = EraseEcho.none

    public init() {}

    /// Starts a new prediction epoch while preserving the current suppression modes.
    public mutating func reset() {
        clearPredictions()
        suffixCount = 0
        carriageReturnWhileLocked = false
        escapeState = .text
    }

    public mutating func setAlternateScreen(_ enabled: Bool) {
        guard alternateScreen != enabled else { return }
        alternateScreen = enabled
        if enabled { reset() }
    }

    public mutating func predictInput(_ input: String) -> TerminalEchoPrediction {
        guard !alternateScreen, !passwordSuspected, !input.isEmpty else { return prediction }

        let now = Date.now
        if input == "\u{7f}" || input == "\u{08}" {
            if prediction.isActive, pending.count < Self.maxPendingKeystrokes {
                pending.append(PredictedKeystroke(text: "", timestamp: now, isBackspace: true))
            } else {
                clearPredictions()
            }
            return prediction
        }

        let characters = input.prefix(Self.maxInputCharacters + 1)
        guard characters.count <= Self.maxInputCharacters,
              pending.count + characters.count <= Self.maxPendingKeystrokes,
              pending.lazy.filter({ !$0.isBackspace }).count + characters.count <= Self.maxPendingCharacters,
              characters.unicodeScalars.allSatisfy(Self.isPrintable) else {
            clearPredictions()
            return prediction
        }

        pending.append(contentsOf: characters.map { PredictedKeystroke(text: String($0), timestamp: now, isBackspace: false) })
        return prediction
    }

    /// Keep the password gate current if the user enables predictions at an
    /// existing prompt. In plain output a linefeed discards all earlier hints.
    /// Escape strings can contain linefeeds, so use the full state machine there.
    public mutating func observePromptWhileDisabled(_ output: String) {
        if escapeState == .text, !output.utf8.contains(0x1b), !output.utf8.contains(0xc2) {
            var line = output.utf8[...]
            if let lf = line.lastIndex(of: 10) {
                inspectPrompt("\n")
                line = line[line.index(after: lf)...]
            }
            if suffixCount == 0, !carriageReturnWhileLocked, !passwordSuspected,
               !line.contains(0x70), !line.contains(0x50), !line.contains(0xe5) { return }
            for scalar in String(decoding: line, as: UTF8.self).unicodeScalars { inspectPrompt(scalar) }
        } else {
            for scalar in output.unicodeScalars {
                if let plain = stripEscape(scalar) { inspectPrompt(plain) }
            }
        }
    }

    public mutating func observeServerOutput(_ output: String) -> TerminalEchoPrediction {
        for scalar in output.unicodeScalars {
            guard let plain = stripEscape(scalar) else { continue }
            inspectPrompt(plain)
            if !pending.isEmpty || eraseEcho != .none { confirmEcho(plain) }
        }
        return prediction
    }

    public mutating func expireStale(now: Date = .now, maxAge: TimeInterval = 2.0) -> TerminalEchoPrediction {
        // Later predictions depend on the earlier ones still in the queue.
        if let oldest = pending.first, now.timeIntervalSince(oldest.timestamp) >= maxAge {
            clearPredictions()
        }
        return prediction
    }

    private var prediction: TerminalEchoPrediction {
        var text = ""
        for (offset, keystroke) in pending.enumerated() {
            if keystroke.isBackspace {
                if !text.isEmpty { text.removeLast() }
            } else if offset == 0, let nextEchoScalar {
                text += String(keystroke.text.unicodeScalars[nextEchoScalar...])
            } else {
                text += keystroke.text
            }
        }
        return TerminalEchoPrediction(text: text, epoch: epoch, isActive: !text.isEmpty)
    }

    private mutating func clearPredictions() {
        pending.removeAll(keepingCapacity: true)
        nextEchoScalar = nil
        eraseEcho = .none
        epoch &+= 1
    }

    private static func isPrintable(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .control, .lineSeparator, .paragraphSeparator: return false
        case .format: return scalar == "\u{200c}" || scalar == "\u{200d}"
        default: return true
        }
    }

    private mutating func confirmEcho(_ scalar: Unicode.Scalar) {
        // Line disciplines commonly echo a delete as BS + space + BS.
        // Keep a possible space on hold until it can be distinguished from typed input.
        let previousErase = eraseEcho
        eraseEcho = .none
        switch previousErase {
        case .afterBackspace where scalar == " ":
            eraseEcho = .afterSpace
            return
        case .afterSpace where scalar == "\u{08}": return
        case .afterSpace: confirmKeystroke(" ")
        default: break
        }
        confirmKeystroke(scalar)
    }

    private mutating func confirmKeystroke(_ scalar: Unicode.Scalar) {
        guard let first = pending.first else { return }
        if first.isBackspace {
            guard scalar == "\u{08}" || scalar == "\u{7f}" else { clearPredictions(); return }
            pending.removeFirst()
            if scalar == "\u{08}" { eraseEcho = .afterBackspace }
            return
        }

        let scalars = first.text.unicodeScalars
        let index = nextEchoScalar ?? scalars.startIndex
        guard scalars[index] == scalar else { clearPredictions(); return }
        let next = scalars.index(after: index)
        if next == scalars.endIndex {
            pending.removeFirst()
            nextEchoScalar = nil
        } else {
            nextEchoScalar = next
        }
    }

    private mutating func inspectPrompt(_ scalar: Unicode.Scalar) {
        if scalar == "\n" || scalar == "\r" {
            suffixCount = 0
            if scalar == "\n" { passwordSuspected = false }
            carriageReturnWhileLocked = passwordSuspected && scalar == "\r"
            return
        }

        let previous = suffixCount == 0 ? nil : suffixScalar(back: 1)
        let lower = (65...90).contains(scalar.value) ? Unicode.Scalar(scalar.value + 32)! : scalar
        // No possible match until the first letter. A locked prompt must
        // still remember shell markers across a carriage return.
        if suffixCount == 0, !carriageReturnWhileLocked, lower != "p", lower != "密" { return }
        promptSuffix[suffixEnd] = lower
        suffixEnd += 1
        if suffixEnd == promptSuffix.count { suffixEnd = 0 }
        suffixCount = min(suffixCount + 1, promptSuffix.count)
        if (lower == ":" || lower == "e" || lower == "码"), matchesPasswordHint() {
            if !passwordSuspected { clearPredictions() }
            passwordSuspected = true
            carriageReturnWhileLocked = false
        }
        // A shell can redraw its prompt on the same row after a carriage return.
        if carriageReturnWhileLocked, scalar == " ", let previous, "$#%>".unicodeScalars.contains(previous) {
            passwordSuspected = false
            carriageReturnWhileLocked = false
        }
    }

    private func suffixScalar(back: Int) -> Unicode.Scalar {
        let index = suffixEnd - back
        return promptSuffix[index < 0 ? index + promptSuffix.count : index]
    }

    private func matchesPasswordHint() -> Bool {
        Self.passwordHints.contains { hint in
            guard suffixCount >= hint.count else { return false }
            return hint.indices.allSatisfy { suffixScalar(back: hint.count - $0) == hint[$0] }
        }
    }

    private mutating func stripEscape(_ scalar: Unicode.Scalar) -> Unicode.Scalar? {
        switch escapeState {
        case .text:
            switch scalar.value {
            case 0x1b: escapeState = .escape
            case 0x9b: escapeState = .csi
            case 0x9d: escapeState = .osc
            default: return scalar
            }
        case .escape:
            switch scalar.value {
            case 0x1b: break
            case 0x20...0x2f: escapeState = .escapeIntermediate
            case 0x5b: escapeState = .csi
            case 0x5d: escapeState = .osc
            default: escapeState = .text
            }
        case .escapeIntermediate:
            if !(0x20...0x2f).contains(scalar.value) { escapeState = .text }
        case .csi:
            if scalar == "\u{1b}" { escapeState = .escape }
            else if (0x40...0x7e).contains(scalar.value) { escapeState = .text }
        case .osc, .oscEscape:
            if scalar == "\u{07}" || scalar == "\u{9c}" || (escapeState == .oscEscape && scalar == "\\") {
                escapeState = .text
            } else {
                escapeState = scalar == "\u{1b}" ? .oscEscape : .osc
            }
        }
        return nil
    }
}

import Foundation

public enum TerminalReconnectAction: Equatable, Sendable {
    case retry(baseDelaySeconds: Int)
    case waitForSlot(delaySeconds: Int)
    case waitForSnapshot
    case stop(userMessage: String)
}

public enum TerminalReconnectPolicy: Sendable {
    private static let retryDelays = [1, 2, 4, 8, 15, 30]

    private static func cause(of error: any Error) -> any Error {
        if let transport = error as? MacTransportError { return cause(of: transport.underlying) }
        return RelaySessionError.map(error)
    }

    /// An explicit rejection can be retried with a new receipt, including on
    /// older Macs that retained failed opens. A lost or pending reply may still commit.
    public static func shouldReplaceOpenRequestID(after error: any Error) -> Bool {
        switch cause(of: error) {
        case MacError.http(400, _, _), MacError.http(404, _, _), MacError.http(429, _, _): true
        default: false
        }
    }

    /// A stream-specific failure before the first frame can be checked by
    /// polling the same attachment. Keep explicit authorization failures intact.
    public static func canFallBackToPolling(after error: any Error) -> Bool {
        switch cause(of: error) {
        case MacError.http(404, _, _): true
        case MacError.http, MacError.disconnected, MacError.protocolMismatch,
             RelaySessionError.revoked, is CancellationError: false
        default: true
        }
    }

    /// Classifies terminal open and poll failures. The first retry uses attempt zero.
    public static func classify(_ error: any Error, attempt: Int) -> TerminalReconnectAction {
        let attempt = max(0, attempt)
        switch cause(of: error) {
        case RelaySessionError.revoked:
            return .stop(userMessage: RelaySessionError.revoked.localizedDescription)
        case MacError.http(401, _, _), MacError.http(403, _, _):
            return .stop(userMessage: "设备授权已失效，请在 Mac 重新配对。")
        case MacError.protocolMismatch:
            return .stop(userMessage: MacError.protocolMismatch.localizedDescription)
        case MacError.http(404, "terminal_session_missing", _):
            return .waitForSnapshot
        case MacError.http(429, _, _):
            return .waitForSlot(delaySeconds: min(max(3, 2 << min(attempt, 3)), 20))
        case MacError.http(400, _, let message), MacError.http(404, nil, let message), MacError.server(let message):
            // Legacy Mac servers can describe a missing session without an error code.
            if message == "Session not found" || (message.hasPrefix("后台进程会话“") && message.hasSuffix("”已不存在")) {
                return .waitForSnapshot
            }
        default:
            break
        }

        return .retry(baseDelaySeconds: retryDelays[min(attempt, retryDelays.count - 1)])
    }

    /// Applies up to 20 percent jitter using a seed clamped to the range 0...1.
    public static func jitteredDelay(baseSeconds: Int, seed: Double) -> TimeInterval {
        let fraction = seed.isNaN ? 0.5 : min(max(seed, 0), 1)
        return TimeInterval(max(0, baseSeconds)) * (1 + 0.2 * (2 * fraction - 1))
    }

    /// Formats terminal failures for the connection log using error codes and request metadata.
    public static func diagnosticSummary(phase: String, error: any Error) -> String {
        var fields = ["terminal", "phase=\(phase)"]
        var cause = error
        if let transport = error as? MacTransportError {
            fields += ["requestId=\(transport.requestId)", "route=\(transport.route.rawValue)",
                       "transportPhase=\(transport.phase.rawValue)", "cause=\(transport.shortCause)"]
            cause = transport.underlying
        } else if let shortCause = RelaySessionError.shortCause(for: error) {
            fields.append("cause=\(shortCause)")
        }

        if let socket = cause as? RelayWebSocketError, let code = socket.closeCode {
            fields.append("relayCloseCode=\(code)")
        }
        switch RelaySessionError.map(cause) {
        case MacError.http(let status, let code, _):
            fields.append("httpStatus=\(status)")
            if let code { fields.append("code=\(code)") }
        case let relay as RelaySessionError:
            fields.append("relayCode=\(relay)")
        default:
            let failure = cause as NSError
            fields += ["errorDomain=\(failure.domain)", "errorCode=\(failure.code)"]
        }
        return fields.joined(separator: " ")
    }
}

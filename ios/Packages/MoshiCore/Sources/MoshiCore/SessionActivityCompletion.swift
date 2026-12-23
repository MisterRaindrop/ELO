/// Foreground Live Activity transitions use the same settle window as the Mac's APNs updates.
public struct SessionActivityCompletion: Sendable {
    private var previous: String?
    private var completionMarker: String?
    private var deadline: ContinuousClock.Instant?
    public private(set) var finished = false

    public init() {}

    public mutating func observe(
        _ session: TerminalSession, online: Bool, now: ContinuousClock.Instant = .now
    ) -> (state: String, wakeAt: ContinuousClock.Instant?) {
        let parentState = online ? (session.state ?? "unknown") : "offline"
        let isQuiescent = ["idle", "ready", "completed", "done"].contains(parentState)
        let isWaiting = parentState == "waiting" || parentState == "waiting_permission"
        let hasActiveChild = (session.subagentCount ?? 0) > 0
        let effectiveState = hasActiveChild && (isQuiescent || isWaiting || parentState == "unknown")
            ? "working" : parentState
        defer { previous = effectiveState }

        guard isQuiescent, !hasActiveChild else {
            deadline = nil
            finished = false
            return (effectiveState, nil)
        }
        if deadline != nil || previous == "working" || previous == "waiting" || previous == "waiting_permission" {
            if deadline == nil || completionMarker != session.lastActivityAt {
                completionMarker = session.lastActivityAt
                deadline = now.advanced(by: .seconds(8))
            }
            if let deadline, now < deadline { return ("working", deadline) }
            deadline = nil
            finished = true
        }
        return (effectiveState, nil)
    }
}

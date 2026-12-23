import SwiftUI

/// One vocabulary for the Agent state the Mac reports on a session, shared by
/// task rows, the terminal status strip and the session chat. Running is an
/// orange spinner, connected is green, gone is gray.
enum AgentActivity: Equatable, Sendable {
    case working, waiting, idle, ready, completed, connecting, failed, offline, unknown

    init(_ raw: String?) {
        switch raw {
        case "working": self = .working
        case "waiting", "waiting_permission": self = .waiting
        case "idle": self = .idle
        case "ready": self = .ready
        case "completed", "done": self = .completed
        case "connecting": self = .connecting
        case "failed": self = .failed
        case "offline", "disconnected", "unavailable": self = .offline
        default: self = .unknown
        }
    }
    var label: String {
        switch self {
        case .working: "工作中"
        case .waiting: "等你确认"
        case .idle: "等待输入"
        case .ready: "就绪"
        case .completed: "已完成"
        case .connecting: "连接中"
        case .failed: "失败"
        case .offline: "离线"
        case .unknown: "状态未知"
        }
    }
    var symbol: String {
        switch self {
        case .working: "circle.dotted.circle"; case .waiting: "hand.raised.fill"; case .idle, .ready: "checkmark.circle"
        case .completed: "checkmark.circle.fill"
        case .connecting: "arrow.triangle.2.circlepath"; case .failed: "exclamationmark.triangle.fill"
        case .offline: "wifi.slash"; case .unknown: "circle.dashed"
        }
    }
    /// Running and connecting show a spinner instead of a dot.
    var spins: Bool { self == .working || self == .connecting }
    var isActive: Bool { spins || self == .waiting }
    var isQuiescent: Bool { self == .idle || self == .ready || self == .completed }
    func color(_ palette: Palette) -> Color {
        switch self {
        case .working: palette.working
        case .waiting: palette.needDot
        case .idle: .teal
        case .ready, .completed: palette.okDot
        case .failed: palette.bad
        case .connecting, .offline, .unknown: palette.faint
        }
    }
}

struct AgentActivityBadge: View {
    let activity: AgentActivity
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        let color = activity.color(palette)
        let label = activity.label
        HStack(spacing: 3) {
            Image(systemName: activity.symbol).symbolEffect(.pulse, isActive: activity.spins)
            Text(label)
        }
        .accessibilityElement(children: .ignore)
        .font(.caption2.weight(.semibold)).foregroundStyle(color)
        .padding(.horizontal, 7).padding(.vertical, 3)
        .background(color.opacity(0.12), in: Capsule())
        .accessibilityLabel("Agent \(label)")
    }
}

/// The state mark before a status word: a spinner while something runs, else a dot.
struct AgentActivityMark: View {
    let activity: AgentActivity
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        if activity.spins {
            ProgressView().controlSize(.mini).tint(activity.color(palette)).frame(width: 10, height: 10)
        } else {
            Circle().fill(activity.color(palette)).frame(width: 7, height: 7)
        }
    }
}

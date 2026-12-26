import ActivityKit
import SwiftUI
import WidgetKit

@main struct MoshiWidgets: WidgetBundle {
    var body: some Widget {
        MoshiLiveActivity()
        MoshiAgentStatusWidget()
        MoshiQuotaWidget()
        MoshiPendingBoardControl()
        MoshiVoicePromptControl()
    }
}

/// Mirrors the app's Agent states; a stale activity never claims live progress.
private enum Phase {
    case running, needsYou, done, failed, offline, stale

    init(state: String, stale: Bool) {
        if stale { self = .stale; return }
        switch state {
        case "working", "running", "queued", "understanding", "verifying", "reconnecting": self = .running
        case "waiting", "waiting_permission", "waiting_approval", "waiting_user": self = .needsYou
        case "idle", "ready", "completed", "done": self = .done
        case "failed", "cancelled": self = .failed
        case "offline", "disconnected", "unavailable": self = .offline
        default: self = .stale
        }
    }

    var accent: Color {
        switch self {
        case .running: Color(hex: 0xf8fafc)
        case .needsYou: Color(hex: 0xffb340)
        case .done: Color(hex: 0x34d399)
        case .failed: Color(hex: 0xff6961)
        case .offline, .stale: Color(hex: 0xcbd5e1)
        }
    }

    var pillFill: Color {
        switch self {
        case .running: Color.white.opacity(0.11)
        case .needsYou: Color(hex: 0xff9f0a).opacity(0.20)
        case .done: Color(hex: 0x34d399).opacity(0.17)
        case .failed: Color(hex: 0xff453a).opacity(0.18)
        case .offline, .stale: Color.white.opacity(0.08)
        }
    }

    var pillBorder: Color {
        switch self {
        case .running: Color.white.opacity(0.18)
        case .needsYou: Color(hex: 0xffb340).opacity(0.45)
        case .done: Color(hex: 0x34d399).opacity(0.40)
        case .failed: Color(hex: 0xff6961).opacity(0.42)
        case .offline, .stale: Color.white.opacity(0.14)
        }
    }

    var ringColor: Color {
        switch self {
        case .running: Color.white.opacity(0.42)
        case .needsYou: Color(hex: 0xff9f0a)
        case .done: Color(hex: 0x34d399)
        case .failed: Color(hex: 0xff453a)
        case .offline, .stale: Color(hex: 0x94a3b8).opacity(0.45)
        }
    }
}

private extension AgentBrand {
    var displayName: String {
        switch self {
        case .antigravity: "Antigravity"
        case .claude: "Claude Code"
        case .codex: "Codex"
        case .gemini: "Gemini"
        case .generic: "ELO Agent"
        }
    }

    var badgeTint: Color {
        switch self {
        case .antigravity: Color(hex: 0x4285f4).opacity(0.14)
        case .claude: Color(hex: 0xd97757).opacity(0.14)
        case .codex: Color.white.opacity(0.09)
        case .gemini: Color(hex: 0x4285f4).opacity(0.14)
        case .generic: Color.white.opacity(0.08)
        }
    }
}

private let frostedTint = Color(hex: 0x13161f).opacity(0.76)
private let subtleDivider = Color.white.opacity(0.10)
private let secondaryText = Color(hex: 0xcbd5e1).opacity(0.72)

struct MoshiLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: MoshiActivityAttributes.self) { context in
            let phase = Phase(state: context.state.state, stale: context.isStale)
            LockCard(activityID: context.activityID, attributes: context.attributes, state: context.state, phase: phase)
                .widgetURL(context.attributes.url)
                .activityBackgroundTint(frostedTint)
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            let phase = Phase(state: context.state.state, stale: context.isStale)
            let state = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 8) {
                        AgentAvatarBadge(attributes: context.attributes, phase: phase, size: 28, circular: false)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(shortSessionTitle(context.attributes))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.white)
                                .lineLimit(1)
                            Text(subtitleLabel(context.attributes))
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(secondaryText)
                                .lineLimit(1)
                        }
                    }
                    .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    StatusPill(state: state, phase: phase, compact: true)
                        .padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 8) {
                        HeadlineView(state: state, phase: phase, size: 15, lines: 2)
                        if phase == .needsYou, let approval = state.approval {
                            DecisionButtons(activityID: context.activityID, approvalToken: approval.token, height: 35)
                        } else if let step = state.step, let steps = state.steps, steps > 0 {
                            StepProgressRow(step: step, steps: steps, color: phase.accent)
                        } else {
                            MetadataFooter(attributes: context.attributes, state: state, phase: phase, compact: true)
                        }
                    }
                    .padding(.horizontal, 4)
                    .padding(.top, 2)
                }
            } compactLeading: {
                AgentAvatarBadge(attributes: context.attributes, phase: phase, size: 22, circular: true)
            } compactTrailing: {
                CompactStatus(state: state, phase: phase)
            } minimal: {
                AgentAvatarBadge(attributes: context.attributes, phase: phase, size: 22, circular: true)
            }
            .widgetURL(context.attributes.url)
            .keylineTint(phase.ringColor)
        }
    }
}

/// Liquid Frosted Lock-Screen Live Activity Card (Theme A: Orca identity pill × T3 Code typography).
private struct LockCard: View {
    let activityID: String
    let attributes: MoshiActivityAttributes
    let state: MoshiActivityAttributes.ContentState
    let phase: Phase

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                AgentAvatarBadge(attributes: attributes, phase: phase, size: 28, circular: false)
                VStack(alignment: .leading, spacing: 1) {
                    Text(shortSessionTitle(attributes))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Text(subtitleLabel(attributes))
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(secondaryText)
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                StatusPill(state: state, phase: phase, compact: false)
            }

            HeadlineView(state: state, phase: phase, size: 15.5, lines: 2)

            if phase == .needsYou, let approval = state.approval {
                DecisionButtons(activityID: activityID, approvalToken: approval.token, height: 38)
            } else if let step = state.step, let steps = state.steps, steps > 0 {
                StepProgressRow(step: step, steps: steps, color: phase.accent)
            }

            MetadataFooter(attributes: attributes, state: state, phase: phase, compact: false)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .foregroundStyle(.white)
    }
}

/// Orca-inspired semantic status capsule with tabular timer when running.
private struct StatusPill: View {
    let state: MoshiActivityAttributes.ContentState
    let phase: Phase
    let compact: Bool

    var body: some View {
        HStack(spacing: 5) {
            switch phase {
            case .running:
                Circle()
                    .fill(phase.accent)
                    .frame(width: 5.5, height: 5.5)
                if let started = state.startedAt {
                    if !compact { Text("运行中 ·") }
                    Text(Date(timeIntervalSince1970: started), style: .timer)
                        .monospacedDigit()
                        .multilineTextAlignment(.trailing)
                } else {
                    Text("运行中")
                }
            case .needsYou:
                Circle()
                    .fill(phase.accent)
                    .frame(width: 5.5, height: 5.5)
                Text("待确认")
            case .done:
                Image(systemName: "checkmark")
                    .font(.system(size: 9.5, weight: .bold))
                Text("已完成")
            case .failed:
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .bold))
                Text("失败")
            case .offline:
                Image(systemName: "wifi.slash")
                    .font(.system(size: 9.5, weight: .semibold))
                Text("离线")
            case .stale:
                Image(systemName: "clock")
                    .font(.system(size: 9.5, weight: .semibold))
                Text(Date(timeIntervalSince1970: state.updatedAt), style: .time)
                    .monospacedDigit()
                if !compact { Text("快照") }
            }
        }
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(phase.accent)
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(phase.pillFill, in: Capsule())
        .overlay(Capsule().strokeBorder(phase.pillBorder, lineWidth: 0.75))
        .fixedSize(horizontal: true, vertical: false)
    }
}

/// Main content: approval commands render inside a T3 Code monospace command frame.
private struct HeadlineView: View {
    let state: MoshiActivityAttributes.ContentState
    let phase: Phase
    let size: CGFloat
    let lines: Int

    private var text: String {
        let candidate = (state.headline ?? state.detail ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !candidate.isEmpty, candidate != "处理中" { return candidate }
        switch phase {
        case .needsYou: return "等待你的操作确认"
        case .running: return "正在分析上下文并执行任务…"
        case .done: return "本轮任务已完成，点开查看详情"
        case .failed: return "任务执行遇到异常，点开排查"
        case .offline: return "与 Mac 连接暂时中断"
        case .stale: return "后台已暂停实时同步，点开恢复视图"
        }
    }

    var body: some View {
        if phase == .needsYou {
            HStack(alignment: .top, spacing: 6) {
                Text(">_")
                    .font(.system(size: size - 2.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(Phase.needsYou.accent)
                Text(text)
                    .font(.system(size: size - 2.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(.white.opacity(0.96))
                    .lineLimit(lines)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .background(Color.black.opacity(0.32), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.10), lineWidth: 0.75)
            )
        } else {
            Text(text)
                .font(.system(size: size, weight: .semibold))
                .foregroundStyle(.white.opacity(0.96))
                .lineLimit(lines)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// Only rendered for multi-step Bot tasks with a real step fraction (never a 0% dead grey bar).
private struct StepProgressRow: View {
    let step: Int
    let steps: Int
    let color: Color

    var body: some View {
        let fraction = min(max(Double(step) / Double(max(steps, 1)), 0), 1)
        HStack(spacing: 8) {
            GeometryReader { box in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.12))
                    Capsule().fill(color).frame(width: box.size.width * fraction)
                }
            }
            .frame(height: 3.5)
            Text("\(step)/\(steps)")
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(secondaryText)
                .monospacedDigit()
        }
    }
}

/// Clean T3 Code monospace metadata footer replacing the old dead grey progress bar.
private struct MetadataFooter: View {
    let attributes: MoshiActivityAttributes
    let state: MoshiActivityAttributes.ContentState
    let phase: Phase
    let compact: Bool

    private var location: String? {
        if let host = attributes.hostName, !host.isEmpty { return host }
        if attributes.branch == nil, let context = state.context, !context.isEmpty { return context }
        return nil
    }

    private var trailingLabel: String {
        switch phase {
        case .running: return "实时同步"
        case .needsYou: return "等待你的确认"
        case .done: return "已完成"
        case .failed: return "需处理"
        case .offline: return "已离线"
        case .stale: return "后台快照"
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            if !compact {
                Rectangle()
                    .fill(subtleDivider)
                    .frame(height: 0.5)
                    .padding(.bottom, 8)
            }
            HStack(spacing: 6) {
                if let location {
                    Text(location)
                        .foregroundStyle(secondaryText)
                        .lineLimit(1)
                }
                if let branch = attributes.branch, !branch.isEmpty, branch != location {
                    if location != nil {
                        Text("·").foregroundStyle(secondaryText.opacity(0.6))
                    }
                    Text(branch)
                        .foregroundStyle(.white.opacity(0.86))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                Text(trailingLabel)
                    .foregroundStyle(phase == .done ? phase.accent : secondaryText)
                    .lineLimit(1)
            }
            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
        }
    }
}

/// Interactive approve / deny capsules answered directly from Lock Screen or Dynamic Island.
private struct DecisionButtons: View {
    let activityID: String
    let approvalToken: String?
    let height: CGFloat

    var body: some View {
        HStack(spacing: 8) {
            Button(intent: DecideActivityIntent(activityID: activityID, approve: false, approvalToken: approvalToken)) {
                HStack(spacing: 5) {
                    Image(systemName: "xmark")
                        .font(.system(size: 11.5, weight: .bold))
                    Text("拒绝")
                        .font(.subheadline.weight(.semibold))
                }
                .foregroundStyle(Color(hex: 0xff7b72))
                .frame(maxWidth: .infinity, minHeight: height)
                .background(Color(hex: 0xff453a).opacity(0.14), in: Capsule())
                .overlay(Capsule().strokeBorder(Color(hex: 0xff6961).opacity(0.36), lineWidth: 0.75))
            }
            .buttonStyle(.plain)

            Button(intent: DecideActivityIntent(activityID: activityID, approve: true, approvalToken: approvalToken)) {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark")
                        .font(.system(size: 11.5, weight: .bold))
                    Text("批准执行")
                        .font(.subheadline.weight(.bold))
                }
                .foregroundStyle(.black)
                .frame(maxWidth: .infinity, minHeight: height)
                .background(.white, in: Capsule())
            }
            .buttonStyle(.plain)
        }
    }
}

/// Dynamic Island compact trailing status.
private struct CompactStatus: View {
    let state: MoshiActivityAttributes.ContentState
    let phase: Phase

    var body: some View {
        switch phase {
        case .running:
            if let step = state.step, let steps = state.steps, steps > 0 {
                Text("\(step)/\(steps)")
                    .font(.system(size: 11.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(.white)
                    .monospacedDigit()
            } else if let started = state.startedAt {
                HStack(spacing: 4) {
                    Circle().fill(Color.white).frame(width: 5, height: 5)
                    Text(Date(timeIntervalSince1970: started), style: .timer)
                        .font(.system(size: 11.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(.white)
                        .monospacedDigit()
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 44)
                }
            } else {
                Image(systemName: "sparkle")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.white)
            }
        case .needsYou:
            HStack(spacing: 4) {
                Circle().fill(phase.accent).frame(width: 5.5, height: 5.5)
                Text("审批")
                    .font(.system(size: 11.5, weight: .bold))
                    .foregroundStyle(phase.accent)
            }
        case .done:
            Image(systemName: "checkmark")
                .font(.system(size: 12, weight: .heavy))
                .foregroundStyle(phase.accent)
        case .failed:
            Image(systemName: "xmark")
                .font(.system(size: 12, weight: .heavy))
                .foregroundStyle(phase.accent)
        case .offline:
            Image(systemName: "wifi.slash")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(phase.accent)
        case .stale:
            Text("快照")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(phase.accent)
        }
    }
}

/// Authentic AI brand icon badge (or custom Bot avatar), eliminating legacy grey "M" circles.
private struct AgentAvatarBadge: View {
    let attributes: MoshiActivityAttributes
    let phase: Phase
    let size: CGFloat
    let circular: Bool

    var body: some View {
        let brand = attributes.agentBrand
        let iconSize = size * 0.62
        let shape = RoundedRectangle(cornerRadius: circular ? size / 2 : 9, style: .continuous)

        ZStack {
            if attributes.isBot {
                let tint = attributes.tint ?? []
                let colors = tint.count == 3
                    ? (Color(hex: tint[0]), Color(hex: tint[1]), Color(hex: tint[2]))
                    : (Color(hex: 0x3a3f4b), Color(hex: 0x20232b), Color.white)
                shape.fill(LinearGradient(colors: [colors.0, colors.1], startPoint: .top, endPoint: .bottom))
                if let symbol = attributes.avatarSymbol {
                    Image(systemName: symbol)
                        .font(.system(size: size * 0.46, weight: .semibold))
                        .foregroundStyle(colors.2)
                } else {
                    Text(attributes.avatarText ?? String(attributes.title.prefix(1)).uppercased())
                        .font(.system(size: size * 0.46, weight: .heavy, design: .rounded))
                        .foregroundStyle(colors.2)
                        .minimumScaleFactor(0.5)
                }
            } else {
                shape.fill(phase == .needsYou ? Phase.needsYou.pillFill : brand.badgeTint)
                brandGlyph(brand: brand, iconSize: iconSize)
            }
        }
        .frame(width: size, height: size)
        .overlay(
            shape.strokeBorder(
                circular ? phase.ringColor : (phase == .needsYou ? Phase.needsYou.pillBorder : Color.white.opacity(0.15)),
                lineWidth: circular ? 1.25 : 0.75
            )
        )
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func brandGlyph(brand: AgentBrand, iconSize: CGFloat) -> some View {
        if let asset = brand.assetName {
            Image(asset)
                .renderingMode(brand == .antigravity ? .original : .template)
                .resizable()
                .scaledToFit()
                .foregroundStyle(brandInk(brand))
                .frame(width: iconSize, height: iconSize)
        } else {
            Image(systemName: "terminal.fill")
                .font(.system(size: iconSize * 0.82, weight: .semibold))
                .foregroundStyle(.white)
        }
    }

    private func brandInk(_ brand: AgentBrand) -> AnyShapeStyle {
        switch brand {
        case .claude: AnyShapeStyle(Color(hex: 0xd97757))
        case .gemini: AnyShapeStyle(LinearGradient(
            colors: [Color(hex: 0x4285f4), Color(hex: 0x9b72cb)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
        ))
        default: AnyShapeStyle(Color.white)
        }
    }
}

private func shortSessionTitle(_ attributes: MoshiActivityAttributes) -> String {
    let raw = attributes.title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else { return "ELO" }
    for suffix in ["-antigravity", "-claude", "-codex", "-gemini", "-opencode"] {
        if raw.lowercased().hasSuffix(suffix), raw.count > suffix.count + 2 {
            return String(raw.dropLast(suffix.count))
        }
    }
    return raw
}

private func subtitleLabel(_ attributes: MoshiActivityAttributes) -> String {
    if attributes.isBot { return "ELO Bot" }
    return attributes.agentBrand.displayName
}

private extension Color {
    init(hex: UInt32) {
        self.init(
            red: Double((hex >> 16) & 0xff) / 255,
            green: Double((hex >> 8) & 0xff) / 255,
            blue: Double(hex & 0xff) / 255
        )
    }
}

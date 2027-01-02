import MoshiCore
import SwiftUI

struct MinimalComposerContextConfig {
    let agent: String
    let usage: AgentContextUsage?
    let inferredMaxTokens: Int?
    let isCompacting: Bool
    let canCompact: Bool
    let onCompact: () -> Void

    var percent: Double { contextPercent(usage: usage, inferredMax: inferredMaxTokens) }
    var limit: Int? { usage?.maxTokens ?? inferredMaxTokens }
    var percentLabel: String { limit == nil ? "—" : "\(Int(percent.rounded()))%" }
    var accessibilityValue: String {
        let amount = "\(usage?.usedTokens ?? 0) / \(limit.map(String.init) ?? "—") tokens"
        return isCompacting ? "正在压缩上下文，\(amount)" : "上下文 \(amount)，\(percentLabel)"
    }

    func tint(dark: Bool) -> Color {
        switch contextLevel(percent: percent) {
        case .ok: Color(hex: dark ? 0xb6c6ce : 0x5f7682)
        case .warn: Color(hex: dark ? 0xff9f0a : 0xd97706)
        case .danger: Color(hex: dark ? 0xff453a : 0xd23a30)
        }
    }

    func track(dark: Bool) -> Color {
        switch contextLevel(percent: percent) {
        case .ok: dark ? Color.white.opacity(0.15) : Color(hex: 0x141413).opacity(0.13)
        case .warn: tint(dark: dark).opacity(0.24)
        case .danger: tint(dark: dark).opacity(0.26)
        }
    }
}

/// Original 24-unit desktop paths as vector masks. Only the host determines this mark.
private struct ContextAgentMark: View {
    let agent: String
    let dark: Bool

    private func mark(_ name: String, _ size: CGFloat = 11.5) -> some View {
        Image("micro-" + name).resizable().frame(width: size, height: size)
    }

    var body: some View {
        switch agent.lowercased() {
        case "antigravity", "agy":
            mark("antigravity", 11)
                .foregroundStyle(LinearGradient(colors: [Color(hex: dark ? 0x7c83ff : 0x5b62ee),
                                                         Color(hex: dark ? 0x4cc9e8 : 0x1fb0d6)],
                                                 startPoint: .init(x: 5.0 / 24, y: 0.125),
                                                 endPoint: .init(x: 19.0 / 24, y: 0.875)))
                .offset(y: -1.0 / 3)
        case "gemini":
            mark("gemini")
                .foregroundStyle(LinearGradient(stops: [
                    .init(color: Color(hex: dark ? 0x5b9bff : 0x4285f4), location: 0),
                    .init(color: Color(hex: dark ? 0xa77df2 : 0x9b72cb), location: 0.55),
                    .init(color: Color(hex: dark ? 0xe2717c : 0xd96570), location: 1)
                ], startPoint: .init(x: 0.125, y: 0.125), endPoint: .init(x: 0.875, y: 0.875)))
        case "claude":
            mark("claude").foregroundStyle(Color(hex: 0xd97757))
        case "codex", "openai":
            mark("codex").foregroundStyle(Color(hex: dark ? 0xececf1 : 0x1f1e1b))
        case "opencode", "opencode2":
            mark("opencode", 10.5).foregroundStyle(Color(hex: dark ? 0xececf1 : 0x1f1e1b))
        case "deepseek":
            mark("deepseek").foregroundStyle(Color(hex: dark ? 0x5b7bff : 0x4d6bfe))
        default:
            Image(systemName: "terminal").font(.system(size: 9, weight: .medium))
        }
    }
}

struct ModelContextRingView: View {
    let config: MinimalComposerContextConfig
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let tint = config.tint(dark: palette.dark)
        let progress = config.percent / 100
        let pulsing = config.isCompacting && !reduceMotion
        ZStack {
            TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !pulsing)) { frame in
                let phase = frame.date.timeIntervalSinceReferenceDate * 2 * .pi / 1.1
                let pulse = pulsing ? (1 - cos(phase)) / 2 : 0
                ZStack {
                    Circle().stroke(tint, lineWidth: 4.2)
                        .scaleEffect(0.96 + 0.08 * pulse).opacity(0.2 * pulse)
                    Circle().stroke(config.track(dark: palette.dark), lineWidth: 1.9)
                    Circle().trim(from: 0, to: progress)
                        .stroke(tint, style: StrokeStyle(lineWidth: 1.9, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .opacity(progress == 0 ? 0 : 1 - 0.58 * pulse)
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.48), value: progress)
                }
                .padding(0.95)
            }
            ContextAgentMark(agent: config.agent, dark: palette.dark)
        }
        .frame(width: 20, height: 20)
        .accessibilityHidden(true)
    }
}

struct ModelContextCard: View {
    let config: MinimalComposerContextConfig
    @Environment(\.moshiPalette) private var palette
    private var tint: Color { config.tint(dark: palette.dark) }
    private var parts: [Int?] {
        [config.usage?.uncachedInput(agent: config.agent), config.usage?.cachedInputTokens, config.usage?.outputTokens]
    }
    private let labels = ["输入", "缓存", "输出"]
    private let opacity = [1.0, 0.58, 0.32]

    private var meter: some View {
        let values = parts.map { Double($0 ?? 0) }
        let total = values.reduce(0, +)
        return GeometryReader { geometry in
            let used = geometry.size.width * config.percent / 100
            HStack(spacing: 0) {
                if total == 0 {
                    tint.frame(width: used)
                } else {
                    ForEach(values.indices, id: \.self) { index in
                        tint.opacity(opacity[index]).frame(width: used * values[index] / total)
                    }
                }
            }
        }
        .frame(height: 4)
        .background(config.track(dark: palette.dark))
        .clipShape(Capsule())
        .accessibilityHidden(true)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text("当前会话上下文").font(.caption2.weight(.semibold)).foregroundStyle(palette.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(formatContextTokens(config.usage?.usedTokens ?? 0)).font(.title2.weight(.semibold))
                Text("/ " + (config.limit.map(formatContextTokens) ?? "—"))
                    .font(.subheadline.weight(.medium)).foregroundStyle(palette.secondary)
                Spacer(minLength: 2)
                Text(config.percentLabel).font(.caption.weight(.semibold))
                    .foregroundStyle(palette.dark ? tint : tint.mix(with: .black, by: 0.17))
                    .padding(.horizontal, 7).padding(.vertical, 3)
                    .background(tint.opacity(0.14), in: Capsule())
            }
            .monospacedDigit().minimumScaleFactor(0.7)
            .accessibilityElement(children: .ignore).accessibilityLabel(config.accessibilityValue)
            meter
            HStack(spacing: 4) {
                ForEach(labels.indices, id: \.self) { index in
                    HStack(spacing: 3) {
                        Circle().fill(tint.opacity(opacity[index])).frame(width: 5, height: 5)
                        Text(labels[index]).foregroundStyle(palette.secondary)
                        Text(parts[index].map(formatContextTokens) ?? (config.usage == nil ? "0" : "—"))
                            .monospacedDigit()
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
            }.font(.caption2).minimumScaleFactor(0.8)
            Button(action: config.onCompact) {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.down.right.and.arrow.up.left")
                    Text(config.isCompacting ? "正在压缩上下文…" : "压缩上下文").fontWeight(.semibold)
                    Text("/compact").font(.caption.monospaced()).opacity(0.72)
                }
                .font(.subheadline).frame(maxWidth: .infinity, minHeight: 44)
                .foregroundStyle(palette.invertedFg)
                .background(palette.invertedBg, in: RoundedRectangle(cornerRadius: 11))
            }
            .buttonStyle(.plain).disabled(!config.canCompact)
            .opacity(config.canCompact ? 1 : 0.6)
            .accessibilityIdentifier("sessionChat.compact")
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .foregroundStyle(palette.ink)
        .accessibilityIdentifier("sessionChat.contextCard")
    }
}

import SwiftUI

/// Compact hands-free continuous voice strip powered by `ContinuousVoiceController`.
/// Ideal for AirPods / commuting: speaks continuously and auto-commits after silence.
struct ContinuousVoiceBar: View {
    @Bindable var controller: ContinuousVoiceController
    var onStop: () -> Void
    @Environment(\.moshiPalette) private var palette

    private var showsResume: Bool { controller.state == .paused && !controller.pausedForPlayback }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                VoiceLevelDot(controller: controller, color: statusColor)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(statusTitle)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(statusColor)
                        if !controller.inputRouteLabel.isEmpty {
                            HStack(spacing: 3) {
                                Image(systemName: controller.isBluetoothRoute ? "airpodspro" : "mic.fill")
                                    .font(.system(size: 9, weight: .semibold))
                                Text(controller.inputRouteLabel)
                                    .font(.caption2.weight(.medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(palette.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(palette.fill, in: Capsule())
                        }
                    }
                    if !controller.liveTranscript.isEmpty {
                        Text(controller.liveTranscript)
                            .font(.subheadline)
                            .foregroundStyle(palette.ink)
                            .lineLimit(3)
                    } else if case .error(let message) = controller.state {
                        Text(message)
                            .font(.caption)
                            .foregroundStyle(palette.bad)
                            .lineLimit(2)
                    } else if controller.pausedForPlayback {
                        Text("正在播报回复，播完自动恢复收音（防回声）")
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                    } else {
                        Text("说完停顿约 1.6 秒自动发送，支持蓝牙耳机")
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 0) {
                    Button {
                        let speaker = VoiceSummarySpeaker.shared
                        if speaker.isSpeaking {
                            speaker.stop()
                        } else {
                            speaker.autoSpeakEnabled.toggle()
                        }
                        MoshiHaptics.play(.selection)
                    } label: {
                        let speaker = VoiceSummarySpeaker.shared
                        Image(systemName: speaker.isSpeaking ? "speaker.slash.fill" : (speaker.autoSpeakEnabled ? "speaker.wave.2.fill" : "speaker.wave.2"))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(speaker.autoSpeakEnabled || speaker.isSpeaking ? palette.working : palette.secondary)
                            .frame(width: 30, height: 30)
                            .background(palette.fill, in: Circle())
                            .controlHitTarget()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(VoiceSummarySpeaker.shared.autoSpeakEnabled ? "关闭结果语音播报" : "开启结果语音播报")

                    if !controller.liveTranscript.isEmpty {
                        Button {
                            controller.commitNow()
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(palette.onAccent)
                                .frame(width: 30, height: 30)
                                .background(palette.accent, in: Circle())
                                .controlHitTarget()
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("立即发送")
                    }

                    Button {
                        if showsResume { controller.resume() } else { controller.pause() }
                    } label: {
                        Image(systemName: showsResume ? "play.fill" : "pause.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .frame(width: 30, height: 30)
                            .background(palette.fill, in: Circle())
                            .controlHitTarget()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(showsResume ? "继续收音" : "暂停收音")

                    Button {
                        controller.stop()
                        onStop()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(palette.secondary)
                            .frame(width: 30, height: 30)
                            .background(palette.fill, in: Circle())
                            .controlHitTarget()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("结束连续语音")
                }
            }

            VoiceSilenceProgress(controller: controller)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.card, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(statusColor.opacity(0.35), lineWidth: 0.75))
    }

    private var statusTitle: String {
        switch controller.state {
        case .idle: "连续语音就绪"
        case .listening: "正在免提聆听…"
        case .committing: "正在发送…"
        case .paused: "已暂停收音"
        case .error: "语音异常"
        }
    }

    private var statusColor: Color {
        switch controller.state {
        case .listening: palette.working
        case .committing: palette.ok
        case .paused, .idle: palette.secondary
        case .error: palette.bad
        }
    }
}

// Observe the 20 Hz meter and silence deadline only in their leaf views.
private struct VoiceLevelDot: View {
    let controller: ContinuousVoiceController
    let color: Color

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 10, height: 10)
            .scaleEffect(controller.state == .listening ? 1.0 + controller.audioLevel * 0.6 : 1.0)
            .animation(.easeOut(duration: 0.12), value: controller.audioLevel)
    }
}

private struct VoiceSilenceProgress: View {
    let controller: ContinuousVoiceController
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        if controller.silenceCountdownProgress > 0 {
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(palette.track)
                    Capsule()
                        .fill(palette.working)
                        .frame(width: geo.size.width * min(1, max(0, controller.silenceCountdownProgress)))
                }
            }
            .frame(height: 3)
        }
    }
}

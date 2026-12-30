import SwiftUI
import UIKit
import MoshiCore
import os

private let gestureLog = Logger(subsystem: "com.misterraindrop.moshi", category: "voice")

/// The round button left of the input: keyboard while the talk bar shows, sound waves while typing.
struct VoiceBarToggle: View {
    @Binding var talk: Bool
    var tint: Color
    var size: CGFloat = 34
    var body: some View {
        Button {
            talk.toggle()
            VoiceSettings.shared.preferences.talkBar = talk
        } label: {
            Image(systemName: talk ? "keyboard" : "waveform")
                .font(.system(size: size * 0.44, weight: .semibold))
                .frame(width: size, height: size)
                .overlay(Circle().stroke(tint, lineWidth: 1.6))
                .controlHitTarget()
        }.buttonStyle(.plain).foregroundStyle(tint)
            .accessibilityLabel(talk ? "切换到键盘" : "切换到按住说话").accessibilityIdentifier("voice.toggle")
    }
}

/// Frameless mic/keyboard icon inside a two-row chat composer bar: toggles keyboard vs full-width hold-to-talk.
/// Optional long-press context menu exposes hands-free continuous voice (Bluetooth headset mode) without cluttering the bar.
struct ComposerVoiceModeButton: View {
    @Binding var talk: Bool
    var tint: Color
    var size: CGFloat = 34
    var continuousVoiceActive: Bool = false
    var onToggleContinuousVoice: (() -> Void)? = nil

    var body: some View {
        Button {
            talk.toggle()
            VoiceSettings.shared.preferences.talkBar = talk
        } label: {
            Image(systemName: talk ? "keyboard" : "mic")
                .font(.system(.callout, weight: .medium))
                .frame(width: size, height: size)
                .controlHitTarget()
        }
        .buttonStyle(.plain)
        .foregroundStyle(continuousVoiceActive ? .orange : tint)
        .contextMenu {
            if let onToggleContinuousVoice {
                Button(
                    continuousVoiceActive ? "结束免提连续语音" : "免提连续语音（支持蓝牙耳机）",
                    systemImage: continuousVoiceActive ? "waveform.circle.fill" : "airpodspro"
                ) {
                    onToggleContinuousVoice()
                }
                Button(talk ? "切换到键盘输入" : "切换到按住说话大栏", systemImage: talk ? "keyboard" : "mic") {
                    talk.toggle()
                    VoiceSettings.shared.preferences.talkBar = talk
                }
            }
        }
        .accessibilityLabel(talk ? "切换到键盘" : "切换到按住说话")
        .accessibilityHint(onToggleContinuousVoice == nil ? "" : "长按可开启免提连续语音（支持蓝牙耳机）")
        .accessibilityIdentifier("voice.toggle")
    }
}

/// Circular hold-to-talk waveform button for the bottom-right slot of a two-row chat composer when draft is empty.
struct HoldToTalkCircleButton: View {
    var background: Color
    var foreground: Color = .white
    var size: CGFloat = 34
    var canEdit: Bool = true
    var releaseTitle: String
    let context: () -> VoiceContext
    let finished: (String, VoiceZone) -> Void
    @GestureState private var pressed = false
    @State private var started = false

    var body: some View {
        Image(systemName: "waveform")
            .font(.system(.subheadline, weight: .bold))
            .foregroundStyle(foreground)
            .frame(width: size, height: size)
            .background(pressed ? background.opacity(0.75) : background, in: Circle())
            .scaleEffect(pressed ? 0.94 : 1)
            .controlHitTarget()
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($pressed) { _, state, _ in state = true }
                    .onChanged { value in
                        let voice = VoiceInput.shared
                        if !started {
                            gestureLog.debug("circle hold began")
                            started = true
                            voice.begin(context: context(), canEdit: canEdit, releaseTitle: releaseTitle)
                        }
                        let screen = HoldToTalkButton.screenSize
                        let zone = VoiceZone.at(x: value.location.x, y: value.location.y, width: screen.width, height: screen.height, canEdit: canEdit)
                        if zone != voice.zone { voice.zone = zone; Haptics.select() }
                    }
                    .onEnded { value in
                        gestureLog.debug("circle hold ended zone=\(String(describing: VoiceInput.shared.zone), privacy: .public) y=\(Int(value.location.y))")
                        started = false
                        finish(VoiceInput.shared.zone)
                    }
            )
            .onChange(of: pressed) { _, down in
                if !down && started { gestureLog.info("circle hold taken away"); started = false; finish(.cancel) }
            }
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("按住说话")
            .accessibilityHint("按住直接语音输入；手指滑到左边取消，滑到右边只转成文字放进输入框")
            .accessibilityIdentifier("voice.holdCircle")
    }

    private func finish(_ zone: VoiceZone) {
        Task { @MainActor in
            if let result = await VoiceInput.shared.releaseResult(as: zone) { finished(result.text, result.zone) }
        }
    }
}

/// Circular voice trigger button tailored for `MinimalCapsuleComposer` (Scheme A).
/// - In `.hold` (WeChat) mode: holding >= 160ms opens the full-screen `VoiceOverlay` (slide left to cancel,
///   slide right for text-only, release per settings); a quick tap switches to the full-width "按住 说话" bar.
/// - In `.tap` (dictation) mode: tapping toggles live inline dictation without blocking the screen.
struct CapsuleVoiceCircleButton: View {
    var background: Color
    var foreground: Color = .white
    var recordingBackground: Color = .red
    var size: CGFloat = 32
    var canEdit: Bool = true
    var releaseTitle: () -> String
    let context: () -> VoiceContext
    let finished: (String, VoiceZone) -> Void
    var onQuickTap: (() -> Void)? = nil
    @Binding var isTapRecording: Bool

    @GestureState private var pressed = false
    @State private var touchDown = false
    @State private var started = false
    @State private var holdDelayTask: Task<Void, Never>?

    private var triggerStyle: VoiceTriggerStyle {
        VoiceSettings.shared.preferences.triggerStyle
    }

    var body: some View {
        Group {
            if triggerStyle == .tap || isTapRecording {
                tapButton
            } else {
                holdButton
            }
        }
        .onChange(of: VoiceInput.shared.phase) { _, phase in
            if phase == .idle && isTapRecording {
                isTapRecording = false
            }
        }
        .onDisappear {
            holdDelayTask?.cancel()
            holdDelayTask = nil
            if started {
                started = false
                touchDown = false
                finish(.cancel)
            } else if isTapRecording {
                isTapRecording = false
                Task { @MainActor in
                    _ = await VoiceInput.shared.release(as: .cancel)
                }
            }
        }
    }

    private var tapButton: some View {
        Button {
            Haptics.tap()
            if isTapRecording {
                Task { @MainActor in
                    let result = await VoiceInput.shared.releaseResult(as: .send)
                    isTapRecording = false
                    if let result { finished(result.text, result.zone) }
                }
            } else {
                isTapRecording = true
                VoiceInput.shared.begin(
                    context: context(),
                    canEdit: canEdit,
                    releaseTitle: releaseTitle(),
                    interactionMode: .tap
                )
            }
        } label: {
            Image(systemName: isTapRecording ? "stop.fill" : "mic.fill")
                .font(.system(size: isTapRecording ? 11 : 14, weight: .semibold))
                .foregroundStyle(isTapRecording ? Color.white : foreground)
                .frame(width: size, height: size)
                .background(isTapRecording ? recordingBackground : background, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(isTapRecording ? "结束语音输入" : "点击语音输入")
        .accessibilityHint(isTapRecording ? "再次点击结束识别" : "点一下开始说话，再点一下结束")
        .accessibilityIdentifier("composer.voice")
    }

    private var holdButton: some View {
        Image(systemName: "waveform")
            .font(.system(size: 14, weight: .bold))
            .foregroundStyle(foreground)
            .frame(width: size, height: size)
            .background(pressed ? background.opacity(0.78) : background, in: Circle())
            .scaleEffect(pressed ? 0.92 : 1)
            .animation(.easeOut(duration: 0.12), value: pressed)
            .contentShape(Circle())
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($pressed) { _, state, _ in state = true }
                    .onChanged { value in
                        let voice = VoiceInput.shared
                        if !touchDown {
                            touchDown = true
                            if onQuickTap != nil {
                                holdDelayTask?.cancel()
                                holdDelayTask = Task { @MainActor in
                                    try? await Task.sleep(for: .milliseconds(160))
                                    guard !Task.isCancelled, touchDown, !started else { return }
                                    gestureLog.debug("capsule circle hold began")
                                    started = true
                                    voice.begin(
                                        context: context(),
                                        canEdit: canEdit,
                                        releaseTitle: releaseTitle(),
                                        interactionMode: .hold
                                    )
                                }
                            } else {
                                gestureLog.debug("capsule circle hold began immediate")
                                started = true
                                voice.begin(
                                    context: context(),
                                    canEdit: canEdit,
                                    releaseTitle: releaseTitle(),
                                    interactionMode: .hold
                                )
                            }
                        }
                        if started {
                            let screen = HoldToTalkButton.screenSize
                            let zone = VoiceZone.at(
                                x: value.location.x,
                                y: value.location.y,
                                width: screen.width,
                                height: screen.height,
                                canEdit: canEdit
                            )
                            if zone != voice.zone {
                                voice.zone = zone
                                UISelectionFeedbackGenerator().selectionChanged()
                            }
                        }
                    }
                    .onEnded { value in
                        holdDelayTask?.cancel()
                        holdDelayTask = nil
                        let wasStarted = started
                        started = false
                        touchDown = false
                        if wasStarted {
                            gestureLog.debug("capsule circle hold ended zone=\(String(describing: VoiceInput.shared.zone), privacy: .public) y=\(Int(value.location.y))")
                            finish(VoiceInput.shared.zone)
                        } else if let onQuickTap {
                            Haptics.tap()
                            onQuickTap()
                        }
                    }
            )
            .onChange(of: pressed) { _, down in
                if !down {
                    holdDelayTask?.cancel()
                    holdDelayTask = nil
                    if started {
                        gestureLog.info("capsule circle hold taken away")
                        started = false
                        touchDown = false
                        finish(.cancel)
                    } else {
                        touchDown = false
                    }
                }
            }
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("按住说话")
            .accessibilityHint(onQuickTap == nil
                ? "按住直接语音输入；手指滑到左边取消，滑到右边只转成文字放进输入框"
                : "按住直接语音输入；轻点切换到全宽按住说话大栏")
            .accessibilityIdentifier("composer.voice")
    }

    private func finish(_ zone: VoiceZone) {
        Task { @MainActor in
            if let result = await VoiceInput.shared.releaseResult(as: zone) { finished(result.text, result.zone) }
        }
    }
}

/// "按住 说话": hold to talk; let go as the settings say, slide left to cancel, slide right for text only.
struct HoldToTalkButton: View {
    typealias Completion = @MainActor (String?, VoiceZone) -> Void
    var background: Color
    var foreground: Color
    var terminal: Bool = false
    var height: CGFloat = 40
    /// "按住 接着说" once the input box has words, so the next stretch is added to them.
    var title = "按住 说话"
    var canEdit: Bool
    var releaseTitle: String
    let context: () -> VoiceContext
    var finished: ((String, VoiceZone) -> Void)?
    var captureCompletion: (() -> Completion)?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// True while a finger is down; the gesture resets it itself, even when the system cancels the touch.
    @GestureState private var pressed = false
    /// A press began a recording that has not been released yet.
    @State private var press: (id: UUID, completion: Completion)?

    /// Visible capsule border for both light and dark modes (and increased-contrast accessibility).
    static func borderColor(for palette: Palette, terminal: Bool = false) -> Color {
        var resolved = terminal ? Palette(dark: palette.terminalDark) : palette
        resolved.increasedContrast = palette.increasedContrast
        if resolved.increasedContrast { return resolved.ink2 }
        return resolved.dark ? Color.white.opacity(0.22) : Color.black.opacity(0.15)
    }

    static func borderWidth(for palette: Palette) -> CGFloat {
        palette.increasedContrast ? 2 : 1
    }

    var body: some View {
        let resolvedPalette: Palette = {
            var p = terminal ? Palette(dark: palette.terminalDark) : palette
            p.increasedContrast = palette.increasedContrast
            return p
        }()
        let shape = Capsule()
        let border = Self.borderColor(for: palette, terminal: terminal)
        let borderWidth = Self.borderWidth(for: palette)

        Text(pressed ? "松开 结束" : title)
            .font(.system(.callout, weight: .bold))
            .frame(maxWidth: .infinity, minHeight: max(44, height))
            .foregroundStyle(foreground)
            .background(pressed ? resolvedPalette.fill2 : background, in: shape)
            .overlay {
                shape
                    .strokeBorder(border, lineWidth: borderWidth)
                    .allowsHitTesting(false)
            }
            .shadow(color: Color.black.opacity(resolvedPalette.dark ? 0.36 : 0.05), radius: 10, y: 2)
            .scaleEffect(pressed && !reduceMotion ? 0.985 : 1)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: pressed)
            .controlHitTarget()
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($pressed) { _, state, _ in state = true }
                    .onChanged { value in
                        let voice = VoiceInput.shared
                        if press == nil {
                            guard !voice.active else { return }
                            gestureLog.debug("hold began")
                            let completion: Completion
                            if let captureCompletion {
                                completion = captureCompletion()
                            } else {
                                completion = { @MainActor [finished] text, zone in
                                    if let text { finished?(text, zone) }
                                }
                            }
                            voice.begin(context: context(), canEdit: canEdit, releaseTitle: releaseTitle)
                            press = (voice.pressID, completion)
                        }
                        guard press?.id == voice.pressID else { return }
                        let screen = Self.screenSize
                        let zone = VoiceZone.at(x: value.location.x, y: value.location.y, width: screen.width, height: screen.height, canEdit: canEdit)
                        if zone != voice.zone { voice.zone = zone; Haptics.select() }
                    }
                    .onEnded { value in
                        gestureLog.debug("hold ended zone=\(String(describing: VoiceInput.shared.zone), privacy: .public) y=\(Int(value.location.y))")
                        finish(VoiceInput.shared.zone)
                    }
            )
            // A touch the system took away (an alert, a call) ends without onEnded: drop what was said.
            .onChange(of: pressed) { _, down in
                if !down && press != nil { gestureLog.info("hold taken away"); finish(.cancel) }
            }
            .onDisappear { finish(.cancel) }
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("按住说话")
            .accessibilityHint("按住说话；手指滑到左边取消，滑到右边只转成文字放进输入框")
            .accessibilityIdentifier("voice.hold")
    }

    private func finish(_ zone: VoiceZone) {
        guard let press else { return }
        self.press = nil
        Task { @MainActor in
            let voice = VoiceInput.shared
            guard press.id == voice.pressID else { press.completion(nil, .cancel); return }
            let result = await voice.releaseResult(as: zone)
            press.completion(result?.text, result?.zone ?? .cancel)
        }
    }

    static var screenSize: CGSize {
        let window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
        return window?.bounds.size ?? CGSize(width: 390, height: 844)
    }
}

extension VoiceRelease {
    /// What the arc says while the finger is on it.
    func title(terminal: Bool) -> String {
        self == .draft ? "松手 放进输入框" : terminal ? "松手 发送并回车" : "松手 发送"
    }
}

/// While the bar shows "按住 说话": the words already in the input box, so a thought said
/// in several stretches can be read back. A tap goes back to the keyboard to edit them.
struct VoiceDraftPreview: View {
    let text: String
    var font: Font = .subheadline
    var foreground: Color
    var secondary: Color
    var background: Color
    var terminal: Bool = false
    let edit: () -> Void
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        Button(action: edit) {
            HStack(alignment: .top, spacing: 8) {
                ScrollView {
                    Text(text).font(font).foregroundStyle(foreground).frame(maxWidth: .infinity, alignment: .leading)
                }.defaultScrollAnchor(.bottom).frame(maxHeight: 88).fixedSize(horizontal: false, vertical: true)
                Text("点一下改").font(.caption).foregroundStyle(secondary)
            }
            .padding(.horizontal, 10).padding(.vertical, 7)
            .background(background, in: shape)
            .overlay {
                shape
                    .strokeBorder(HoldToTalkButton.borderColor(for: palette, terminal: terminal), lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }.buttonStyle(.plain)
            .accessibilityLabel("输入框里的字：\(text)").accessibilityHint("切回键盘修改")
            .accessibilityIdentifier("voice.draft")
    }
}

/// A window above every sheet and full-screen page, so the overlay covers whichever
/// screen the talk button is on. It takes no touches; the button keeps the gesture.
@MainActor enum VoiceOverlayWindow {
    private static var window: UIWindow?
    static func install() {
        guard window == nil, let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return }
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: VoiceOverlay())
        host.view.backgroundColor = .clear
        window.rootViewController = host
        window.backgroundColor = .clear
        window.windowLevel = .alert + 1
        window.isUserInteractionEnabled = false
        window.isHidden = false
        self.window = window
    }
}

/// Over everything while the finger is down: the words growing in a bubble, and the
/// three places to let go. Taps pass through; the talk button keeps the gesture.
struct VoiceOverlay: View {
    @State private var errorShown: String?

    var body: some View {
        let voice = VoiceInput.shared
        ZStack {
            if voice.active && voice.interactionMode == .hold {
                talking(voice).transition(.opacity)
            }
            if let message = errorShown {
                VStack {
                    Text(message).font(.subheadline.weight(.medium)).foregroundStyle(.white)
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .background(.black.opacity(0.82), in: Capsule())
                        .padding(.top, 60)
                    Spacer()
                }.transition(.opacity).accessibilityIdentifier("voice.error")
            }
        }
        .animation(.easeOut(duration: 0.15), value: voice.active)
        .allowsHitTesting(false)
        .onChange(of: voice.lastError) { _, message in
            guard let message else { return }
            withAnimation { errorShown = message }
            voice.clearError()
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(2.4))
                if errorShown == message { withAnimation { errorShown = nil } }
            }
        }
    }

    private func talking(_ voice: VoiceInput) -> some View {
        let cancelling = voice.zone == .cancel
        let hint = voice.phase == .finishing ? "识别中…" : cancelling ? "松手 取消" : voice.zone == .edit ? "松手 转成文字" : voice.releaseTitle
        return ZStack(alignment: .bottom) {
            Color.black.opacity(0.62).ignoresSafeArea()
            VStack(spacing: 14) {
                Spacer()
                if let note = voice.note {
                    Text(note).font(.caption.weight(.medium)).foregroundStyle(Color(hex: 0xffd7a3))
                        .padding(.horizontal, 12).padding(.vertical, 6)
                        .background(Color(hex: 0xf08a00).opacity(0.22), in: Capsule())
                }
                bubble(voice, cancelling: cancelling)
                Text(hint).font(.headline).foregroundStyle(.white.opacity(0.78)).padding(.top, 6)
                Spacer()
                HStack(alignment: .bottom) {
                    zonePill("取消", on: cancelling, angle: -6)
                    Spacer()
                    if voice.canEdit { zonePill("滑到这里 转文字", on: voice.zone == .edit, angle: 6) }
                }.padding(.bottom, 14)
                arc(voice)
            }
        }.ignoresSafeArea(edges: .bottom)
    }

    private func bubble(_ voice: VoiceInput, cancelling: Bool) -> some View {
        let tail = String(voice.text.dropFirst(min(voice.settled.count, voice.text.count)))
        let settledPart = voice.text.hasPrefix(voice.settled) ? voice.settled : ""
        let pending = voice.text.hasPrefix(voice.settled) ? tail : voice.text
        return VStack(alignment: .leading, spacing: 10) {
            if !voice.text.isEmpty {
                ScrollView {
                    (Text(settledPart) + Text(pending).foregroundColor(Color(hex: 0x141821).opacity(0.45)))
                        .font(.system(size: 18, weight: .medium)).lineSpacing(4)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("voice.text")
                }.defaultScrollAnchor(.bottom).frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                if voice.phase == .finishing {
                    ProgressView().controlSize(.small)
                    Text(voice.engine == .volcano && VoiceSettings.shared.preferences.twoPass ? "整段再认一遍…" : "识别中…").font(.caption)
                } else {
                    Waveform(levels: voice.levels)
                }
            }.frame(maxWidth: .infinity, minHeight: 24)
            HStack {
                Text(voice.phase == .starting ? "准备中…" : voice.engine.label)
                Spacer()
                Text(voice.startedAt, style: .timer).monospacedDigit()
            }.font(.caption2).foregroundStyle(Color(hex: 0x141821).opacity(0.5))
        }
        .foregroundStyle(Color(hex: 0x141821))
        .padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 10)
        .frame(width: voice.text.isEmpty ? 220 : 334)
        .background(cancelling ? Color(hex: 0xfa5151) : .white, in: .rect(cornerRadius: 18))
        .overlay(alignment: .bottom) {
            Rectangle().fill(cancelling ? Color(hex: 0xfa5151) : .white).frame(width: 14, height: 14)
                .rotationEffect(.degrees(45)).offset(y: 7)
        }
        .shadow(color: .black.opacity(0.3), radius: 16, y: 6)
        .animation(.easeOut(duration: 0.18), value: voice.text.isEmpty)
    }

    private func zonePill(_ title: String, on: Bool, angle: Double) -> some View {
        Text(title).font(.system(.callout, weight: .semibold))
            .foregroundStyle(on ? Color(hex: 0x141821) : .white)
            .frame(width: angle < 0 ? 150 : 190, height: 62)
            .background(on ? Color.white : Color.white.opacity(0.16), in: .rect(cornerRadius: 31))
            .rotationEffect(.degrees(angle))
            .offset(x: angle < 0 ? -12 : 12)
            .scaleEffect(on ? 1.06 : 1)
            .animation(.easeOut(duration: 0.12), value: on)
    }

    private func arc(_ voice: VoiceInput) -> some View {
        let on = voice.zone == .send
        return VStack(spacing: 6) {
            Image(systemName: "mic.fill").font(.system(size: 24, weight: .semibold))
            Text(voice.releaseTitle).font(.subheadline.weight(.bold))
        }
        .foregroundStyle(Color(hex: 0x1c1e22))
        .padding(.top, 26).frame(maxWidth: .infinity, alignment: .top).frame(height: 150, alignment: .top)
        .background {
            Ellipse().fill(LinearGradient(colors: on ? [Color(hex: 0xf2f3f5), Color(hex: 0xc9ccd3)] : [Color(hex: 0x8a8f99), Color(hex: 0x5b6372)], startPoint: .top, endPoint: .bottom))
                .frame(width: 640, height: 300).offset(y: 70)
        }
        .clipped()
    }
}

/// Bars that follow the microphone level, newest on the right.
private struct Waveform: View {
    let levels: [Float]
    var body: some View {
        HStack(spacing: 2.5) {
            ForEach(Array(levels.enumerated()), id: \.offset) { _, level in
                Capsule().frame(width: 2.5, height: 4 + CGFloat(level) * 20)
            }
        }.frame(height: 24).animation(.linear(duration: 0.08), value: levels)
    }
}

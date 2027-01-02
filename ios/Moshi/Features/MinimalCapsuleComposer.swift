import MoshiCore
import SwiftUI

// MARK: - Composer Voice Config

/// Inline voice input configuration for `MinimalCapsuleComposer`'s trailing primary button (Scheme A).
/// Shown in place of the disabled send arrow when the draft and attachments are empty.
@MainActor
struct MinimalCapsuleVoiceConfig {
    var canEdit: Bool = true
    var releaseTitle: () -> String = { VoiceSettings.shared.preferences.afterRelease.title(terminal: false) }
    var context: () -> VoiceContext
    var onFinished: (String, VoiceZone) -> Void
    /// Invoked on a quick tap in WeChat hold-to-talk mode (e.g. switch to the full-width "按住 说话" bar).
    var onSwitchToTalkBar: (() -> Void)? = nil

    init(
        canEdit: Bool = true,
        releaseTitle: @escaping () -> String = { VoiceSettings.shared.preferences.afterRelease.title(terminal: false) },
        context: @escaping () -> VoiceContext,
        onFinished: @escaping (String, VoiceZone) -> Void,
        onSwitchToTalkBar: (() -> Void)? = nil
    ) {
        self.canEdit = canEdit
        self.releaseTitle = releaseTitle
        self.context = context
        self.onFinished = onFinished
        self.onSwitchToTalkBar = onSwitchToTalkBar
    }
}

// MARK: - Composer Callbacks

/// Optional action hooks for the `+` frosted popover inside `MinimalCapsuleComposer`.
struct MinimalCapsuleComposerCallbacks {
    var onCamera: (() -> Void)? = nil
    var onPhotos: (() -> Void)? = nil
    var onFiles: (() -> Void)? = nil
    var onVoice: (() -> Void)? = nil
    var onPermission: (() -> Void)? = nil
    var onReferenceRepoFile: (() -> Void)? = nil
    var onOpenTerminal: (() -> Void)? = nil
    var onReferenceKnowledge: (() -> Void)? = nil

    func action(_ item: PendingPlusAction) -> (() -> Void)? {
        switch item {
        case .camera: onCamera
        case .photos: onPhotos
        case .files: onFiles
        case .voice: onVoice
        case .permission: onPermission
        case .referenceRepoFile: onReferenceRepoFile
        case .openTerminal: onOpenTerminal
        case .referenceKnowledge: onReferenceKnowledge
        }
    }

    func available(in context: MinimalComposerContext) -> [PendingPlusAction] {
        let items: [PendingPlusAction] = context == .chat
            ? [.camera, .photos, .files, .voice, .referenceKnowledge]
            : [.camera, .photos, .files, .voice, .permission, .referenceRepoFile, .openTerminal]
        return items.filter { action($0) != nil }
    }

    static func splitPlusMenu(_ actions: [PendingPlusAction]) -> (mediaTiles: [PendingPlusAction], rows: [PendingPlusAction]) {
        let media = actions.filter { $0 == .camera || $0 == .photos || $0 == .files }
        guard media.count >= 2 else { return ([], actions) }
        return (media, actions.filter { !media.contains($0) })
    }

    init(
        onCamera: (() -> Void)? = nil,
        onPhotos: (() -> Void)? = nil,
        onFiles: (() -> Void)? = nil,
        onVoice: (() -> Void)? = nil,
        onPermission: (() -> Void)? = nil,
        onReferenceRepoFile: (() -> Void)? = nil,
        onOpenTerminal: (() -> Void)? = nil,
        onReferenceKnowledge: (() -> Void)? = nil
    ) {
        self.onCamera = onCamera
        self.onPhotos = onPhotos
        self.onFiles = onFiles
        self.onVoice = onVoice
        self.onPermission = onPermission
        self.onReferenceRepoFile = onReferenceRepoFile
        self.onOpenTerminal = onOpenTerminal
        self.onReferenceKnowledge = onReferenceKnowledge
    }
}

/// Shared by keyboard and hold-to-talk modes so switching modes cannot
/// turn a second tap on Send into an interrupt.
@MainActor @Observable final class ComposerStopGuard {
    private var deadline: ContinuousClock.Instant?
    var stopGuarded: Bool { isGuarded(at: .now) }

    func isGuarded(at time: ContinuousClock.Instant) -> Bool {
        deadline.map { time < $0 } ?? false
    }

    func arm(at time: ContinuousClock.Instant = .now) {
        let until = time.advanced(by: .milliseconds(650))
        deadline = until
        Task { [weak self] in
            try? await Task.sleep(until: until, clock: .continuous)
            if self?.deadline == until { self?.deadline = nil }
        }
    }
}

struct ComposerStopButton: View {
    let guardState: ComposerStopGuard
    var accessibilityID = "composer.stop"
    let onStop: () -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        Button {
            guard !guardState.stopGuarded else { return }
            Haptics.tap()
            onStop()
        } label: {
            Image(systemName: "stop.fill")
                .font(.system(.caption2, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 34, height: 34)
                .background(palette.bad, in: Circle())
                .opacity(guardState.stopGuarded ? 0.72 : 1)
                .controlHitTarget()
        }
        .buttonStyle(CapsulePressButtonStyle())
        .disabled(guardState.stopGuarded)
        .accessibilityLabel(lang.t("Stop", zh: "停止"))
        .accessibilityIdentifier(accessibilityID)
    }
}

/// Request submission and an active turn are independent. Only the first
/// prevents submitting another draft when the host supports a queue.
struct ComposerControls: Equatable {
    let showStop: Bool
    let showVoice: Bool
    let showSend: Bool
    let sendEnabled: Bool

    init(hasDraft: Bool, canSend: Bool, sending: Bool, working: Bool, canStop: Bool, hasVoice: Bool) {
        showStop = working && canStop
        showVoice = !working && !sending && !hasDraft && hasVoice
        sendEnabled = canSend && hasDraft && !sending
        showSend = !showVoice && (!showStop || sendEnabled)
    }
}

// MARK: - Unified Two-Row Capsule Composer

/// Signature two-row minimalist composer shared across Chat Home, Chat Session,
/// New Work, and Work Session: full-width multi-line text input on top; below it `+` tools on
/// the left, and the model pill hugging the voice/send circle on the right.
struct MinimalCapsuleComposer: View {
    @Binding var text: String
    let placeholder: String
    let context: MinimalComposerContext
    let models: [MinimalAgentOption]
    @Binding var selectedModelID: String
    @Binding var effort: MinimalEffortLevel
    var permissionLabel: String? = nil
    var quotedLine: String? = nil
    var onClearQuote: (() -> Void)? = nil
    var hasAttachments: Bool = false
    /// Some hosts acknowledge a send only after the remote accepts it.
    var playsSendHaptic: Bool = true
    var canSend: Bool = true
    var isSendingOrRunning: Bool = false
    var isLoadingModels: Bool = false
    var onRefreshModels: (() -> Void)? = nil
    var isSending = false
    var isWorking = false
    var stopAccessibilityID: String
    var inputAccessibilityID: String
    var sendAccessibilityID: String
    var sharedStopGuard: ComposerStopGuard?
    @State private var localStopGuard = ComposerStopGuard()
    private var stopGuard: ComposerStopGuard { sharedStopGuard ?? localStopGuard }
    var onStop: (() -> Void)? = nil
    var voice: MinimalCapsuleVoiceConfig? = nil
    var callbacks: MinimalCapsuleComposerCallbacks = .init()
    let onSend: () -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    private var stacked: Bool { typeSize >= .xxLarge }
    private var actions: [PendingPlusAction] { callbacks.available(in: context) }
    @FocusState private var isInputFocused: Bool
    @State private var showPlusPopover = false
    @State private var localModelPopover = false
    private let contextRing: MinimalComposerContextConfig?
    private let externalModelPopover: Binding<Bool>?
    private var modelPopover: Binding<Bool> { externalModelPopover ?? $localModelPopover }
    @State private var pendingPlusAction: PendingPlusAction? = nil
    @State private var isTapRecording = false

    init(
        text: Binding<String>,
        placeholder: String,
        context: MinimalComposerContext,
        models: [MinimalAgentOption],
        selectedModelID: Binding<String>,
        effort: Binding<MinimalEffortLevel>,
        contextRing: MinimalComposerContextConfig? = nil,
        modelPopover: Binding<Bool>? = nil,
        permissionLabel: String? = nil,
        quotedLine: String? = nil,
        onClearQuote: (() -> Void)? = nil,
        hasAttachments: Bool = false,
        playsSendHaptic: Bool = true,
        canSend: Bool = true,
        isSendingOrRunning: Bool = false,
        isLoadingModels: Bool = false,
        onRefreshModels: (() -> Void)? = nil,
        isSending: Bool = false,
        isWorking: Bool = false,
        stopAccessibilityID: String = "composer.stop",
        inputAccessibilityID: String = "composer.input",
        sendAccessibilityID: String = "composer.send",
        stopGuard: ComposerStopGuard? = nil,
        onStop: (() -> Void)? = nil,
        voice: MinimalCapsuleVoiceConfig? = nil,
        callbacks: MinimalCapsuleComposerCallbacks = .init(),
        onSend: @escaping () -> Void
    ) {
        self._text = text
        self.placeholder = placeholder
        self.context = context
        self.models = models
        self._selectedModelID = selectedModelID
        self._effort = effort
        self.contextRing = context == .work ? contextRing : nil
        self.externalModelPopover = modelPopover
        self.permissionLabel = permissionLabel
        self.quotedLine = quotedLine
        self.onClearQuote = onClearQuote
        self.hasAttachments = hasAttachments
        self.playsSendHaptic = playsSendHaptic
        self.canSend = canSend
        self.isSendingOrRunning = isSendingOrRunning
        self.isLoadingModels = isLoadingModels
        self.onRefreshModels = onRefreshModels
        self.isSending = isSending
        self.isWorking = isWorking
        self.stopAccessibilityID = stopAccessibilityID
        self.inputAccessibilityID = inputAccessibilityID
        self.sendAccessibilityID = sendAccessibilityID
        self.sharedStopGuard = stopGuard
        self.onStop = onStop
        self.voice = voice
        self.callbacks = callbacks
        self.onSend = onSend
    }

    // MARK: Derived State

    private var availableModels: [MinimalAgentOption] {
        models.isEmpty ? MinimalAgentOption.defaults : models
    }

    private var activeModel: MinimalAgentOption {
        availableModels.first(where: { $0.id == selectedModelID })
            ?? availableModels.first
            ?? MinimalAgentOption.defaults[0]
    }

    private var isClaudeSelected: Bool {
        activeModel.isClaudeBrand
    }

    private var hasText: Bool {
        text.contains { !$0.isWhitespace }
    }

    // Older hosts without a Stop action use the combined flag only for submission.
    private var submitting: Bool { isSending || (isSendingOrRunning && onStop == nil) }

    private var controls: ComposerControls {
        ComposerControls(hasDraft: hasText || hasAttachments, canSend: canSend,
                         sending: submitting,
                         working: isWorking || isSendingOrRunning, canStop: onStop != nil, hasVoice: voice != nil)
    }

    private var trimmedQuote: String? {
        guard let quotedLine else { return nil }
        let trimmed = quotedLine.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    // MARK: Body

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            if isTapRecording, let voiceConfig = voice {
                liveDictationPill(voiceConfig)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            if let quote = trimmedQuote {
                quotedLinePill(quote)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            capsuleBar
        }
        .animation(.easeOut(duration: 0.16), value: trimmedQuote != nil)
        .animation(.easeOut(duration: 0.16), value: isTapRecording)
        .task(id: pendingPlusAction) {
            guard let pending = pendingPlusAction else { return }
            try? await Task.sleep(for: .milliseconds(120))
            guard !Task.isCancelled else { return }
            pendingPlusAction = nil
            callbacks.action(pending)?()
        }
    }

    // MARK: Live Tap-to-Talk Dictation Pill

    private func liveDictationPill(_ voiceConfig: MinimalCapsuleVoiceConfig) -> some View {
        let liveVoice = VoiceInput.shared
        let liveText = liveVoice.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let statusText: String = {
            if liveVoice.phase == .finishing { return "识别中…" }
            if !liveText.isEmpty { return liveText }
            return liveVoice.phase == .starting ? "正在准备麦克风…" : "正在聆听… 点完成结束"
        }()

        return HStack(spacing: 8) {
            Circle()
                .fill(palette.bad)
                .frame(width: 7.5, height: 7.5)
                .accessibilityHidden(true)

            Text(statusText)
                .font(.system(.caption, weight: .medium))
                .foregroundStyle(palette.ink)
                .lineLimit(stacked ? 3 : 2)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                Haptics.tap()
                isTapRecording = false
                Task { @MainActor in
                    _ = await VoiceInput.shared.release(as: .cancel)
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(.caption2, weight: .semibold))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 24, height: 24)
                    .controlHitTarget()
            }
            .buttonStyle(.plain)
            .accessibilityLabel("取消语音输入")
            .accessibilityIdentifier("composer.voice.cancel")

            Button {
                Haptics.tap()
                Task { @MainActor in
                    let result = await VoiceInput.shared.releaseResult(as: .send)
                    isTapRecording = false
                    if let result { voiceConfig.onFinished(result.text, result.zone) }
                }
            } label: {
                Text("完成")
                    .font(.system(.caption, weight: .semibold))
                    .foregroundStyle(palette.invertedFg)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .frame(minHeight: 24)
                    .background(palette.invertedBg, in: Capsule())
                    .controlHitTarget()
            }
            .buttonStyle(.plain)
            .disabled(liveVoice.phase == .finishing)
            .accessibilityLabel("完成语音输入")
            .accessibilityIdentifier("composer.voice.done")
        }
        .padding(.leading, 11)
        .padding(.trailing, 7)
        .background(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .fill(palette.bad.opacity(palette.dark ? 0.16 : 0.08))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .strokeBorder(palette.bad.opacity(0.28), lineWidth: 0.75)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer.voice.dictationPill")
    }

    // MARK: Quoted Diff Pill

    private func quotedLinePill(_ quote: String) -> some View {
        HStack(spacing: 8) {
            Text("引用 \(quote)")
                .font(EloTypography.navSubtitleMono)
                .foregroundStyle(palette.secondary)
                .lineLimit(stacked ? 2 : 1)
                .truncationMode(.tail)

            Spacer(minLength: 0)

            if let onClearQuote {
                Button {
                    Haptics.tap()
                    onClearQuote()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(.caption2, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 22, height: 22)
                        .controlHitTarget()
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清除引用")
                .accessibilityIdentifier("composer.quote.clear")
            }
        }
        .padding(.vertical, onClearQuote == nil ? 5 : 0)
        .padding(.leading, 10)
        .padding(.trailing, onClearQuote == nil ? 10 : 6)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(palette.fill)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer.quote")
    }

    // MARK: Two-Row Composer Card (Full-Width Text On Top, Controls Below)

    private var capsuleBar: some View {
        VStack(alignment: .leading, spacing: 2) {
            inputField
            if stacked {
                modelPillButton
                    .padding(.horizontal, 8)
                HStack(spacing: 0) {
                    if !actions.isEmpty { plusButton }
                    Spacer(minLength: 8)
                    sendOrStopButton
                }
                .padding(.horizontal, 2)
            } else {
                HStack(spacing: 0) {
                    if !actions.isEmpty { plusButton }
                    Spacer(minLength: 8)
                    modelPillButton
                        .padding(.trailing, 4)
                    sendOrStopButton
                }
                .padding(.horizontal, 2)
            }
        }
        .padding(.bottom, 2)
        .modifier(ChatComposerGlass(focused: isInputFocused))
    }

    // MARK: Left `+` Button & Popover

    private var plusButton: some View {
        Button {
            Haptics.tap()
            modelPopover.wrappedValue = false
            showPlusPopover.toggle()
        } label: {
            Image(systemName: "plus")
                .font(.system(.callout, weight: .medium))
                .foregroundStyle(palette.ink)
                .frame(width: 32, height: 32)
                .background(showPlusPopover ? palette.fill : .clear, in: Circle())
                .controlHitTarget()
        }
        .buttonStyle(CapsulePressButtonStyle())
        .accessibilityLabel("附件与工具")
        .accessibilityIdentifier("composer.plus")
        .popover(
            isPresented: $showPlusPopover,
            attachmentAnchor: .rect(.bounds),
            arrowEdge: .bottom
        ) {
            Group {
                if typeSize.isAccessibilitySize {
                    ScrollView { plusPopoverContent }.presentationDetents([.medium, .large])
                } else { plusPopoverContent }
            }
                .environment(\.moshiPalette, palette)
                .preferredColorScheme(palette.dark ? .dark : .light)
                .presentationCompactAdaptation(typeSize.isAccessibilitySize ? .sheet : .popover)
                .presentationBackground(.regularMaterial)
        }
    }

    private var plusPopoverContent: some View {
        VStack(spacing: 0) {
            let (mediaTiles, rows) = MinimalCapsuleComposerCallbacks.splitPlusMenu(actions)
            if !mediaTiles.isEmpty {
                HStack(spacing: 2) {
                    ForEach(mediaTiles, id: \.self) { item in
                        plusMediaButton(title: item.title, symbol: item.symbol, action: item,
                                        accessibilityID: item.identifier)
                    }
                }
                .padding(6)
                if !rows.isEmpty { PopoverHairline() }
            }
            ForEach(rows, id: \.self) { item in
                plusActionRow(title: item.title, symbol: item.symbol,
                              trailingValue: item == .permission ? permissionLabel : nil,
                              showChevron: item == .permission, showDivider: item != rows.last,
                              action: item, accessibilityID: item.identifier)
            }
        }
        .frame(width: typeSize.isAccessibilitySize ? nil : 236)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func plusMediaButton(
        title: String,
        symbol: String,
        action: PendingPlusAction,
        accessibilityID: String
    ) -> some View {
        Button {
            schedulePlusAction(action)
        } label: {
            VStack(spacing: 4) {
                Image(systemName: symbol)
                    .font(.system(.callout, weight: .regular))
                    .foregroundStyle(palette.ink)
                    .frame(height: 20)
                Text(title)
                    .font(.system(.caption2, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(stacked ? 2 : 1)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        }
        .buttonStyle(PopoverSurfaceButtonStyle(cornerRadius: 11, highlight: palette.fill))
        .accessibilityIdentifier(accessibilityID)
    }

    private func plusActionRow(
        title: String,
        symbol: String,
        trailingValue: String?,
        showChevron: Bool,
        showDivider: Bool,
        action: PendingPlusAction,
        accessibilityID: String
    ) -> some View {
        VStack(spacing: 0) {
            Button {
                schedulePlusAction(action)
            } label: {
                HStack(spacing: 10) {
                    HStack(spacing: 9) {
                        Image(systemName: symbol)
                            .font(.system(.subheadline, weight: .regular))
                            .foregroundStyle(palette.secondary)
                            .frame(width: 18, height: 18)
                            .accessibilityHidden(true)

                        Text(title)
                            .font(.system(.footnote, weight: .medium))
                            .tracking(-0.15)
                            .foregroundStyle(palette.ink)
                            .lineLimit(stacked ? 2 : 1)
                    }

                    Spacer(minLength: 8)

                    if trailingValue != nil || showChevron {
                        HStack(spacing: 3) {
                            if let trailingValue, !trailingValue.isEmpty {
                                Text(trailingValue)
                                    .font(.system(.caption, weight: .regular))
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(stacked ? 2 : 1)
                            }
                            if showChevron {
                                Image(systemName: "chevron.right")
                                    .font(.system(.caption2, weight: .semibold))
                                    .foregroundStyle(palette.muted)
                                    .accessibilityHidden(true)
                            }
                        }
                    }
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(PopoverSurfaceButtonStyle(cornerRadius: 0, highlight: palette.fill))
            .accessibilityIdentifier(accessibilityID)

            if showDivider {
                PopoverHairline()
            }
        }
    }

    // MARK: Top Full-Width Input Field

    private var inputField: some View {
        TextField(
            "",
            text: $text,
            prompt: Text(placeholder)
                .font(EloTypography.bodyInput)
                .foregroundStyle(palette.placeholder),
            axis: .vertical
        )
        .textFieldStyle(.plain)
        .font(EloTypography.bodyInput)
        .foregroundStyle(palette.ink)
        .tint(palette.ink)
        .lineLimit(1...6)
        .focused($isInputFocused)
        .submitLabel(.send)
        .onSubmit {
            triggerSendIfAllowed()
        }
        .padding(.horizontal, 17)
        .padding(.top, 13)
        .padding(.bottom, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier(inputAccessibilityID)
    }

    // MARK: Model & Effort Pill

    private var modelPillButton: some View {
        MinimalModelPicker(availableModels: availableModels, selectedModelID: $selectedModelID,
                           effort: $effort, showModelPopover: modelPopover, contextRing: contextRing,
                           compactWidth: controls.showStop && controls.showSend,
                           isLoadingModels: isLoadingModels, onRefreshModels: onRefreshModels)
            .onChange(of: modelPopover.wrappedValue) { _, open in
                if open {
                    showPlusPopover = false
                    if contextRing != nil { isInputFocused = false }
                }
            }
    }

    // MARK: Far-Right Send / Stop Button

    @ViewBuilder
    private var sendOrStopButton: some View {
        let state = controls
        if state.showStop, let onStop {
            ComposerStopButton(guardState: stopGuard, accessibilityID: stopAccessibilityID, onStop: onStop)
        }
        if let voiceConfig = voice, !state.showStop && (isTapRecording || state.showVoice) {
            let voiceBackground = isClaudeSelected ? palette.claudeSendBackground : palette.invertedBg
            let voiceForeground = isClaudeSelected ? Color.white : palette.invertedFg
            CapsuleVoiceCircleButton(
                background: voiceBackground,
                foreground: voiceForeground,
                recordingBackground: palette.bad,
                size: 34,
                canEdit: voiceConfig.canEdit,
                releaseTitle: voiceConfig.releaseTitle,
                context: voiceConfig.context,
                finished: voiceConfig.onFinished,
                onQuickTap: voiceConfig.onSwitchToTalkBar,
                isTapRecording: $isTapRecording
            )
            .controlHitTarget()
            .disabled(isTapRecording && VoiceInput.shared.phase == .finishing)
            .animation(.easeInOut(duration: 0.18), value: isClaudeSelected)
        } else if state.showSend {
            let sendBackground = isClaudeSelected ? palette.claudeSendBackground : palette.invertedBg
            let sendForeground = isClaudeSelected ? Color.white : palette.invertedFg
            let buttonOpacity: Double = {
                if !canSend || submitting { return 0.45 }
                return state.sendEnabled ? 1.0 : 0.90
            }()

            Button {
                triggerSendIfAllowed()
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(.subheadline, weight: .semibold))
                    .foregroundStyle(sendForeground)
                    .frame(width: 34, height: 34)
                    .background(sendBackground, in: Circle())
                    .opacity(buttonOpacity)
                    .controlHitTarget()
            }
            .buttonStyle(CapsulePressButtonStyle())
            .disabled(!state.sendEnabled)
            .animation(.easeInOut(duration: 0.18), value: isClaudeSelected)
            .animation(.easeOut(duration: 0.14), value: hasText)
            .accessibilityLabel(isWorking ? "本轮结束后发送" : "发送")
            .accessibilityIdentifier(sendAccessibilityID)
            .keyboardShortcut(.return, modifiers: .command)
        }
    }

    // MARK: Helpers

    private func triggerSendIfAllowed() {
        guard controls.sendEnabled else { return }
        if playsSendHaptic { MoshiHaptics.play(.send) }
        showPlusPopover = false
        modelPopover.wrappedValue = false
        stopGuard.arm()
        onSend()
    }

    private func schedulePlusAction(_ action: PendingPlusAction) {
        Haptics.tap()
        pendingPlusAction = action
        showPlusPopover = false
    }
}

private extension MinimalAgentOption {
    var isClaudeBrand: Bool {
        isClaude || brand.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("claude")
    }
}

/// Shared by the Work capsule and the compact terminal-style status line.
struct MinimalModelPicker: View {
    let availableModels: [MinimalAgentOption]
    @Binding var selectedModelID: String
    @Binding var effort: MinimalEffortLevel
    @Binding var showModelPopover: Bool
    let contextRing: MinimalComposerContextConfig?
    var compactWidth = false
    var isLoadingModels = false
    var onRefreshModels: (() -> Void)? = nil
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    private var stacked: Bool { typeSize >= .xxLarge }
    private var activeModel: MinimalAgentOption {
        availableModels.first(where: { $0.id == selectedModelID }) ?? availableModels.first ?? MinimalAgentOption.defaults[0]
    }
    private var accessibilityValue: String {
        let label = activeModel.supportedEfforts.isEmpty ? activeModel.displayName
            : "\(activeModel.displayName)，思考深度\(activeModel.validEffort(effort).label)"
        return label + (contextRing.map { "，" + $0.accessibilityValue } ?? "")
    }

    var body: some View {
        Button {
            Haptics.tap()
            showModelPopover.toggle()
        } label: {
            HStack(spacing: 5) {
                if let contextRing {
                    ModelContextRingView(config: contextRing).fixedSize()
                } else {
                    MinimalAgentBrandGlyph(brand: activeModel.brand, isClaude: activeModel.isClaudeBrand, size: 12.5)
                }

                Text(activeModel.compactPillLabel(effort: effort))
                    .font(.system(.caption, weight: .medium))
                    .tracking(-0.1)
                    .foregroundStyle(showModelPopover ? palette.ink : palette.secondary)
                    .lineLimit(stacked ? 2 : 1)
                    .truncationMode(.tail)
            }
            .padding(.leading, 9)
            .padding(.trailing, 10)
            .padding(.vertical, 4)
            // `fixedSize` keeps the pill at its label's width; `maxWidth` alone would stretch it to
            // the cap. It also stops a slot rounded to whole pixels from clipping the last word.
            // Leave one extra hit target for Stop when a follow-up can be queued.
            .frame(maxWidth: stacked ? nil : (compactWidth ? 136 : 180))
            .fixedSize(horizontal: !stacked, vertical: false)
            .frame(minHeight: 28)
            .background(showModelPopover ? palette.fill : palette.bgSoft, in: Capsule())
            .overlay { Capsule().strokeBorder(palette.subtleLine, lineWidth: 0.5) }
            .controlHitTarget()
        }
        .buttonStyle(CapsulePressButtonStyle(pressedScale: 0.96))
        .accessibilityLabel("模型与思考深度")
        .accessibilityValue(accessibilityValue)
        .accessibilityIdentifier("composer.modelPill")
        .popover(
            isPresented: $showModelPopover,
            attachmentAnchor: .rect(.bounds),
            arrowEdge: .bottom
        ) {
            Group {
                if typeSize.isAccessibilitySize {
                    ScrollView { modelPopoverContent }.presentationDetents([.medium, .large])
                } else { modelPopoverContent }
            }
                .environment(\.moshiPalette, palette)
                .preferredColorScheme(palette.dark ? .dark : .light)
                .presentationCompactAdaptation(typeSize.isAccessibilitySize ? .sheet : .popover)
                .presentationBackground(.regularMaterial)
        }
    }

    private var modelPopoverContent: some View {
        MinimalModelPopover(
            models: availableModels,
            activeModel: activeModel,
            effort: $effort,
            isLoading: isLoadingModels,
            onRefresh: onRefreshModels,
            contextRing: contextRing
        ) { option in
            // Leave `effort` alone: hosts store it per model and clamp it when read. A write here can
            // still resolve to the previous model, and `setEffort(_:for:)` would then reselect it.
            selectedModelID = option.id
            showModelPopover = false
        }
    }
}

// MARK: - Model Popover

/// Thinking effort on top, then a two-level picker: providers first, one provider's models second.
///
/// This is a view of its own because a popover is hosted apart from its presenter, without the
/// presenter's transaction: `withAnimation` only reaches state that lives in here. Each opening
/// also starts with a fresh `drilledBrand`, and so at the provider list.
private struct MinimalModelPopover: View {
    let models: [MinimalAgentOption]
    let activeModel: MinimalAgentOption
    @Binding var effort: MinimalEffortLevel
    let isLoading: Bool
    let onRefresh: (() -> Void)?
    let contextRing: MinimalComposerContextConfig?
    let onSelect: (MinimalAgentOption) -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var stacked: Bool { typeSize >= .xxLarge }
    /// Row padding only shows once text outgrows the minimum heights.
    private var rowPadding: CGFloat { stacked ? 9 : 5 }
    @ScaledMetric(relativeTo: .caption) private var chevronSize: CGFloat = 10.5
    @ScaledMetric(relativeTo: .caption) private var refreshSize: CGFloat = 11.5
    @ScaledMetric(relativeTo: .caption) private var dotSize: CGFloat = 4.5
    @Namespace private var effortSegments
    /// Provider whose models are showing; `nil` shows the provider list.
    @State private var drilledBrand: String? = nil
    /// Height the current rows want, up to `maxListHeight`; `nil` until they are first measured.
    @State private var listHeight: CGFloat? = nil
    /// Bumped once a resize settles, to flash the indicator only on lists that really scroll.
    @State private var settledLists = 0

    private static let maxListHeight: CGFloat = 260
    private static let headerHeight: CGFloat = 44
    private static let defaultModelTitle = "默认"

    private struct BrandGroup: Identifiable {
        let brand: String
        let provider: String
        let isClaude: Bool
        var models: [MinimalAgentOption]
        var id: String { brand }
    }

    private var brandGroups: [BrandGroup] {
        var groups: [BrandGroup] = []
        var positions: [String: Int] = [:]
        for option in models {
            let brand = brandKey(option)
            if let position = positions[brand] {
                groups[position].models.append(option)
            } else {
                positions[brand] = groups.count
                groups.append(BrandGroup(brand: brand, provider: option.provider,
                                         isClaude: option.isClaude || brand.hasPrefix("claude"), models: [option]))
            }
        }
        return groups
    }

    private func brandKey(_ option: MinimalAgentOption) -> String {
        let key = option.brand.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return key.isEmpty ? option.provider.lowercased() : key
    }

    var body: some View {
        let groups = brandGroups
        // A lone provider has nothing to choose at the first level.
        let drilled = groups.count > 1 ? groups.first { $0.brand == drilledBrand } : groups.first

        return VStack(spacing: 0) {
            if let contextRing {
                ModelContextCard(config: contextRing)
                PopoverHairline()
            }
            if !activeModel.supportedEfforts.isEmpty {
                effortSection
                PopoverHairline()
            }

            Group {
                if let drilled {
                    modelLevel(drilled, showsBack: groups.count > 1)
                        .transition(reduceMotion ? .opacity : .move(edge: .trailing))
                } else {
                    providerLevel(groups)
                        .transition(reduceMotion ? .opacity : .move(edge: .leading))
                }
            }
            .clipped()
        }
        .frame(width: typeSize.isAccessibilitySize ? nil : (contextRing == nil ? 252 : 294))
    }

    /// The popover's only flexible part: it scrolls past about six rows, and gives up height
    /// first when a small screen with the keyboard up cannot fit the whole popover.
    @ViewBuilder
    private func popoverList<Rows: View>(focus id: String, @ViewBuilder rows: () -> Rows) -> some View {
        let rows = rows()
        if typeSize.isAccessibilitySize {
            rows // The sheet already scrolls.
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    rows.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                        withAnimation(listHeight == nil || reduceMotion ? nil : .easeOut(duration: 0.16)) {
                            listHeight = min(height, Self.maxListHeight)
                        } completion: {
                            settledLists += 1
                        }
                    }
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollIndicatorsFlash(trigger: settledLists)
                .modifier(ListHeight(height: listHeight ?? Self.maxListHeight, isMeasured: listHeight != nil))
                .clipped() // Otherwise rows scroll into the popover's arrow.
                .onAppear { proxy.scrollTo(id, anchor: .center) }
            }
        }
    }

    /// Interpolates the height in layout, not just on screen, so the popover resizes along with it.
    private struct ListHeight: ViewModifier, Animatable {
        var height: CGFloat
        let isMeasured: Bool
        nonisolated var animatableData: CGFloat {
            get { height }
            set { height = newValue }
        }

        func body(content: Content) -> some View {
            content.frame(idealHeight: isMeasured ? height : nil, maxHeight: height)
        }
    }

    private func drill(into brand: String?) {
        Haptics.select()
        withAnimation(.easeOut(duration: 0.16)) { drilledBrand = brand }
    }

    private func select(_ option: MinimalAgentOption) {
        Haptics.select()
        onSelect(option)
    }

    // MARK: Effort Section

    private var effortSection: some View {
        let trackColor = palette.dark ? Color.black.opacity(0.24) : palette.fill
        let activeSegmentColor = palette.dark ? palette.fill2 : palette.card
        let levels = activeModel.effortOptions
        let current = activeModel.validEffort(effort)

        return VStack(spacing: 0) {
            HStack {
                Text("思考深度")
                    .font(.system(.caption2, weight: .semibold))
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 8)
                Text(current.label)
                    .font(.system(.caption2, weight: .semibold))
                    .foregroundStyle(palette.ink)
            }
            .padding(.horizontal, 16)
            .padding(.top, typeSize.isAccessibilitySize ? 20 : 13)

            // Six levels share 224pt, so a segment cannot be 44pt wide. It is 44pt tall instead,
            // most of the extra height being touch area outside the track.
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 0),
                                     count: stacked ? 2 : levels.count), spacing: 0) {
                ForEach(levels) { level in
                    let isSelected = current == level
                    Button {
                        guard current != level else { return }
                        Haptics.select()
                        withAnimation(.spring(response: 0.22, dampingFraction: 0.86)) {
                            effort = level
                        }
                    } label: {
                        Text(level.label)
                            .font(.caption.weight(isSelected ? .semibold : .medium))
                            .foregroundStyle(isSelected ? palette.ink : palette.secondary)
                            .lineLimit(stacked ? 2 : 1)
                            .minimumScaleFactor(0.85)
                            .padding(.vertical, 4)
                            .frame(maxWidth: .infinity, minHeight: 28)
                            .matchedGeometryEffect(id: level, in: effortSegments)
                            .padding(.vertical, 8)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("composer.effort.\(level.rawValue)")
                    .accessibilityAddTraits(isSelected ? [.isSelected] : [])
                }
            }
            // One thumb behind every label, so it slides under the ones it passes.
            .background {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(activeSegmentColor)
                    .shadow(color: Color.black.opacity(palette.dark ? 0.28 : 0.09), radius: 3, x: 0, y: 1)
                    .matchedGeometryEffect(id: current, in: effortSegments, isSource: false)
            }
            .padding(.horizontal, 2)
            .background(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(trackColor)
                    .padding(.vertical, 6)
            )
            .padding(.horizontal, 12)
            .padding(.bottom, 5)
            // The host owns `effort`, so its change arrives here without the tap's transaction.
            .animation(reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.86), value: current)
        }
    }

    // MARK: Level 1 — Providers

    private func providerLevel(_ groups: [BrandGroup]) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Text("模型")
                    .font(.system(.caption2, weight: .semibold))
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                refreshControl
            }
            .padding(.leading, 16)
            .frame(minHeight: Self.headerHeight)

            popoverList(focus: brandKey(activeModel)) {
                VStack(spacing: 0) {
                    ForEach(groups) { providerRow($0) }
                }
                .padding(.bottom, 6)
            }
        }
    }

    private func providerRow(_ group: BrandGroup) -> some View {
        let isActive = group.brand == brandKey(activeModel)
        let drills = group.models.count > 1
        // The preview names a real model where it can; most lists open with a bare 「默认」.
        let preview = isActive ? activeModel
            : group.models.first { modelTitle($0) != Self.defaultModelTitle } ?? group.models[0]

        return Button {
            if drills { drill(into: group.brand) } else { select(group.models[0]) }
        } label: {
            HStack(spacing: 9) {
                MinimalAgentBrandGlyph(brand: group.brand, isClaude: group.isClaude, size: 16)

                Text(group.provider)
                    .font(.subheadline.weight(isActive ? .semibold : .medium))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)
                    .lineLimit(stacked ? 2 : 1)
                    .layoutPriority(1)

                Spacer(minLength: 8)

                HStack(spacing: 5) {
                    if isActive {
                        Circle()
                            .fill(palette.ink)
                            .frame(width: dotSize, height: dotSize)
                    }
                    // `Neon` reads better than a clipped `Gemini 4 Ne…`.
                    ViewThatFits(in: .horizontal) {
                        Text(modelTitle(preview))
                        Text(preview.shortLabel)
                    }
                    .font(.system(.caption))
                    .foregroundStyle(isActive ? palette.secondary : palette.muted)
                    .lineLimit(1)
                    // A single-model row picks directly; the slot stays so previews line up.
                    Image(systemName: "chevron.right")
                        .font(.system(size: chevronSize, weight: .semibold))
                        .foregroundStyle(palette.muted)
                        .opacity(drills ? 1 : 0)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, rowPadding)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(PopoverSurfaceButtonStyle(cornerRadius: 0, highlight: palette.fill))
        .accessibilityHint(drills ? "查看可选模型" : "")
        .accessibilityIdentifier(drills ? "composer.agentTab.\(group.brand)" : "composer.model.\(group.models[0].id)")
        .accessibilityAddTraits(isActive ? [.isSelected] : [])
    }

    // MARK: Level 2 — Models

    private func modelLevel(_ group: BrandGroup, showsBack: Bool) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                if showsBack {
                    Button {
                        drill(into: nil)
                    } label: {
                        HStack(spacing: 9) {
                            HStack(spacing: 3) {
                                Image(systemName: "chevron.left")
                                    .font(.system(size: chevronSize, weight: .semibold))
                                Text("返回")
                                    .font(.system(.caption, weight: .medium))
                            }
                            .foregroundStyle(palette.secondary)
                            modelLevelTitle(group)
                        }
                        .padding(.leading, 16)
                        .frame(maxWidth: .infinity, minHeight: Self.headerHeight, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("返回")
                    .accessibilityValue(group.provider)
                    .accessibilityIdentifier("composer.model.back")
                } else {
                    modelLevelTitle(group)
                        .padding(.leading, 16)
                        .frame(maxWidth: .infinity, minHeight: Self.headerHeight, alignment: .leading)
                }
                refreshControl
            }
            // Over the edge, not below it, so both levels' headers are the same height.
            .overlay(alignment: .bottom) { PopoverHairline() }

            popoverList(focus: activeModel.id) {
                VStack(spacing: 0) {
                    ForEach(group.models) { modelRow($0, in: group) }
                }
                .padding(.vertical, 4)
            }
        }
    }

    private func modelLevelTitle(_ group: BrandGroup) -> some View {
        HStack(spacing: 5) {
            MinimalAgentBrandGlyph(brand: group.brand, isClaude: group.isClaude, size: 13)
            Text(group.provider)
                .font(.system(.caption, weight: .semibold))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
        }
    }

    private func modelRow(_ option: MinimalAgentOption, in group: BrandGroup) -> some View {
        let isSelected = option.id == activeModel.id

        return Button {
            select(option)
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(modelTitle(option))
                        .font(.subheadline.weight(isSelected ? .semibold : .medium))
                        .tracking(-0.15)
                        .foregroundStyle(palette.ink)
                        .lineLimit(stacked ? 2 : 1)
                        .truncationMode(.middle)

                    if let subtitle = modelSubtitle(option, in: group) {
                        Text(subtitle)
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(palette.muted)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                Spacer(minLength: 8)

                if isSelected {
                    Image(systemName: "checkmark")
                        .font(.system(.footnote, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, rowPadding)
            .frame(minHeight: 42)
            .contentShape(Rectangle())
        }
        .buttonStyle(PopoverSurfaceButtonStyle(cornerRadius: 0, highlight: palette.fill))
        .accessibilityIdentifier("composer.model.\(option.id)")
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
    }

    private func modelTitle(_ option: MinimalAgentOption) -> String {
        let name = option.model.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? Self.defaultModelTitle : name
    }

    /// Only what the title and header leave out: another provider filed under the same brand
    /// (an API key beside the CLI), or an id carrying a snapshot date or a `[1m]` variant.
    private func modelSubtitle(_ option: MinimalAgentOption, in group: BrandGroup) -> String? {
        func words(_ text: String) -> Set<Substring> {
            Set(text.lowercased().split { !$0.isLetter && !$0.isNumber })
        }
        let known = words("\(option.brand) \(option.provider) \(modelTitle(option))")
        let details = [
            option.provider == group.provider ? nil : option.provider,
            words(option.cliModel).isSubset(of: known) ? nil : option.cliModel
        ].compactMap { $0 }
        return details.isEmpty ? nil : details.joined(separator: " · ")
    }

    @ViewBuilder
    private var refreshControl: some View {
        // Both states fill the same slot, with the glyph on the rows' trailing edge.
        if isLoading {
            ProgressView()
                .controlSize(.mini)
                .tint(palette.secondary)
                .frame(width: 44, height: Self.headerHeight)
        } else if let onRefresh {
            Button {
                Haptics.tap()
                onRefresh()
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: refreshSize, weight: .medium))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 44, height: Self.headerHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("刷新模型列表")
            .accessibilityIdentifier("composer.model.refresh")
        }
    }
}

private struct PopoverHairline: View {
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Rectangle()
            .fill(palette.subtleLine)
            .frame(height: 0.5)
    }
}

// MARK: - Private Supporting Types

enum PendingPlusAction: Hashable, Sendable, CaseIterable {
    case camera
    case photos
    case files
    case voice
    case permission
    case referenceRepoFile
    case openTerminal
    case referenceKnowledge

    var title: String {
        switch self {
        case .camera: "相机"
        case .photos: "照片"
        case .files: "文件"
        case .voice: "语音输入"
        case .permission: "权限"
        case .referenceRepoFile: "引用仓库文件"
        case .openTerminal: "直接打开终端"
        case .referenceKnowledge: "引用知识库"
        }
    }

    var symbol: String {
        switch self {
        case .camera: "camera"
        case .photos: "photo"
        case .files: "doc"
        case .voice: "mic"
        case .permission: "shield"
        case .referenceRepoFile: "chevron.left.forwardslash.chevron.right"
        case .openTerminal: "terminal"
        case .referenceKnowledge: "book.closed"
        }
    }

    var identifier: String {
        switch self {
        case .referenceRepoFile: "composer.plus.repoFile"
        case .openTerminal: "composer.plus.terminal"
        case .referenceKnowledge: "composer.plus.knowledge"
        default: "composer.plus.\(self)"
        }
    }
}

/// Official brand SVG renderer following the dual-world minimalist color rule:
/// Claude renders in `palette.claudeClay` (#D97757); all other brands render monochrome in `palette.ink`.
private struct MinimalAgentBrandGlyph: View {
    let brand: String
    let isClaude: Bool
    /// Given at the default text size; grows with the label beside it.
    @ScaledMetric private var size: CGFloat

    @Environment(\.moshiPalette) private var palette

    init(brand: String, isClaude: Bool, size: CGFloat) {
        self.brand = brand
        self.isClaude = isClaude
        _size = ScaledMetric(wrappedValue: size, relativeTo: .caption)
    }

    private var normalizedBrand: String {
        brand.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var assetName: String? {
        if isClaude { return "agent-claude" }
        switch normalizedBrand {
        case "claude", "claude-code", "claudeagent", "anthropic":
            return "agent-claude"
        case "codex", "openai", "chatgpt":
            return "agent-codex"
        case "gemini", "google":
            return "agent-gemini"
        case "antigravity", "agy":
            return "agent-antigravity-outline"
        case "opencode":
            return "agent-opencode"
        default:
            return nil
        }
    }

    private var tintColor: Color {
        (isClaude || normalizedBrand == "claude" || normalizedBrand == "anthropic")
            ? palette.claudeClay
            : palette.ink
    }

    var body: some View {
        Group {
            if let assetName {
                Image(assetName)
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .frame(width: size, height: size)
                    .foregroundStyle(tintColor)
            } else {
                Image(systemName: "sparkles")
                    .font(.system(size: size * 0.88, weight: .medium))
                    .foregroundStyle(tintColor)
                    .frame(width: size, height: size)
            }
        }
        .accessibilityHidden(true)
    }
}

private struct CapsulePressButtonStyle: ButtonStyle {
    var pressedScale: CGFloat = 0.92

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? pressedScale : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct PopoverSurfaceButtonStyle: ButtonStyle {
    let cornerRadius: CGFloat
    let highlight: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background {
                if configuration.isPressed {
                    if cornerRadius > 0 {
                        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                            .fill(highlight)
                    } else {
                        Rectangle().fill(highlight)
                    }
                }
            }
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
    }
}

// MARK: - Previews

#if DEBUG
private struct MinimalCapsuleComposerPreviewContainer: View {
    let dark: Bool
    let context: MinimalComposerContext

    @State private var text = ""
    @State private var selectedModelID = "claude-opus"
    @State private var effort: MinimalEffortLevel = .high
    @State private var quote: String?

    init(dark: Bool, context: MinimalComposerContext, initialQuote: String? = nil) {
        self.dark = dark
        self.context = context
        self._quote = State(initialValue: initialQuote)
    }

    var body: some View {
        let palette = Palette(dark: dark)
        VStack {
            Spacer()
            MinimalCapsuleComposer(
                text: $text,
                placeholder: context == .chat ? "询问 ELO" : "继续发消息…",
                context: context,
                models: MinimalAgentOption.defaults,
                selectedModelID: $selectedModelID,
                effort: $effort,
                permissionLabel: "自动",
                quotedLine: quote,
                onClearQuote: { quote = nil },
                onSend: { text = "" }
            )
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.background)
        .environment(\.moshiPalette, palette)
        .preferredColorScheme(dark ? .dark : .light)
    }
}

#Preview("Light · Chat") {
    MinimalCapsuleComposerPreviewContainer(dark: false, context: .chat)
}

#Preview("Dark · Work + Quote") {
    MinimalCapsuleComposerPreviewContainer(
        dark: true,
        context: .work,
        initialQuote: "L16 SidebarShell(worlds: [.chat, .work])"
    )
}
#endif

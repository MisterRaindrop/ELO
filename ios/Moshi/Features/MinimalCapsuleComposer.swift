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

// MARK: - Unified 46pt Single-Line Capsule Composer

/// Signature 46pt single-line capsule composer shared across Chat Home, Chat Session,
/// New Work, and Work Session. Uses native iOS compact frosted popovers for `+` attachments/tools
/// and inline model + reasoning effort selection.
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
    @State private var showModelPopover = false
    @State private var pendingPlusAction: PendingPlusAction? = nil
    @State private var isTapRecording = false

    init(
        text: Binding<String>,
        placeholder: String,
        context: MinimalComposerContext,
        models: [MinimalAgentOption],
        selectedModelID: Binding<String>,
        effort: Binding<MinimalEffortLevel>,
        permissionLabel: String? = nil,
        quotedLine: String? = nil,
        onClearQuote: (() -> Void)? = nil,
        hasAttachments: Bool = false,
        playsSendHaptic: Bool = true,
        canSend: Bool = true,
        isSendingOrRunning: Bool = false,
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
        self.permissionLabel = permissionLabel
        self.quotedLine = quotedLine
        self.onClearQuote = onClearQuote
        self.hasAttachments = hasAttachments
        self.playsSendHaptic = playsSendHaptic
        self.canSend = canSend
        self.isSendingOrRunning = isSendingOrRunning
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
        activeModel.isClaude || activeModel.brand
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .hasPrefix("claude")
    }

    private var hasText: Bool {
        text.contains { !$0.isWhitespace }
    }

    private var isSendEnabled: Bool {
        canSend && (hasText || hasAttachments) && !isSendingOrRunning
    }

    private var shouldShowVoiceButton: Bool {
        voice != nil && !isSendingOrRunning && !hasText && !hasAttachments
    }

    private var trimmedQuote: String? {
        guard let quotedLine else { return nil }
        let trimmed = quotedLine.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private var capsuleBackground: Color {
        palette.dark ? palette.settingsCard : palette.card
    }

    private var capsuleBorderColor: Color {
        isInputFocused ? palette.decorative : palette.subtleLine
    }

    private var capsuleShadowColor: Color {
        Color.black.opacity(palette.dark ? 0.36 : 0.05)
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

    // MARK: 46pt Single-Line Capsule Bar

    private var capsuleBar: some View {
        // Radius 23pt is an exact Capsule at 46pt single-line height (23 = 7pt inset + 16pt button radius)
        // and maintains clean concentric geometry if the user wraps to 2–4 lines.
        let shape = RoundedRectangle(cornerRadius: 23, style: .continuous)

        return VStack(spacing: 0) {
            HStack(alignment: .bottom, spacing: 0) {
                if !actions.isEmpty { plusButton }
                inputField
                if !stacked { modelPillButton }
                sendOrStopButton
            }
            if stacked { modelPillButton.padding(.horizontal, 8) }
        }
        .padding(1)
        .frame(minHeight: 46)
        .background(capsuleBackground, in: shape)
        .overlay(
            shape.strokeBorder(capsuleBorderColor, lineWidth: 1)
        )
        .shadow(color: capsuleShadowColor, radius: 12, x: 0, y: 3)
        .animation(.easeOut(duration: 0.15), value: isInputFocused)
    }

    // MARK: Left `+` Button & Popover

    private var plusButton: some View {
        Button {
            Haptics.tap()
            showModelPopover = false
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
            let media = actions.filter { $0 == .camera || $0 == .photos || $0 == .files }
            let rows = actions.filter { !media.contains($0) }
            if !media.isEmpty {
                HStack(spacing: 2) {
                    ForEach(media, id: \.self) { item in
                        plusMediaButton(title: item.title, symbol: item.symbol, action: item,
                                        accessibilityID: item.identifier)
                    }
                }
                .padding(6)
                if !rows.isEmpty { popoverHairline }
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
                popoverHairline
            }
        }
    }

    // MARK: Center Input Field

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
        .lineLimit(1...4)
        .focused($isInputFocused)
        .submitLabel(.send)
        .onSubmit {
            triggerSendIfAllowed()
        }
        .padding(.leading, 3)
        .padding(.trailing, 2)
        .padding(.vertical, 5)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .center)
        .accessibilityIdentifier("composer.input")
    }

    // MARK: Right-Inner Model & Effort Pill + Popover

    private var modelPillButton: some View {
        Button {
            Haptics.tap()
            showPlusPopover = false
            showModelPopover.toggle()
        } label: {
            HStack(spacing: 4.5) {
                MinimalAgentBrandGlyph(
                    brand: activeModel.brand,
                    isClaude: isClaudeSelected,
                    size: 12.5
                )

                Text(activeModel.compactPillLabel(effort: effort))
                    .font(.system(.caption, weight: .medium))
                    .tracking(-0.1)
                    .foregroundStyle(showModelPopover ? palette.ink : palette.secondary)
                    .lineLimit(stacked ? 2 : 1)
                    .truncationMode(.tail)
            }
            .padding(.leading, 7)
            .padding(.trailing, 8)
            .padding(.vertical, 4)
            .frame(minHeight: 28)
            .frame(maxWidth: stacked ? .infinity : 120)
            .background(showModelPopover ? palette.fill : palette.bgSoft, in: Capsule())
            .controlHitTarget()
        }
        .buttonStyle(CapsulePressButtonStyle(pressedScale: 0.96))
        .layoutPriority(1)
        .accessibilityLabel("模型与思考深度")
        .accessibilityValue(activeModel.supportedEfforts.isEmpty ? activeModel.displayName
            : "\(activeModel.displayName)，思考深度\(activeModel.validEffort(effort).label)")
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
        let trackColor = palette.dark ? Color.black.opacity(0.24) : palette.fill
        let activeSegmentColor = palette.dark ? palette.fill2 : palette.card

        return VStack(spacing: 0) {
            if !activeModel.supportedEfforts.isEmpty {
                let levels = activeModel.effortOptions
                let current = activeModel.validEffort(effort)
                HStack {
                    Text("思考深度")
                        .font(.system(.caption2, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                    Spacer(minLength: 8)
                    Text(current.label)
                        .font(.system(.caption2, weight: .semibold))
                        .foregroundStyle(palette.ink)
                }
                .padding(.horizontal, 14)
                .padding(.top, 11)
                .padding(.bottom, 7)

                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 2),
                                           count: stacked ? 2 : levels.count), spacing: 2) {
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
                                .frame(maxWidth: .infinity)
                                .frame(minHeight: 26)
                                .background {
                                    if isSelected {
                                        RoundedRectangle(cornerRadius: 7.5, style: .continuous)
                                            .fill(activeSegmentColor)
                                            .shadow(
                                                color: Color.black.opacity(palette.dark ? 0.28 : 0.09),
                                                radius: 3,
                                                x: 0,
                                                y: 1
                                            )
                                    }
                                }
                                .controlHitTarget()
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("composer.effort.\(level.rawValue)")
                        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
                    }
                }
                .padding(2.5)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(trackColor)
                )
                .padding(.horizontal, 12)
                .padding(.bottom, 11)

                popoverHairline
            }

            // Section 2: 模型 list (selecting dismisses popover)
            HStack {
                Text("模型")
                    .font(.system(.caption2, weight: .semibold))
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .padding(.top, 10)
            .padding(.bottom, 4)

            if availableModels.count > 7, !typeSize.isAccessibilitySize {
                ScrollView {
                    modelListRows
                }
                .scrollIndicators(.hidden)
                .frame(maxHeight: 294)
            } else {
                modelListRows
            }
        }
        .frame(width: typeSize.isAccessibilitySize ? nil : 278)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var modelListRows: some View {
        VStack(spacing: 0) {
            ForEach(Array(availableModels.enumerated()), id: \.element.id) { index, option in
                let isSelected = option.id == activeModel.id
                let optionIsClaude = option.isClaude || option.brand
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .lowercased()
                    .hasPrefix("claude")

                Button {
                    Haptics.select()
                    selectedModelID = option.id
                    showModelPopover = false
                } label: {
                    HStack(spacing: 10) {
                        HStack(spacing: 9) {
                            MinimalAgentBrandGlyph(
                                brand: option.brand,
                                isClaude: optionIsClaude,
                                size: 16
                            )

                            let layout = stacked ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                                                 : AnyLayout(HStackLayout(spacing: 4))
                            layout {
                                Text(option.provider)
                                    .font(.subheadline.weight(isSelected ? .semibold : .medium))
                                    .tracking(-0.15)
                                    .foregroundStyle(palette.ink)

                                if !option.model.isEmpty {
                                    Text(option.model)
                                        .font(.system(.footnote, weight: .regular))
                                        .tracking(-0.15)
                                        .foregroundStyle(palette.secondary)
                                }
                            }
                            .lineLimit(stacked ? 2 : 1)
                            .truncationMode(.tail)
                        }

                        Spacer(minLength: 8)

                        if isSelected {
                            Image(systemName: "checkmark")
                                .font(.system(.footnote, weight: .semibold))
                                .foregroundStyle(palette.ink)
                                .accessibilityHidden(true)
                        }
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(PopoverSurfaceButtonStyle(cornerRadius: 0, highlight: palette.fill))
                .accessibilityIdentifier("composer.model.\(option.id)")
                .accessibilityAddTraits(isSelected ? [.isSelected] : [])

                if index < availableModels.count - 1 {
                    popoverHairline
                }
            }
        }
    }

    // MARK: Far-Right Send / Stop Button

    @ViewBuilder
    private var sendOrStopButton: some View {
        if isSendingOrRunning, let onStop {
            Button {
                Haptics.tap()
                onStop()
            } label: {
                Image(systemName: "stop.fill")
                    .font(.system(.caption2, weight: .semibold))
                    .foregroundStyle(Color.white)
                    .frame(width: 32, height: 32)
                    .background(palette.bad, in: Circle())
                    .controlHitTarget()
            }
            .buttonStyle(CapsulePressButtonStyle())
            .accessibilityLabel("停止")
            .accessibilityIdentifier("composer.stop")
        } else if let voiceConfig = voice, (isTapRecording || shouldShowVoiceButton) {
            let voiceBackground = isClaudeSelected ? palette.claudeSendBackground : palette.invertedBg
            let voiceForeground = isClaudeSelected ? Color.white : palette.invertedFg
            CapsuleVoiceCircleButton(
                background: voiceBackground,
                foreground: voiceForeground,
                recordingBackground: palette.bad,
                size: 44,
                canEdit: voiceConfig.canEdit,
                releaseTitle: voiceConfig.releaseTitle,
                context: voiceConfig.context,
                finished: voiceConfig.onFinished,
                onQuickTap: voiceConfig.onSwitchToTalkBar,
                isTapRecording: $isTapRecording
            )
            .disabled(isTapRecording && VoiceInput.shared.phase == .finishing)
            .animation(.easeInOut(duration: 0.18), value: isClaudeSelected)
        } else {
            let sendBackground = isClaudeSelected ? palette.claudeSendBackground : palette.invertedBg
            let sendForeground = isClaudeSelected ? Color.white : palette.invertedFg
            let buttonOpacity: Double = {
                if !canSend || isSendingOrRunning { return 0.45 }
                return isSendEnabled ? 1.0 : 0.90
            }()

            Button {
                triggerSendIfAllowed()
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(.subheadline, weight: .semibold))
                    .foregroundStyle(sendForeground)
                    .frame(width: 32, height: 32)
                    .background(sendBackground, in: Circle())
                    .opacity(buttonOpacity)
                    .controlHitTarget()
            }
            .buttonStyle(CapsulePressButtonStyle())
            .disabled(!isSendEnabled)
            .animation(.easeInOut(duration: 0.18), value: isClaudeSelected)
            .animation(.easeOut(duration: 0.14), value: hasText)
            .accessibilityLabel("发送")
            .accessibilityIdentifier("composer.send")
        }
    }

    // MARK: Helpers

    private var popoverHairline: some View {
        Rectangle()
            .fill(palette.subtleLine)
            .frame(height: 0.5)
    }

    private func triggerSendIfAllowed() {
        guard isSendEnabled else { return }
        if playsSendHaptic { MoshiHaptics.play(.send) }
        showPlusPopover = false
        showModelPopover = false
        onSend()
    }

    private func schedulePlusAction(_ action: PendingPlusAction) {
        Haptics.tap()
        pendingPlusAction = action
        showPlusPopover = false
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
    let size: CGFloat

    @Environment(\.moshiPalette) private var palette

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

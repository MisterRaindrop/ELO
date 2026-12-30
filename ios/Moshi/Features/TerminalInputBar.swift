import SwiftUI
import UIKit
import GhosttyTerminal
import MoshiCore

/// Typed text stays on the phone until the user presses Send.
enum TerminalSubmission {
    enum Failure: LocalizedError {
        case controlCharacter, tooLarge, multilineUnsupported
        var errorDescription: String? {
            switch self {
            case .controlCharacter: "文本包含终端控制字符，请移除后再发送。"
            case .tooLarge: "输入内容过长，请缩短到 32 KB 以内。"
            case .multilineUnsupported: "当前程序不支持整段粘贴，请逐行发送，或切换直接输入。"
            }
        }
    }
    static func encode(_ text: String, bracketedPaste: Bool) throws -> String {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        guard normalized.utf8.count <= 32_768 else { throw Failure.tooLarge }
        guard !normalized.unicodeScalars.contains(where: { ($0.value < 32 && $0.value != 9 && $0.value != 10) || (127...159).contains($0.value) }) else { throw Failure.controlCharacter }
        guard bracketedPaste || !normalized.contains("\n") else { throw Failure.multilineUnsupported }
        // Bracketed paste preserves multiline text as one edit in supporting CLIs.
        return (bracketedPaste ? "\u{1b}[200~" + normalized + "\u{1b}[201~" : normalized) + "\r"
    }
}

struct TerminalInputBar: View {
    @Bindable var model: LiveTerminalModel
    @Binding var directInput: Bool
    let currentScope: () -> ConversationScope?
    /// Session and host names, handed to speech recognition as words to expect.
    var voiceNames: [String] = []
    var attach: (() -> Void)? = nil
    var addImage: (() -> Void)? = nil
    var editKeys: () -> Void = {}
    /// While a prompt is open only the card and the field stay; the keys come back with the keyboard.
    var hidesKeys = false
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var composing = false
    @State private var showDirectionPad = false
    private var items: [TerminalToolbarItem] { TerminalToolbarItem.row(ids: store.preferences.terminalToolbar, shortcuts: store.preferences.terminalShortcuts) }
    private var keyboardShown: Bool { model.draftFocused || (directInput && model.view?.isFirstResponder == true) }

    var body: some View {
        VStack(spacing: 0) {
            if !hidesKeys || directInput || keyboardShown {
            HStack(spacing: 2) {
                Button { Haptics.select(); directInput.toggle() } label: {
                    if store.claudeStyle { Text(directInput ? "直连" : "编辑").modifier(TUIKeycap(on: directInput)).controlHitTarget() }
                    else {
                        Text(directInput ? "直连" : "编辑").font(.caption.weight(.bold)).padding(.horizontal, 9).frame(height: 28)
                            .background(palette.floatingButton, in: Capsule())
                            .controlHitTarget()
                    }
                }.buttonStyle(.plain).accessibilityLabel(directInput ? "直接输入" : "输入框")
                    .accessibilityHint("切换：写好再发，或每个按键直接发到终端").accessibilityIdentifier("terminal.inputMode")
                ScrollView(.horizontal) {
                    HStack(spacing: 2) { ForEach(items) { keyButton($0) } }
                }.scrollIndicators(.hidden)
                Rectangle().fill(palette.terminalRule).frame(width: 1, height: 22)
                Menu {
                    Button("自定义快捷键", systemImage: "keyboard.badge.ellipsis", action: editKeys)
                    if let addImage { Button("添加图片", systemImage: "photo", action: addImage) }
                    if let attach { Button("添加附件", systemImage: "paperclip", action: attach) }
                    Button("粘贴", systemImage: "doc.on.clipboard") { model.view?.paste(nil) }
                } label: {
                    if store.claudeStyle { Text("⋯").modifier(TUIKeycap(on: false)).controlHitTarget() }
                    else { Text("⋯").font(.system(size: 19, weight: .bold)).controlHitTarget() }
                }
                    .accessibilityLabel("更多按键操作").accessibilityIdentifier("terminal.toolbar.more")
                Button {
                    if keyboardShown { model.draftFocused = false; model.view?.resignFirstResponder() }
                    else if directInput { _ = model.view?.becomeFirstResponder() }
                    else { model.draftFocused = true }
                } label: {
                    if store.claudeStyle { Text(keyboardShown ? "收起" : "键盘").modifier(TUIKeycap(on: keyboardShown)).controlHitTarget() }
                    else { keyboardLabel.controlHitTarget() }
                }.buttonStyle(.plain).accessibilityLabel("显示或收起键盘").accessibilityIdentifier("terminal.keyboard")
            }
            .modifier(ToolbarStrip(claudeStyle: store.claudeStyle, directInput: directInput, palette: palette))
            }
            // Its own view: typing re-renders only the draft row, not the shortcut keys.
            if !directInput {
                TerminalDraftRow(model: model, composing: $composing, currentScope: currentScope, voiceNames: voiceNames)
            }
        }
        .background {
            if store.claudeStyle { palette.terminalBackground }
            else { palette.toolbarBackground.overlay(alignment: .top) { Rectangle().fill(palette.terminalRule).frame(height: 0.5) } }
        }
        .foregroundStyle(palette.terminalText)
            .onChange(of: directInput) { _, direct in
                model.prepareForInput()
                model.draftFocused = false
                Task { @MainActor in
                    await Task.yield()
                    if direct { _ = model.view?.becomeFirstResponder() }
                    else { model.view?.resignFirstResponder(); model.draftFocused = true }
                }
            }
            .onDisappear { showDirectionPad = false; model.draftFocused = false; _ = model.view?.resignFirstResponder() }
    }

    private var keyboardLabel: some View {
        Image(systemName: keyboardShown ? "keyboard.chevron.compact.down" : "keyboard")
            .font(.system(size: 16, weight: .semibold)).frame(width: 38, height: 34)
            .foregroundStyle(palette.toolbarIcon)
    }

    @ViewBuilder private func keyButton(_ item: TerminalToolbarItem) -> some View {
        let glyph = item.glyph
        let size: CGFloat = glyph.count > 2 ? 12 : glyph.count == 2 ? 13 : 16
        switch item {
        case .builtin(let key):
            switch key.action {
            case .modifier(let name):
                let flag: TerminalInputModifiers = name == "ctrl" ? .ctrl : name == "alt" ? .alt : .shift
                let locked = model.lockedModifiers.contains(flag), on = locked || model.stickyModifiers.contains(flag)
                Button { model.toggleModifier(flag) } label: {
                    label(locked ? glyph + " 锁" : glyph, size: size, on: on)
                }.buttonStyle(.plain).accessibilityLabel(key.title).accessibilityValue(locked ? "已锁定" : on ? "作用于下一个键" : "关")
                    .accessibilityIdentifier("terminal.key.\(item.accessibilityID)")
            case .directionPad:
                Button { showDirectionPad.toggle() } label: { label(glyph, isDirectionPad: key.isDirectionPad, size: size, on: showDirectionPad) }
                    .buttonStyle(.plain).accessibilityLabel("终端方向键").accessibilityIdentifier("terminal.directionPad.toggle")
                    .accessibilityValue(showDirectionPad ? "已展开" : "已收起")
                    .popover(isPresented: $showDirectionPad, attachmentAnchor: .rect(.bounds), arrowEdge: .bottom) {
                        directionPad.presentationCompactAdaptation(.popover).presentationBackground(.ultraThinMaterial)
                    }
            case .chords(let sequence):
                Button { key.id == "bksp" ? backspace() : model.perform(sequence: sequence, title: key.title) } label: { label(glyph, size: size, on: false) }
                    .buttonStyle(.plain).disabled(!model.connected || model.isSendingDraft)
                    .accessibilityLabel(key.title).accessibilityIdentifier("terminal.key.\(item.accessibilityID)")
            case .text(let text):
                Button { type(text) } label: { label(glyph, size: size, on: false) }
                    .buttonStyle(.plain).disabled(!model.connected || model.isSendingDraft)
                    .accessibilityLabel(key.title).accessibilityIdentifier("terminal.key.\(item.accessibilityID)")
            case .paste:
                Button { model.view?.paste(nil) } label: { label(glyph, size: size, on: false) }
                    .buttonStyle(.plain).disabled(!model.connected || model.isSendingDraft)
                    .accessibilityLabel("粘贴").accessibilityIdentifier("terminal.key.paste")
            }
        case .custom(let shortcut):
            Button { model.perform(shortcut) } label: { label(glyph, size: 11, on: false) }
                .buttonStyle(.plain).disabled(!model.connected || model.isSendingDraft)
                .accessibilityLabel(shortcut.title).accessibilityIdentifier("terminal.key.\(item.accessibilityID)")
        }
    }
    @ViewBuilder private func label(_ text: String, isDirectionPad: Bool = false, size: CGFloat, on: Bool) -> some View {
        if store.claudeStyle {
            Group {
                if isDirectionPad { DirectionPadIcon(size: size) } else { Text(text) }
            }.modifier(TUIKeycap(on: on)).controlHitTarget()
        } else {
            TerminalKeyGlyph(glyph: text, isDirectionPad: isDirectionPad, size: size)
                .lineLimit(1)
                .padding(.horizontal, 6).frame(minWidth: 36, minHeight: 32)
                .foregroundStyle(on ? palette.terminalBackground : palette.toolbarIcon)
                .background(on ? palette.terminalText : .clear, in: Capsule())
                .controlHitTarget()
        }
    }
    /// A symbol key types into the draft while composing, else straight to the terminal.
    private func type(_ text: String) {
        if directInput {
            let modifiers = model.consumeModifiers()
            if !modifiers.isEmpty, let key = TerminalKey.named(text) { model.sendKey(key, modifiers: modifiers) }
            else { model.send(text) }
        } else {
            if let editor = model.draftEditorView, editor.isFirstResponder { editor.insertText(text) }
            else { model.draft += text; model.draftFocused = true }
        }
    }
    private var directionPad: some View {
        Grid(horizontalSpacing: 6, verticalSpacing: 6) {
            GridRow {
                Button(action: backspace) {
                    Image(systemName: "delete.left").font(.system(size: 18, weight: .semibold)).frame(width: 48, height: 48)
                }.buttonStyle(TerminalPadKeyStyle(ink: palette.ink, accent: palette.accent, prominent: false, secondary: true))
                    .disabled(!model.connected || model.isSendingDraft)
                    .accessibilityLabel("退格").accessibilityHint("有草稿时删除草稿，否则删除终端光标前的字符")
                    .accessibilityIdentifier("terminal.direction.backspace")
                padKey("上", symbol: "chevron.up", value: .arrowUp, id: "up")
                Button { showDirectionPad = false } label: {
                    Image(systemName: "xmark").font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(palette.secondary).frame(width: 48, height: 48)
                }.buttonStyle(.plain).accessibilityLabel("收起方向键").accessibilityIdentifier("terminal.directionPad.close")
            }
            GridRow {
                padKey("左", symbol: "chevron.left", value: .arrowLeft, id: "left")
                padKey("回车", symbol: "return", value: .enter, id: "enter", prominent: true)
                padKey("右", symbol: "chevron.right", value: .arrowRight, id: "right")
            }
            GridRow {
                Color.clear.frame(width: 48, height: 48).accessibilityHidden(true)
                padKey("下", symbol: "chevron.down", value: .arrowDown, id: "down")
                Menu { key("Ctrl-D", .d, modifiers: .ctrl) } label: {
                    Image(systemName: "ellipsis").font(.body.weight(.semibold))
                        .foregroundStyle(palette.secondary).frame(width: 48, height: 48)
                }.accessibilityLabel("更多终端按键").accessibilityIdentifier("terminal.moreKeys")
            }
        }.padding(10).foregroundStyle(palette.ink)
            .accessibilityElement(children: .contain).accessibilityLabel("终端方向键")
    }
    private func padKey(_ label: String, symbol: String, value: TerminalKey, id: String, prominent: Bool = false, secondary: Bool = false) -> some View {
        Button { model.sendKey(value) } label: {
            Image(systemName: symbol).font(.system(size: secondary ? 18 : 20, weight: .semibold))
                .frame(width: 48, height: 48)
        }.buttonStyle(TerminalPadKeyStyle(ink: palette.ink, accent: palette.accent, prominent: prominent, secondary: secondary))
            .disabled(!model.connected || model.isSendingDraft)
            .accessibilityLabel(label).accessibilityHint("发送到远端终端")
            .accessibilityIdentifier("terminal.direction.\(id)")
    }
    private func backspace() {
        if !directInput && !model.draft.isEmpty {
            if let editor = model.draftEditorView { editor.deleteBackward() }
            else { model.draft.removeLast() }
        } else { model.sendKey(.backspace) }
    }
    private func key(_ label: String, _ value: TerminalKey, modifiers: TerminalInputModifiers = []) -> some View {
        Button(label) { model.sendKey(value, modifiers: modifiers) }.font(.system(size: 12, weight: .medium, design: .monospaced))
            .frame(minWidth: label == "Ctrl-C" ? 54 : 44, minHeight: 44).disabled(!model.connected || model.isSendingDraft)
            .accessibilityIdentifier("terminal.key.\(label)")
    }
}

private struct TerminalDraftRow: View {
    @Bindable var model: LiveTerminalModel
    @Binding var composing: Bool
    let currentScope: () -> ConversationScope?
    var voiceNames: [String] = []
    @State private var talk = VoiceSettings.shared.preferences.talkBar
    @Environment(\.moshiPalette) private var palette
    @Environment(WorkspaceStore.self) private var store
    var body: some View {
        let scratch = model.scratch
        if !scratch.pendingVoice.isEmpty {
            HStack {
                Text("未发送的转写：\(scratch.pendingVoice)").lineLimit(2)
                Spacer()
                Button("追加到草稿") {
                    guard model.scratch === scratch, scratch.matches(currentScope()) else { return }
                    scratch.text = SegmentedTranscript.join(scratch.text, scratch.pendingVoice)
                    scratch.pendingVoice = ""
                    editDraft()
                }
                Button("丢弃") { scratch.pendingVoice = "" }
            }.font(.caption).padding(.horizontal, 12)
        }
        if store.claudeStyle { tuiBody } else { appBody }
    }
    /// Claude TUI: a bordered `>` prompt with ⏎, like Claude Code's own input.
    private var tuiBody: some View {
        let c = TUIColors(palette)
        return VStack(alignment: .leading, spacing: 4) {
            imageStrip
            if talk && !model.draft.isEmpty {
                VoiceDraftPreview(text: model.draft, font: TUIColors.font, foreground: palette.terminalText, secondary: c.secondary,
                                  background: c.user, terminal: true) { editDraft() }.padding(.horizontal, 12)
            }
            HStack(alignment: .bottom, spacing: 6) {
                VoiceBarToggle(talk: $talk, tint: c.secondary)
                if talk {
                    holdButton(background: c.user, foreground: palette.terminalText).padding(.vertical, 4)
                } else {
                    Text(">").font(TUIColors.font).foregroundStyle(c.secondary).padding(.bottom, 10)
                    ZStack(alignment: .topLeading) {
                        if model.draft.isEmpty {
                            Text("Try \"fix lint errors\"").font(TUIColors.font).foregroundStyle(c.secondary)
                                .padding(.leading, 2).padding(.top, 10).allowsHitTesting(false)
                        }
                        editor
                    }
                }
                Button { MoshiHaptics.play(.send); submitCurrentDraft() } label: {
                    Group { if model.isSendingDraft { ProgressView().controlSize(.small) } else { Text("⏎").font(.system(size: 15, weight: .bold, design: .monospaced)) } }
                        .foregroundStyle(canSend ? c.orange : c.rule).controlHitTarget()
                }.buttonStyle(.plain).disabled(!canSend).accessibilityLabel("发送到终端").accessibilityIdentifier("terminal.send")
            }.padding(.horizontal, 8)
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(c.rule))
                .padding(.horizontal, 12).padding(.top, 2).padding(.bottom, 10)
            if let error = model.draftError {
                Text(error).font(.caption).foregroundStyle(palette.bad).padding(.horizontal, 16).padding(.bottom, 8)
            }
        }
    }
    private var editor: some View {
        TerminalDraftEditor(text: $model.draft, focused: $model.draftFocused, composing: $composing,
            foreground: UIColor(palette.terminalText), tint: UIColor(palette.claude),
            register: { model.draftEditorView = $0 }, onBeginEditing: { model.prepareForInput() }, onEmptyDelete: { model.sendKey(.backspace) })
            .accessibilityIdentifier("terminal.draft")
    }
    /// Two layers flush with the keyboard: the key strip above, and this row. Images sit
    /// small inside the field instead of taking a layer of their own.
    private var appBody: some View {
        VStack(spacing: 6) {
            if talk && !model.draft.isEmpty {
                VoiceDraftPreview(text: model.draft, foreground: palette.terminalText, secondary: palette.terminalSecondary,
                                  background: palette.floatingButton, terminal: true) { editDraft() }
            }
            HStack(alignment: .bottom, spacing: 2) {
                VoiceBarToggle(talk: $talk, tint: palette.terminalSecondary, size: 30)
                if talk {
                    holdButton(background: palette.floatingButton, foreground: palette.terminalText)
                } else {
                    HStack(alignment: .bottom, spacing: 6) {
                        inlineImages
                        ZStack(alignment: .topLeading) {
                            if model.draft.isEmpty {
                                Text(model.images.isEmpty ? "发消息或输入命令" : "说点什么，和图片一起发").font(.body).foregroundStyle(palette.terminalSecondary)
                                    .lineLimit(1).padding(.leading, 2).padding(.top, 10).allowsHitTesting(false)
                            }
                            editor
                        }
                    }.padding(.horizontal, 8)
                        .background(palette.floatingButton, in: .rect(cornerRadius: 20))
                        .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(palette.terminalRule, lineWidth: 0.5))
                }
                Button { MoshiHaptics.play(.send); submitCurrentDraft() } label: {
                    Group {
                        if model.isSendingDraft { ProgressView().controlSize(.small).tint(palette.terminalBackground) }
                        else { Image(systemName: "arrow.up").font(.system(size: 15, weight: .bold)) }
                    }.frame(width: 32, height: 32).foregroundStyle(canSend ? palette.terminalBackground : palette.terminalSecondary)
                        .background(canSend ? palette.terminalText : palette.terminalRule, in: .circle)
                        .controlHitTarget()
                }.buttonStyle(.plain).disabled(!canSend).accessibilityLabel("发送到终端").accessibilityIdentifier("terminal.send")
            }
            if let error = model.draftError {
                Text(error).font(.caption).foregroundStyle(palette.bad).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
            }
        }.padding(.horizontal, 10).padding(.vertical, 7)
    }
    private func submitCurrentDraft(_ target: LiveTerminalModel.DraftTarget? = nil) {
        let target = target ?? model.draftTarget(scope: currentScope(), connection: store.connectionGeneration)
        Task {
            await model.submitDraft {
                target.matches(model, scope: currentScope(), connection: store.connectionGeneration)
            }
        }
    }

    private var canSend: Bool { model.connected && !model.isSendingDraft && !composing && model.hasDraft }
    private func editDraft() { talk = false; model.draftFocused = true }
    /// What was said joins the draft. Enter is pressed only when the user chose "直接发出"
    /// and let go on the arc; sliding right to 转文字 never presses it.
    private func holdButton(background: Color, foreground: Color) -> some View {
        let release = VoiceSettings.shared.preferences.afterRelease
        return HoldToTalkButton(background: background, foreground: foreground, terminal: true, title: model.draft.isEmpty ? "按住 说话" : "按住 接着说",
                         canEdit: true, releaseTitle: release.title(terminal: true),
                         context: {
                             let screen = model.view?.assistantScreen().text ?? ""
                             return VoiceContext(names: voiceNames, recentText: String(screen.suffix(3_000)))
                         },
                         captureCompletion: {
                             let target = model.draftTarget(scope: currentScope(), connection: store.connectionGeneration)
                             target.scratch.recordingVoice = true
                             return { text, zone in
                                 defer { target.scratch.recordingVoice = false }
                                 guard let text, let updated = model.acceptVoice(text, target: target,
                                     scope: currentScope(), connection: store.connectionGeneration) else { return }
                                 if zone == .send, updated.scope != nil, release == .send,
                                    VoiceSettings.shared.preferences.afterRelease == .send {
                                     submitCurrentDraft(updated)
                                 }
                             }
                         })
    }
    /// Attached images, small inside the field; each path is typed only when the draft is sent.
    private var inlineImages: some View {
        ForEach(Array(model.images.enumerated()), id: \.element.id) { index, image in
            Group {
                if let thumbnail = image.thumbnail { Image(uiImage: thumbnail).resizable().scaledToFill() }
                else { Image(systemName: "photo").font(.caption).foregroundStyle(palette.terminalSecondary) }
            }
            .frame(width: 30, height: 30).background(palette.toolbarBackground).clipShape(.rect(cornerRadius: 6))
            .overlay(alignment: .topTrailing) {
                Button { model.images.removeAll { $0.id == image.id } } label: {
                    Image(systemName: "xmark.circle.fill").font(.system(size: 14)).symbolRenderingMode(.palette)
                        .foregroundStyle(.white, Color.black.opacity(0.7))
                        .frame(width: 26, height: 26, alignment: .topTrailing).contentShape(Rectangle())
                }.buttonStyle(.plain).offset(x: 6, y: -6)
                    .accessibilityLabel("移除图片 \(index + 1)").accessibilityIdentifier("terminal.image.remove.\(index)")
            }
            .padding(.vertical, 5).padding(.top, 2)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("图片 \(index + 1)").accessibilityIdentifier("terminal.image.\(index)")
        }
    }
    /// Attached images as thumbnails; each path is typed only when the draft is sent.
    @ViewBuilder private var imageStrip: some View {
        if !model.images.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Array(model.images.enumerated()), id: \.element.id) { index, image in
                        ZStack(alignment: .topTrailing) {
                            Group {
                                if let thumbnail = image.thumbnail { Image(uiImage: thumbnail).resizable().scaledToFill() }
                                else { Image(systemName: "photo").foregroundStyle(palette.terminalSecondary) }
                            }
                            .frame(width: 54, height: 54).background(palette.toolbarBackground).clipShape(.rect(cornerRadius: 10))
                            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(palette.terminalRule, lineWidth: 0.5))
                            .padding(.top, 6).padding(.trailing, 6)
                            Button { model.images.removeAll { $0.id == image.id } } label: {
                                Image(systemName: "xmark.circle.fill").font(.system(size: 18)).symbolRenderingMode(.palette)
                                    .foregroundStyle(.white, Color.black.opacity(0.6))
                            }.buttonStyle(.plain).accessibilityLabel("移除图片 \(index + 1)").accessibilityIdentifier("terminal.image.remove.\(index)")
                        }
                        .accessibilityElement(children: .contain)
                        .accessibilityLabel("图片 \(index + 1)").accessibilityIdentifier("terminal.image.\(index)")
                    }
                }.padding(.horizontal, 14)
            }.padding(.bottom, 6)
        }
    }
}

/// The inverted-T arrangement of a keyboard's arrow keys.
struct DirectionPadIcon: View {
    let size: CGFloat

    var body: some View {
        let gap = size * 0.12
        VStack(spacing: gap) {
            arrow("up")
            HStack(spacing: gap) {
                arrow("left")
                arrow("down")
                arrow("right")
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("方向键")
    }

    private func arrow(_ direction: String) -> some View {
        Image(systemName: "arrowtriangle.\(direction).fill")
            .resizable()
            .scaledToFit()
            .frame(width: size * 0.44, height: size * 0.44)
    }
}

/// The shortcut keys: a flat strip in the app style, bordered keycaps in the Claude TUI style.
private struct ToolbarStrip: ViewModifier {
    let claudeStyle: Bool
    let directInput: Bool
    let palette: Palette
    func body(content: Content) -> some View {
        if claudeStyle {
            content.padding(.horizontal, 6).frame(height: 48).foregroundStyle(palette.toolbarIcon)
                .padding(.horizontal, 8).padding(.top, 6).padding(.bottom, directInput ? 6 : 2)
        } else {
            content.padding(.horizontal, 6).frame(height: 44).foregroundStyle(palette.toolbarIcon)
                .overlay(alignment: .bottom) { if !directInput { Rectangle().fill(palette.terminalRule).frame(height: 0.5) } }
        }
    }
}

private struct TerminalPadKeyStyle: ButtonStyle {
    let ink: Color
    let accent: Color
    let prominent: Bool
    let secondary: Bool
    @Environment(\.isEnabled) private var enabled
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(prominent ? accent : ink.opacity(secondary ? 0.65 : 1))
            .background(configuration.isPressed ? accent.opacity(0.28) : (prominent ? accent.opacity(0.13) : ink.opacity(0.06)), in: .rect(cornerRadius: 15))
            .overlay(RoundedRectangle(cornerRadius: 15).strokeBorder(ink.opacity(0.07), lineWidth: 0.5))
            .opacity(enabled ? 1 : 0.35)
    }
}

/// UIKit owns marked text, selection, and the Chinese candidate bar. Never feed
/// these intermediate edits to the remote terminal or overwrite an active IME.
struct TerminalDraftEditor: UIViewRepresentable {
    @Binding var text: String
    @Binding var focused: Bool
    @Binding var composing: Bool
    let foreground: UIColor
    let tint: UIColor
    let register: (UITextView) -> Void
    let onBeginEditing: () -> Void
    let onEmptyDelete: () -> Void
    func makeUIView(context: Context) -> UITextView {
        let view = TerminalDraftTextView()
        view.onEmptyDelete = onEmptyDelete
        register(view)
        view.delegate = context.coordinator
        view.accessibilityIdentifier = "terminal.draft"
        view.accessibilityLabel = "输入消息或命令"
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.backgroundColor = .clear
        view.textContainerInset = UIEdgeInsets(top: 9, left: 2, bottom: 9, right: 2)
        view.textContainer.lineFragmentPadding = 0
        view.autocapitalizationType = .none; view.autocorrectionType = .no
        view.smartQuotesType = .no; view.smartDashesType = .no; view.spellCheckingType = .no
        view.inputAssistantItem.leadingBarButtonGroups = []; view.inputAssistantItem.trailingBarButtonGroups = []
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }
    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        if let view = view as? TerminalDraftTextView { view.onEmptyDelete = onEmptyDelete }
        if view.markedTextRange == nil, view.text != text { view.text = text }
        view.textColor = foreground; view.tintColor = tint
        if focused && !view.isFirstResponder { view.becomeFirstResponder() }
        if !focused && view.isFirstResponder { view.resignFirstResponder() }
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width else { return nil }
        return CGSize(width: width, height: context.coordinator.height(of: uiView, width: width))
    }
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: TerminalDraftEditor
        init(_ parent: TerminalDraftEditor) { self.parent = parent }
        /// SwiftUI asks for the size about 40 times per keystroke, with widths 0,
        /// ∞ and the real width (plus float drift), and each TextKit measurement
        /// lays out the whole draft. Measure each pixel width once per text and font.
        private var measuredText = "", measuredFont: CGFloat = 0
        private var heights = [Int: CGFloat]()
        private(set) var lastWidth: CGFloat?
        func height(of view: UITextView, width: CGFloat) -> CGFloat {
            // The minimum-size probe: a zero-width layout would put every glyph on its own line.
            guard width > 1 else { return 40 }
            let font = view.font?.pointSize ?? 0, text = view.text ?? ""
            if font != measuredFont || text != measuredText { heights = [:]; measuredFont = font; measuredText = text }
            let key = width.isFinite ? Int((width * view.traitCollection.displayScale).rounded()) : Int.max
            if width.isFinite { lastWidth = width }
            if let height = heights[key] { return height }
            let height = min(116, max(40, view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height))
            heights[key] = height
            return height
        }
        func textViewDidChange(_ view: UITextView) {
            parent.text = view.text
            if parent.composing != (view.markedTextRange != nil) { parent.composing = view.markedTextRange != nil }
            // Re-layout the screen only when the editor's height changes (a new line).
            guard let width = lastWidth else { view.invalidateIntrinsicContentSize(); return }
            let key = Int((width * view.traitCollection.displayScale).rounded())
            let previous = heights[key]
            if height(of: view, width: width) != previous { view.invalidateIntrinsicContentSize() }
        }
        func textViewDidChangeSelection(_ view: UITextView) {
            if parent.composing != (view.markedTextRange != nil) { parent.composing = view.markedTextRange != nil }
        }
        func textViewDidBeginEditing(_ view: UITextView) { parent.onBeginEditing(); parent.focused = true }
        func textViewDidEndEditing(_ view: UITextView) { parent.focused = false; parent.composing = false }
    }
}

final class TerminalDraftTextView: UITextView {
    var onEmptyDelete: (() -> Void)?
    override func deleteBackward() {
        if text.isEmpty && markedTextRange == nil { onEmptyDelete?() }
        else { super.deleteBackward() }
    }
}

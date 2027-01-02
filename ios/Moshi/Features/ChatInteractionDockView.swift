import MoshiCore
import SwiftUI

enum ChatAccent {
    static let blue = Color(hex: 0x3E63D8)
    static let amber = Color(hex: 0xE79A2B)
    static let green = Color(hex: 0x2FAE5D)
    static let red = Color(hex: 0xE5534B)
}

struct ChatCardSurface: ViewModifier {
    var radius: CGFloat = 18
    var overTerminal = false
    @Environment(\.moshiPalette) private var palette

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        let surface = overTerminal ? palette.floatingCard : palette.dark ? Color(hex: 0x17171D) : .white
        content
            .background(surface, in: shape)
            .overlay(shape.strokeBorder(palette.ink.opacity(0.09), lineWidth: 1))
            .overlay(shape.strokeBorder(.white.opacity(0.09), lineWidth: 1).mask(alignment: .top) {
                Rectangle().frame(height: 2)
            })
            .shadow(color: .black.opacity(palette.dark ? 0.22 : 0.05), radius: 1, y: 1)
            .shadow(color: .black.opacity(palette.dark ? 0.2 : 0.06), radius: 10, y: 5)
    }
}

struct ChatPillStyle: ButtonStyle {
    var primary = false
    var blocked = false
    var emphasized = false
    @Environment(\.moshiPalette) private var palette
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.footnote.weight(primary ? .semibold : .medium))
            .foregroundStyle(primary ? .white : palette.ink)
            .multilineTextAlignment(.center)
            .padding(.horizontal, primary ? 16 : 12)
            .padding(.vertical, 7)
            .background(primary ? ChatAccent.blue.opacity(blocked ? 0.52 : 1)
                        : emphasized || configuration.isPressed ? palette.fill : .clear, in: Capsule())
            .opacity(enabled ? 1 : 0.45)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.98 : 1)
            .frame(minHeight: 40)
            .contentShape(Rectangle())
    }
}

/// Size to the content until the reading area needs to scroll. Leave the
/// footer accessible even for long prompts and large Dynamic Type sizes.
struct ChatCappedScroll<Content: View>: View {
    let limit: CGFloat
    var showsCardShadows = false
    @ViewBuilder let content: () -> Content
    @State private var height: CGFloat?

    var body: some View {
        ScrollView {
            content().frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self, of: { ceil($0.size.height) }) { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollClipDisabled(showsCardShadows && (height ?? .infinity) <= limit)
        .frame(idealHeight: min(limit, height ?? limit), maxHeight: min(limit, height ?? limit))
    }
}

struct ChatDockAlert: View {
    let text: String
    var caution = false
    var body: some View {
        Label(text, systemImage: "exclamationmark.triangle")
            .font(.caption).foregroundStyle(caution ? ChatAccent.amber : ChatAccent.red)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier(caution ? "approval.caution" : "approval.error")
    }
}

struct ChatDockTag: View {
    let text: String
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        Text(text).font(.caption.weight(.medium))
            .lineLimit(1).truncationMode(.middle)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .foregroundStyle(palette.secondary).background(palette.fill, in: Capsule())
    }
}

struct ChatInteractionDockView: View {
    let interaction: ChatInteractionModel
    var pendingCount = 0
    var busy = false
    var error: String?
    var overTerminal = false
    var screen: String?
    let onSubmit: (ChatInteractionSubmission) -> Void
    var onOpenTerminal: (() -> Void)?
    var onOpenFile: ((String) -> Void)?
    var onDismiss: (() -> Void)?
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        var local = palette
        if overTerminal {
            local = Palette(dark: palette.terminalDark)
            local.increasedContrast = palette.increasedContrast
        }
        return ChatDockContent(dock: self)
            .id(interaction.dockIdentity)
            .environment(\.moshiPalette, local)
            .environment(\.colorScheme, local.dark ? .dark : .light)
    }
}

private struct ChatDockContent: View {
    let dock: ChatInteractionDockView
    @State private var wizard: ChatQuestionDraft?
    @State private var collapsed = false
    @State private var submitted = false
    @State private var submittingSecret = false
    @State private var note = ""
    @State private var mode: String?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    init(dock: ChatInteractionDockView) {
        self.dock = dock
        if case .question(let q) = dock.interaction, !q.questions.isEmpty {
            _wizard = State(initialValue: ChatQuestionDraft(q))
        }
        if case .review(let r) = dock.interaction { _mode = State(initialValue: r.executionModes?.first) }
    }

    private var interaction: ChatInteractionModel { dock.interaction }
    private var title: String {
        if submitted { return lang.t("Submitted", zh: "已提交") }
        return collapsed ? interaction.displayTitle : wizard?.question.question ?? interaction.displayTitle
    }

    private var symbol: String {
        if submitted { return "checkmark" }
        switch interaction {
        case .question: return "questionmark.circle"
        case .review: return "doc.text"
        case .handoff: return "terminal"
        case .permission(let p):
            return p.category == "command" ? "terminal" : p.category == "mcpTool" ? "powerplug" : "shield"
        }
    }

    private var mark: some View {
        Image(systemName: symbol)
            .font(.system(.body, weight: .medium))
            .foregroundStyle(submitted ? ChatAccent.green : palette.secondary)
            .frame(width: 20, height: 20)
            .overlay(alignment: .topTrailing) {
                if !submitted && (interaction.kind == "permission" || interaction.kind == "question") {
                    Circle().fill(interaction.kind == "permission" ? ChatAccent.amber : ChatAccent.blue)
                        .frame(width: 6, height: 6).offset(x: 1, y: -1)
                }
            }
            .accessibilityHidden(true)
    }

    private func icon(_ name: String, _ label: String, id: String, angle: Double = 0,
                      action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: name).font(.subheadline.weight(.medium))
                .rotationEffect(.degrees(angle)).frame(width: 36, height: 36)
                .contentShape(Circle())
        }
        .buttonStyle(.plain).foregroundStyle(palette.secondary)
        .accessibilityLabel(label).accessibilityIdentifier(id)
    }

    private var tools: some View {
        HStack(spacing: 0) {
            if dock.pendingCount > 1 {
                let count = dock.pendingCount - 1
                let label = lang.t("\(count) more pending", zh: "还有 \(count) 个待处理")
                ViewThatFits(in: .horizontal) {
                    Text(label).fixedSize()
                    Text("+\(count)").accessibilityLabel(label)
                }
                .font(.caption).foregroundStyle(palette.secondary)
                .padding(.horizontal, 7).padding(.vertical, 3).background(palette.fill, in: Capsule())
            }
            if !collapsed, let draft = wizard, draft.prompt.questions.count > 1 {
                icon("arrow.left", lang.t("Previous", zh: "上一题"), id: "approval.previous") {
                    wizard?.move(draft.page - 1)
                }.disabled(dock.busy || draft.page == 0)
                Text("\(draft.page + 1)/\(draft.prompt.questions.count)")
                    .font(.footnote.monospacedDigit()).fixedSize()
                icon("arrow.right", lang.t("Next", zh: "下一题"), id: "approval.next") {
                    wizard?.move(draft.page + 1)
                }.disabled(dock.busy || draft.last)
            }
            icon("chevron.down", collapsed ? lang.t("Expand", zh: "展开") : lang.t("Collapse", zh: "折叠"),
                 id: "approval.collapse", angle: collapsed ? 180 : 0) { toggle() }
            if !collapsed, wizard?.prompt.canDecline == true {
                icon("xmark", lang.t("Decline", zh: "拒绝"), id: "approval.decline") {
                    submit(.question(answers: [], action: "decline"))
                }.disabled(dock.busy)
            }
            if dock.overTerminal, let dismiss = dock.onDismiss {
                icon("xmark.circle", lang.t("Dismiss card", zh: "收起卡片"), id: "approval.dismiss", action: dismiss)
            }
        }
    }

    private func toggle() {
        wizard?.revealed = false
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { collapsed.toggle() }
    }

    private var heading: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            mark
            Text(title).font(.subheadline.weight(.semibold))
                .foregroundStyle(submitted ? ChatAccent.green : palette.ink)
                .lineLimit(collapsed ? 1 : nil).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder private var header: some View {
        if collapsed {
            HStack(spacing: 4) {
                Button(action: toggle) { heading.contentShape(Rectangle()) }.buttonStyle(.plain)
                tools
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 4) {
                    heading.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 0)
                    tools.fixedSize()
                }
                VStack(alignment: .leading, spacing: 2) {
                    HStack { mark; Spacer(minLength: 0); tools }
                    ChatCappedScroll(limit: 100) {
                        Text(title).font(.subheadline.weight(.semibold))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            if let draft = wizard, draft.heading.tag != nil || draft.multiple {
                HStack {
                    if let tag = draft.heading.tag { ChatDockTag(text: tag) }
                    if draft.multiple {
                        Text(lang.t("Select multiple", zh: "可多选")).font(.caption).foregroundStyle(palette.secondary)
                    }
                }.padding(.leading, 29)
            }
        }
    }

    private func submit(_ answer: ChatInteractionAnswerModel) {
        guard !dock.busy, !submitted else { return }
        submittingSecret = interaction.containsSecret
        wizard?.revealed = false
        dock.onSubmit(.init(interaction: interaction, structured: answer))
    }

    private var error: String? {
        if let warning = wizard?.warning { return warning }
        guard let error = dock.error, !error.isEmpty else { return nil }
        return interaction.containsSecret ? lang.t("Submission failed. Please retry.", zh: "提交失败，请重试。") : error
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if !collapsed && !submitted {
                if let error { ChatDockAlert(text: error) }
                card.disabled(dock.busy)
            }
        }
        .padding(.horizontal, collapsed ? 10 : 14)
        .padding(.vertical, collapsed ? 4 : 12)
        .font(.footnote).foregroundStyle(palette.ink)
        .modifier(ChatCardSurface(radius: collapsed ? 28 : 18, overTerminal: dock.overTerminal))
        .tint(ChatAccent.blue)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval.card")
        .transition(reduceMotion ? .opacity : .offset(y: 8).combined(with: .opacity))
        .onChange(of: dock.busy) { prior, busy in
            guard prior, !busy, submittingSecret else { return }
            submittingSecret = false
            if dock.error == nil {
                wizard = nil
                submitted = true
                collapsed = false
            }
        }
    }

    @ViewBuilder private var card: some View {
        let height: CGFloat = verticalSizeClass == .compact ? 108 : 220
        switch interaction {
        case .question:
            if let draft = Binding($wizard) {
                ChatQuestionWizardView(draft: draft, limit: height, submit: submit)
            } else {
                ChatHandoffCardView(title: title, reason: interaction.detail ?? title, onOpenTerminal: dock.onOpenTerminal)
            }
        case .permission(let permission):
            ChatPermissionCardView(permission: permission, note: $note, screen: dock.screen, limit: height, submit: submit)
        case .review(let review):
            ChatArtifactReviewView(review: review, note: $note, mode: $mode, limit: height,
                                   onOpenFile: dock.onOpenFile, submit: submit)
        case .handoff(let handoff):
            ChatHandoffCardView(title: title, reason: handoff.reason, terminal: handoff.target == "terminal",
                                screen: dock.screen, onOpenTerminal: dock.onOpenTerminal)
        }
    }
}

struct ChatQuestionWizardView: View {
    @Binding var draft: ChatQuestionDraft
    let limit: CGFloat
    let submit: (ChatInteractionAnswerModel) -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var editing: Bool

    private var question: ChatQuestionModel { draft.question }
    private var input: Binding<String> {
        Binding(get: { draft.answer.otherText ?? "" }, set: { draft.write($0) })
    }
    private var placeholder: String { question.placeholder ?? lang.t("Your answer", zh: "填写您的回答") }
    private var other: String { lang.t("Other (write your answer)", zh: "其他（填写您的回答）") }

    private func number(_ index: Int, checked: Bool) -> some View {
        ZStack {
            if checked && draft.multiple { Image(systemName: "checkmark").transition(.scale.combined(with: .opacity)) }
            else { Text("\(index + 1)").minimumScaleFactor(0.65) }
        }
        .font(.caption.weight(.semibold).monospacedDigit())
        .frame(width: 20, height: 20)
        .foregroundStyle(checked ? Color.white : palette.secondary)
        .background(checked ? ChatAccent.blue : palette.fill, in: .rect(cornerRadius: 6))
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: checked)
        .accessibilityHidden(true)
    }

    private func option(_ option: ChatOptionModel, index: Int) -> some View {
        let checked = draft.answer.optionIds.contains(option.id)
        return Button {
            editing = false
            draft.pick(option.id, zh: lang.isChinese)
        } label: {
            HStack(alignment: .top, spacing: 9) {
                number(index, checked: checked)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(option.label).fixedSize(horizontal: false, vertical: true)
                        if option.recommended == true { ChatDockTag(text: lang.t("Recommended", zh: "推荐")) }
                    }
                    if let value = option.description, !value.isEmpty {
                        Text(value).font(.caption).foregroundStyle(palette.secondary)
                    }
                    if let preview = option.preview, !preview.isEmpty {
                        Text(verbatim: preview).font(.caption.monospaced()).padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(palette.fill, in: .rect(cornerRadius: 8))
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 10).padding(.vertical, 8).frame(minHeight: 40)
            .background(checked ? ChatAccent.blue.opacity(0.12) : .clear, in: .rect(cornerRadius: 10))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(checked ? .isSelected : [])
        .accessibilityIdentifier("approval.option.\(option.id)")
    }

    private var otherField: some View {
        let checked = draft.answer.otherText != nil
        return HStack(spacing: 9) {
            Button {
                draft.pick(nil, zh: lang.isChinese)
                editing = draft.answer.otherText != nil
            } label: {
                HStack(spacing: 9) {
                    number(question.options.count, checked: checked)
                    if !checked {
                        Text(other).foregroundStyle(palette.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }.frame(minHeight: 40).contentShape(Rectangle())
            }
            .buttonStyle(.plain).accessibilityLabel(other)
            .accessibilityAddTraits(checked ? .isSelected : []).accessibilityIdentifier("approval.other")
            if checked {
                TextField(placeholder, text: input, axis: .vertical).focused($editing)
                    .lineLimit(1...4).accessibilityLabel(other).accessibilityIdentifier("approval.otherText")
                    .onAppear { editing = true }
            }
        }
        .padding(.horizontal, 10)
        .background(checked ? ChatAccent.blue.opacity(0.12) : .clear, in: .rect(cornerRadius: 10))
    }

    @ViewBuilder private var field: some View {
        if question.isSecret {
            HStack(spacing: 9) {
                Image(systemName: "lock").foregroundStyle(palette.secondary)
                Group {
                    if draft.revealed { TextField(placeholder, text: input).privacySensitive() }
                    else { SecureField(placeholder, text: input) }
                }
                .autocorrectionDisabled().textInputAutocapitalization(.never).focused($editing)
                .accessibilityLabel(question.question).accessibilityIdentifier("approval.secret")
                .onSubmit { advance() }
                Button { draft.revealed.toggle() } label: {
                    Image(systemName: draft.revealed ? "eye.slash" : "eye").frame(width: 36, height: 36)
                }
                .accessibilityLabel(draft.revealed ? lang.t("Hide", zh: "隐藏") : lang.t("Show", zh: "显示"))
            }
        } else {
            TextField(placeholder, text: input, axis: .vertical).lineLimit(2...6).focused($editing)
                .accessibilityLabel(question.question).accessibilityIdentifier("approval.text")
        }
    }

    private func advance(skip: Bool = false) {
        editing = false
        if let answer = draft.advance(skip: skip, zh: lang.isChinese) { submit(answer) }
    }

    var body: some View {
        ChatCappedScroll(limit: limit) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(draft.heading.notes, id: \.self) { Text($0).foregroundStyle(palette.secondary).padding(.vertical, 4) }
                if draft.textOnly {
                    field.padding(10).background(palette.fill, in: .rect(cornerRadius: 12))
                } else {
                    ForEach(Array(question.options.enumerated()), id: \.offset) { index, value in option(value, index: index) }
                }
            }
        }.id(question.id)
        .onChange(of: draft.page) { editing = draft.textOnly || draft.answer.otherText != nil }
        if question.allowOther && !draft.textOnly { otherField }
        HStack(spacing: 2) {
            Spacer(minLength: 0)
            if draft.prompt.canSkip {
                Button(lang.t("Skip", zh: "跳过")) { advance(skip: true) }.buttonStyle(ChatPillStyle())
            }
            Button(draft.last ? lang.t("Submit", zh: "提交") : lang.t("Continue", zh: "继续")) { advance() }
                .buttonStyle(ChatPillStyle(primary: true, blocked: draft.incomplete(zh: lang.isChinese) != nil))
                .accessibilityIdentifier("approval.submit")
        }
    }
}

private struct ChatDecisionActions: View {
    let choices: [ChatDecisionModel]
    @Binding var note: String
    var review = false
    let decide: (ChatDecisionModel, String?) -> Void
    @Environment(\.eloLanguage) private var lang
    @Environment(\.moshiPalette) private var palette

    private func label(_ choice: ChatDecisionModel, lead: Bool) -> String {
        if review && lead && ["", "approve", "proceed", "continue"].contains(choice.label.trimmingCharacters(in: .whitespaces).lowercased()) {
            return lang.t("Continue", zh: "继续")
        }
        if lang.isChinese {
            switch choice.label {
            case "Allow once": return "允许一次"
            case "Allow": return "允许"
            case "Deny": return "拒绝"
            case "Cancel": return "取消"
            default: break
            }
        }
        return choice.label
    }

    private var buttons: some View {
        let primary = ChatDecisionOrder.lead(choices, review: review)
        let allow = primary.flatMap { ChatDecisionOrder.approves($0) ? $0 : nil } ?? choices.first(where: ChatDecisionOrder.approves)
        let deny = choices.first { $0.effect == .deny }
        return ForEach(ChatDecisionOrder.ordered(choices, review: review)) { choice in
            let isLead = choice == primary
            let comment = choice.comment == "none" || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : note
            Button { decide(choice, comment) } label: {
                VStack(spacing: 1) {
                    Text(label(choice, lead: isLead))
                    if !review, let scope = ChatDecisionOrder.subtitle(choice, zh: lang.isChinese) {
                        Text(scope).font(.caption2).opacity(0.8)
                    }
                }
            }
            .buttonStyle(ChatPillStyle(primary: isLead && (review || choice.defaultFocus != true),
                                       emphasized: choice.defaultFocus == true || comment != nil))
            .disabled(!ChatDecisionOrder.accepts(comment, for: choice))
            .accessibilityHint(choice.description ?? "")
            .accessibilityIdentifier(choice == allow ? "approval.allow" : choice == deny ? "approval.deny" : "approval.decision.\(choice.id)")
        }
    }

    var body: some View {
        if choices.contains(where: { $0.comment != "none" }) {
            let placeholder = review ? lang.t("Suggest changes", zh: "提出修改意见")
                : lang.t("Reason for rejection or changes", zh: "拒绝或修改说明")
            TextField(placeholder, text: $note, axis: .vertical)
                .lineLimit(1...4).padding(.horizontal, 13).padding(.vertical, 9)
                .background(palette.fill, in: .rect(cornerRadius: 15))
                .accessibilityIdentifier("approval.note")
        }
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 2) { buttons }.fixedSize(horizontal: true, vertical: false)
            ChatCappedScroll(limit: 144) {
                VStack(alignment: .trailing, spacing: 2) { buttons }.frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

private struct ChatTerminalPrompt: View {
    let screen: String
    @Environment(\.eloLanguage) private var lang
    @State private var expanded = false
    var body: some View {
        DisclosureGroup(lang.t("Terminal prompt", zh: "终端里的提示"), isExpanded: $expanded) {
            if expanded {
                Text(verbatim: screen).font(.caption.monospaced()).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .font(.caption).accessibilityIdentifier("approval.screen")
    }
}

struct ChatPermissionCardView: View {
    let permission: ChatPermissionInteractionModel
    @Binding var note: String
    let screen: String?
    let limit: CGFloat
    let submit: (ChatInteractionAnswerModel) -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private var caution: String {
        lang.t("Content truncated. Check the full request before approving.", zh: "内容已截断，请核对完整请求后再审批。")
    }

    private var more: String {
        let cmd = permission.command
        let paths = (permission.diffs ?? []).flatMap { [$0.path, $0.newPath].compactMap { $0 } }
        var shown: [String?] = [permission.title, cmd?.display, cmd?.reason, screen, cmd?.cwd.map { "目录：" + $0 }]
        shown += cmd?.extraPermissions ?? []
        shown.append(paths.joined(separator: "\n"))
        shown += paths
        return ChatDecisionOrder.unshown(permission.detail, shown: shown)
    }

    private func risk(_ icon: String, _ title: String) -> some View {
        Label(title, systemImage: icon).font(.caption).foregroundStyle(ChatAccent.amber)
            .padding(.horizontal, 9).padding(.vertical, 4)
            .background(ChatAccent.amber.opacity(0.11), in: .rect(cornerRadius: 12))
    }

    @ViewBuilder private func command(_ value: ChatApprovalCommandModel) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            ChatCappedScroll(limit: 120) {
                Text(verbatim: "$ " + value.display)
                    .font(.caption.monospaced()).lineSpacing(3).textSelection(.enabled)
                    .accessibilityIdentifier("approval.detail")
            }
            if let cwd = value.cwd, !cwd.isEmpty {
                Divider()
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: "folder")
                    Text(lang.t("Working directory", zh: "工作目录"))
                    Text(cwd).font(.caption.monospaced()).textSelection(.enabled)
                }.font(.caption).foregroundStyle(palette.secondary)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(palette.ink.opacity(0.045), in: .rect(cornerRadius: 12))
        if let reason = value.reason, !reason.isEmpty { Text(reason).foregroundStyle(palette.secondary) }
        if let host = value.networkHost { risk("globe", lang.t("Network", zh: "网络") + " · " + host) }
        ForEach(value.extraPermissions ?? [], id: \.self) { value in
            risk("shield", lang.t("Extra permission", zh: "额外权限") + " · " + value)
        }
    }

    private func fact(_ name: String, _ values: [String]) -> some View {
        let names = ["read": "读取", "write": "写入", "network": "网络", "url": "网址", "urls": "网址"]
        return GridRow(alignment: .firstTextBaseline) {
            Text(lang.isChinese ? names[name] ?? name : name).font(.caption).foregroundStyle(palette.secondary)
            VStack(alignment: .leading, spacing: 3) {
                ForEach(values.indices, id: \.self) { Text(values[$0]).font(.caption.monospaced()).textSelection(.enabled) }
            }
        }
    }

    var body: some View {
        ChatCappedScroll(limit: limit) {
            VStack(alignment: .leading, spacing: 10) {
                if let cmd = permission.command { command(cmd) }
                let mcp = [permission.mcpServer, permission.mcpTool].compactMap { $0 }.joined(separator: " / ")
                if !mcp.isEmpty || permission.permissionsSummary?.isEmpty == false {
                    Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                        if !mcp.isEmpty { fact("MCP", [mcp]) }
                        ForEach(permission.permissionsSummary ?? [], id: \.self) { fact($0.scope, $0.entries) }
                    }
                }
                let rest = more
                if !rest.isEmpty {
                    Text(verbatim: rest).textSelection(.enabled).foregroundStyle(palette.secondary)
                        .font(permission.command == nil && permission.diffs?.isEmpty != false ? .caption.monospaced() : .footnote)
                }
                ForEach(Array((permission.diffs ?? []).enumerated()), id: \.offset) { index, diff in
                    ChatPermissionDiff(diff: diff, initiallyOpen: index == 0, warning: caution)
                }
                if let screen, !screen.isEmpty { ChatTerminalPrompt(screen: screen) }
            }
        }
        if permission.truncated == true { ChatDockAlert(text: caution, caution: true) }
        ChatDecisionActions(choices: permission.decisions, note: $note) { choice, comment in
            submit(.permission(decisionId: choice.id, comment: comment))
        }
    }
}

private struct ChatPermissionDiff: View {
    let diff: ChatApprovalDiffModel
    let initiallyOpen: Bool
    let warning: String
    @State private var open: Bool?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private func filePath(_ path: String) -> Text {
        guard !path.isEmpty else { return Text(lang.t("Changes", zh: "变更")) }
        let name = path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path
        var value = AttributedString(String(path.dropLast(name.count)))
        value.foregroundColor = palette.secondary
        var file = AttributedString(name)
        file.font = .caption.bold()
        value += file
        return Text(value)
    }

    var body: some View {
        let expanded = open ?? initiallyOpen
        Button { open = !expanded } label: {
            HStack(spacing: 5) {
                Image(systemName: "chevron.right").rotationEffect(.degrees(expanded ? 90 : 0))
                filePath(diff.path).accessibilityIdentifier("approval.detail")
                if let new = diff.newPath { Image(systemName: "arrow.right"); filePath(new) }
            }.font(.caption).frame(minHeight: 36)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(diff.path).accessibilityIdentifier("approval.diff.\(diff.path)")
        if expanded {
            if let patch = ChatDiffCodeView.patch(for: diff) {
                ChatDiffCodeView(patch: patch)
            } else {
                Text(lang.t("No diff provided", zh: "未提供差异内容")).foregroundStyle(palette.secondary)
            }
            if diff.truncated == true { ChatDockAlert(text: warning, caution: true) }
        }
    }
}

struct ChatArtifactReviewView: View {
    let review: ChatReviewInteractionModel
    @Binding var note: String
    @Binding var mode: String?
    let limit: CGFloat
    var onOpenFile: ((String) -> Void)?
    let submit: (ChatInteractionAnswerModel) -> Void
    @Environment(\.eloLanguage) private var lang
    @Environment(\.moshiPalette) private var palette

    private var inactive: Bool { review.artifact.reviewState.map { $0 != "pending" } ?? false }

    private func test(_ item: ChatTestPlanItemModel) -> some View {
        let status: String = switch item.status {
        case "proposed": lang.t("Proposed", zh: "拟执行")
        case "running": lang.t("Running", zh: "运行中")
        case "passed": lang.t("Passed", zh: "通过")
        case "failed": lang.t("Failed", zh: "失败")
        case "skipped": lang.t("Skipped", zh: "已跳过")
        default: item.status
        }
        let color = item.status == "passed" ? ChatAccent.green : item.status == "failed" ? ChatAccent.red
            : item.status == "running" ? ChatAccent.blue : palette.secondary
        return HStack(alignment: .firstTextBaseline) {
            Text(status).font(.caption2.weight(.medium)).foregroundStyle(color)
                .padding(.horizontal, 7).padding(.vertical, 3).background(color.opacity(0.12), in: Capsule())
            Text(item.title)
        }
    }

    var body: some View {
        let artifact = review.artifact
        ChatCappedScroll(limit: limit) {
            VStack(alignment: .leading, spacing: 10) {
                if artifact.fileName != nil || artifact.path != nil {
                    ChatArtifactFilePill(artifact: artifact, onOpenFile: onOpenFile)
                }
                if let summary = artifact.summary.flatMap({ $0.isEmpty ? nil : $0 }) ?? review.detail {
                    ChatMarkdownView(source: summary, onOpenFile: onOpenFile)
                }
                ChatArtifactPreview(artifact: artifact, initiallyOpen: artifact.summary?.isEmpty != false, onOpenFile: onOpenFile)
                ForEach(review.files ?? []) { ChatArtifactFilePill(artifact: $0, onOpenFile: onOpenFile) }
                if let tests = review.testPlan, !tests.isEmpty {
                    Text(lang.t("Test plan", zh: "测试计划")).fontWeight(.semibold)
                    ForEach(tests) { test($0) }
                }
            }
        }
        if let modes = review.executionModes, let first = modes.first {
            Menu {
                Picker(lang.t("Execution mode", zh: "执行模式"), selection: Binding(get: { mode ?? first }, set: { mode = $0 })) {
                    ForEach(modes, id: \.self) { Text($0).tag($0) }
                }
            } label: {
                Label(mode ?? first, systemImage: "chevron.down").font(.caption.weight(.medium))
                    .padding(.horizontal, 12).padding(.vertical, 7).background(palette.fill, in: Capsule())
            }.disabled(inactive).accessibilityIdentifier("approval.mode")
        }
        ChatDecisionActions(choices: review.decisions, note: $note, review: true) { choice, comment in
            submit(.review(decisionId: choice.id, artifactRevision: artifact.revision, comment: comment, executionMode: mode))
        }.disabled(inactive)
    }
}

struct ChatHandoffCardView: View {
    let title: String
    let reason: String
    var terminal = true
    var screen: String?
    var onOpenTerminal: (() -> Void)?
    @Environment(\.eloLanguage) private var lang
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        ChatCappedScroll(limit: 150) {
            VStack(alignment: .leading, spacing: 8) {
                if reason != title && !reason.isEmpty {
                    Text(reason).textSelection(.enabled).accessibilityIdentifier("approval.detail")
                }
                Text(terminal ? lang.t("Complete this action in the terminal.", zh: "请在终端中完成此操作。")
                     : lang.t("Continue in the full chat window.", zh: "请在完整聊天窗口中继续。"))
                if let screen, !screen.isEmpty, screen != reason { ChatTerminalPrompt(screen: screen) }
            }.foregroundStyle(palette.secondary)
        }
        if let onOpenTerminal {
            Button(lang.t("Open terminal", zh: "打开终端"), action: onOpenTerminal)
                .buttonStyle(ChatPillStyle(primary: true))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .accessibilityIdentifier("sessionChat.waiting.terminal")
        }
    }
}

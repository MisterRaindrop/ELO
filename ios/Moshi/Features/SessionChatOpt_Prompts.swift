import SwiftUI
import MoshiCore

/// Interactive single/multi-choice card parsed via `ApprovalChoices.numberedPrompt`.
struct ApprovalChoicePromptCard: View {
    let prompt: ApprovalChoices.NumberedPrompt
    let onSubmit: (String) -> Void
    @Environment(\.moshiPalette) private var palette
    @State private var selected: Set<String> = []

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "checklist")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.need)
                Text(prompt.title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
            }
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(prompt.options) { option in
                        let picked = selected.contains(option.id)
                        Button {
                            Haptics.select()
                            if prompt.multiSelect {
                                if picked { selected.remove(option.id) } else { selected.insert(option.id) }
                            } else {
                                onSubmit(option.id)
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Text(option.id)
                                    .font(.caption2.monospacedDigit().weight(.bold))
                                    .foregroundStyle(picked ? palette.onAccent : palette.need)
                                Text(option.label)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(picked ? palette.onAccent : palette.ink)
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(picked ? palette.accent : palette.fill, in: Capsule())
                            .overlay(Capsule().strokeBorder(picked ? .clear : palette.line, lineWidth: 0.5))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .scrollIndicators(.hidden)

            if prompt.multiSelect && !selected.isEmpty {
                Button("发送已选 (\(selected.count))") {
                    let ordered = prompt.options.map(\.id).filter { selected.contains($0) }
                    onSubmit(ordered.joined(separator: ", "))
                    selected.removeAll()
                }
                .buttonStyle(PrimaryCapsuleStyle())
            }
        }
        .padding(11)
        .background(palette.card, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(palette.needLine, lineWidth: 0.75))
    }
}

struct PlanCard: View {
    let plan: AgentPlan
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 8) {
                Text("计划").font(.caption.weight(.bold)).foregroundStyle(palette.secondary)
                GeometryReader { geometry in
                    Capsule().fill(palette.track).overlay(alignment: .leading) {
                        Capsule().fill(palette.diffBadge).frame(width: geometry.size.width * CGFloat(plan.doneCount) / CGFloat(max(1, plan.items.count)))
                    }
                }.frame(height: 4)
                Text("\(plan.doneCount) / \(plan.items.count)").font(.caption.monospacedDigit().weight(.semibold)).foregroundStyle(palette.secondary)
            }
            ForEach(Array(plan.items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Group {
                        switch item.status {
                        case .done: Image(systemName: "checkmark.square.fill").foregroundStyle(palette.diffBadge)
                        case .active: Image(systemName: "square.dotted").foregroundStyle(palette.runDot)
                        case .pending: Image(systemName: "square").foregroundStyle(palette.faint)
                        }
                    }.font(.subheadline)
                    Text(item.text).font(.subheadline).strikethrough(item.status == .done)
                        .foregroundStyle(item.status == .done ? palette.secondary : palette.ink)
                }
            }
        }
        .padding(12).background(palette.card, in: .rect(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(palette.line, lineWidth: 0.5))
        .accessibilityElement(children: .combine).accessibilityLabel("计划，完成 \(plan.doneCount) / \(plan.items.count)")
    }
}

struct AgentWorkingRow: View {
    var interrupt: (() -> Void)?
    @Environment(\.moshiPalette) private var palette
    @State private var pulse = false
    var body: some View {
        HStack(spacing: 8) {
            Text("✻").foregroundStyle(palette.claude).opacity(pulse ? 0.35 : 1)
                .onAppear { withAnimation(.easeInOut(duration: 0.9).repeatForever()) { pulse = true } }
            Text("正在处理").font(.caption).foregroundStyle(palette.secondary)
            if let interrupt {
                Button(action: interrupt) {
                    Label("停止", systemImage: "stop.fill").font(.caption.weight(.semibold)).padding(.horizontal, 10).frame(minHeight: 44)
                        .foregroundStyle(.white).background(Color(hex: 0xd93a2f), in: Capsule())
                }.buttonStyle(.plain)
                    .accessibilityHint("向原终端发送 Esc，中断当前这一轮").accessibilityIdentifier("sessionChat.interrupt")
            }
        }
    }
}

struct AgentWaitingBanner: View {
    var returnToTerminal: () -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    var body: some View {
        HStack(spacing: 10) {
            Circle().fill(palette.needDot).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(lang.t("Agent needs your confirmation", zh: "Agent 正在等你确认")).font(.subheadline.weight(.semibold))
                Text(lang.t("The prompt is shown in the terminal and will continue automatically once answered.", zh: "确认提示显示在终端里，处理后会自动继续。")).font(.caption2).foregroundStyle(palette.secondary)
            }
            Spacer(minLength: 4)
            Button(lang.t("Open Terminal", zh: "去终端处理"), action: returnToTerminal).font(.footnote.weight(.semibold))
                .padding(.horizontal, 12).frame(minHeight: 44).foregroundStyle(palette.onAccent).background(palette.accent, in: Capsule())
                .buttonStyle(.plain).accessibilityIdentifier("sessionChat.waiting.terminal")
        }
        .padding(12).background(palette.needBackground, in: .rect(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(palette.needLine))
    }
}

/// A pending permission request with its command, answered in place when the
/// Mac recognises the prompt; anything else is sent back to the terminal.
/// The chat and the terminal both float it above their input.
struct AgentApprovalCard: View {
    let approval: JSONValue
    let deciding: Bool
    let error: String?
    var decide: (Bool) -> Void
    var selectOption: ((_ id: String, _ label: String) -> Void)? = nil
    var answerChoice: ((_ optionIDs: [String]) -> Void)? = nil
    var answerQuestions: ((_ answers: [[String]]) -> Void)? = nil
    var returnToTerminal: (() -> Void)?
    /// Drawn over the terminal: uses the terminal's colors.
    var overTerminal = false
    /// Puts the card away so the terminal underneath can be seen.
    var dismiss: (() -> Void)?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var showPrompt = false
    @State private var picks = QuestionPicks(count: 0)
    @State private var selectedChoiceIDs: Set<String> = []

    private var promptIdentity: String {
        approval["id"].string ?? approval["permissionSeq"].number.map { "seq:\(Int($0))" } ?? ""
    }

    var body: some View {
        let choices = ApprovalChoices(approval)
        let isQuestion = approval["kind"].string == "question" || !choices.questions.isEmpty
        let tool = approval["tool"].string ?? ""
        let input = approval["input"].string ?? ""
        let summary = AgentToolSummary(name: tool, input: input)
        let canAnswer = approval["canAnswer"].bool
        let isChoiceMenu = approval["id"].string?.hasPrefix("choice:") == true
        let text = overTerminal ? palette.floatingText : palette.ink
        let secondary = overTerminal ? palette.floatingSecondary : palette.secondary
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Circle().fill(palette.dotWait).frame(width: 7.5, height: 7.5).accessibilityHidden(true)
                Text(isQuestion
                     ? lang.t("Agent is asking you", zh: "Agent 正在等你选择")
                     : tool.isEmpty
                     ? lang.t("Waiting for approval", zh: "等待批准执行")
                     : tool == "AskUserQuestion"
                     ? lang.t("Agent is asking you", zh: "Agent 在问你")
                     : lang.t("Wants to use \(tool)", zh: "想使用 \(tool)"))
                    .font(.footnote.weight(.semibold)).foregroundStyle(text)
                Spacer(minLength: 4)
                if !isQuestion, summary.kind == .edit && summary.added + summary.removed > 0 {
                    Text("+\(summary.added) −\(summary.removed)").font(.caption.monospaced().weight(.semibold)).foregroundStyle(secondary)
                }
                if let returnToTerminal, !overTerminal {
                    Button(lang.t("Terminal", zh: "终端"), systemImage: "terminal", action: returnToTerminal).labelStyle(.iconOnly).font(.caption)
                        .foregroundStyle(secondary).accessibilityLabel(lang.t("Open in Terminal", zh: "去终端处理"))
                }
                if let dismiss {
                    Button(lang.t("Dismiss", zh: "收起"), systemImage: "xmark", action: dismiss).labelStyle(.iconOnly).font(.caption.weight(.semibold))
                        .foregroundStyle(secondary).frame(width: 28, height: 28).contentShape(Rectangle())
                        .accessibilityLabel(lang.t("Dismiss card", zh: "收起卡片")).accessibilityIdentifier("approval.dismiss")
                }
            }
            if isQuestion, !choices.questions.isEmpty {
                questionContent(choices.questions, canAnswer: choices.isAnswerable, isChoiceMenu: isChoiceMenu, text: text, secondary: secondary)
            } else if !summary.detail.isEmpty {
                Text(summary.kind == .command ? "$ " + summary.detail : summary.detail)
                    .font(.caption.monospaced())
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .foregroundStyle(text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    .background(overTerminal ? palette.floatingButton : palette.background, in: .rect(cornerRadius: 10))
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(overTerminal ? palette.floatingLine : palette.subtleLine, lineWidth: 0.5))
                    .accessibilityIdentifier("approval.detail")
            }
            if let prompt = approval["prompt"].string, !prompt.isEmpty {
                DisclosureGroup(lang.t("Terminal Prompt", zh: "终端里的提示"), isExpanded: $showPrompt) {
                    Text(prompt).font(.caption2.monospaced()).foregroundStyle(secondary).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }.font(.caption).foregroundStyle(secondary)
            }
            if let error { Text(error).font(.caption).foregroundStyle(palette.bad).accessibilityIdentifier("approval.error") }
            if !isQuestion, canAnswer {
                if !choices.extraOptions.isEmpty, let selectOption {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(choices.extraOptions.enumerated()), id: \.offset) { _, option in
                            let optID = option["id"].string ?? ""
                            let label = option["label"].string ?? ""
                            if !optID.isEmpty, !label.isEmpty {
                                Button { Haptics.select(); selectOption(optID, label) } label: {
                                    Text(label)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(text)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.horizontal, 11).padding(.vertical, 8)
                                        .background(overTerminal ? palette.floatingButton : palette.fill, in: .rect(cornerRadius: 10))
                                }.buttonStyle(.plain)
                            }
                        }
                    }.disabled(deciding)
                }
                // HANDOVER-SPEC §2.7 & §5: Refined right-aligned compact capsules.
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    Button { Haptics.warning(); decide(false) } label: {
                        Text(lang.t("Deny", zh: "拒绝"))
                            .font(.caption.weight(.semibold))
                            .tracking(-0.1)
                            .foregroundStyle(text)
                            .padding(.horizontal, 13)
                            .frame(minHeight: 44)
                            .background(overTerminal ? palette.floatingButton : palette.fill, in: Capsule())
                            .contentShape(Capsule())
                    }.buttonStyle(.plain).accessibilityIdentifier("approval.deny")
                    Button { Haptics.success(); decide(true) } label: {
                        Group {
                            if deciding {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(overTerminal ? palette.terminalBackground : palette.invertedFg)
                            } else {
                                Text(lang.t("Approve", zh: "批准"))
                                    .font(.caption.weight(.semibold))
                                    .tracking(-0.1)
                            }
                        }
                        .padding(.horizontal, 13)
                        .frame(minHeight: 44)
                        .foregroundStyle(overTerminal ? palette.terminalBackground : palette.invertedFg)
                        .background(overTerminal ? palette.floatingText : palette.invertedBg, in: Capsule())
                        .contentShape(Capsule())
                    }.buttonStyle(.plain).accessibilityLabel(lang.t("Allow once", zh: "允许一次")).accessibilityIdentifier("approval.allow")
                }.disabled(deciding)
            } else if !(isQuestion ? choices.isAnswerable : canAnswer), let returnToTerminal {
                HStack {
                    Text(lang.t("This prompt requires selecting an option in the terminal.", zh: "这个提示需要在终端里选择。")).font(.caption).foregroundStyle(secondary)
                    Spacer(minLength: 4)
                    if !overTerminal {
                        Button(lang.t("Open Terminal", zh: "去终端处理"), action: returnToTerminal)
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 13).frame(minHeight: 44)
                            .foregroundStyle(palette.invertedFg).background(palette.invertedBg, in: Capsule())
                            .buttonStyle(.plain).accessibilityIdentifier("sessionChat.waiting.terminal")
                    }
                }
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 13)
        .background(overTerminal ? palette.floatingCard : palette.bgSoft, in: .rect(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(overTerminal ? palette.floatingLine : palette.subtleLine, lineWidth: 0.8))
        .shadow(color: .black.opacity(overTerminal ? 0.18 : 0.04), radius: overTerminal ? 14 : 6, y: overTerminal ? 6 : 2)
        .onChange(of: promptIdentity, initial: true) { _, _ in
            let questions = ApprovalChoices(approval).questions
            picks = QuestionPicks(count: questions.count)
            selectedChoiceIDs = Set(approval["options"].array.compactMap { $0["selected"].bool ? $0["id"].string : nil })
        }
        .accessibilityElement(children: .contain).accessibilityIdentifier("approval.card")
    }

    @ViewBuilder
    private func questionContent(_ questions: [JSONValue], canAnswer: Bool, isChoiceMenu: Bool, text: Color, secondary: Color) -> some View {
        let interactive = canAnswer && (isChoiceMenu ? answerChoice != nil : answerQuestions != nil)
        let tapsImmediately = interactive && QuestionPicks.answersOnTap(questions)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(questions.enumerated()), id: \.offset) { qIndex, question in
                let title = question["question"].string ?? ""
                let multi = question["multiSelect"].bool
                let options = question["options"].array
                VStack(alignment: .leading, spacing: 6) {
                    if !title.isEmpty {
                        Text(title)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(text)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(options.enumerated()), id: \.offset) { optIndex, option in
                            let optID = option["id"].string ?? String(optIndex + 1)
                            let label = option["label"].string ?? ""
                            let desc = option["description"].string ?? ""
                            let picked = isChoiceMenu ? selectedChoiceIDs.contains(optID) : picks.has(qIndex, label)
                            if interactive {
                                Button {
                                    Haptics.select()
                                    if isChoiceMenu {
                                        if multi {
                                            if picked { selectedChoiceIDs.remove(optID) } else { selectedChoiceIDs.insert(optID) }
                                        } else {
                                            answerChoice?([optID])
                                        }
                                    } else {
                                        picks.toggle(qIndex, label, multiple: multi)
                                        if tapsImmediately {
                                            answerQuestions?(picks.picks)
                                        }
                                    }
                                } label: {
                                    HStack(alignment: .top, spacing: 8) {
                                        Image(systemName: multi ? (picked ? "checkmark.square.fill" : "square") : (picked ? "largecircle.fill.circle" : "circle"))
                                            .font(.caption)
                                            .foregroundStyle(picked ? palette.accent : secondary)
                                            .padding(.top, 2)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(label).font(.caption.weight(.medium)).foregroundStyle(text).multilineTextAlignment(.leading)
                                            if !desc.isEmpty {
                                                Text(desc).font(.caption2).foregroundStyle(secondary).multilineTextAlignment(.leading)
                                            }
                                        }
                                        Spacer(minLength: 0)
                                    }
                                    .padding(.horizontal, 10).padding(.vertical, 8)
                                    .background(picked ? palette.accent.opacity(0.12) : (overTerminal ? palette.floatingButton : palette.background), in: .rect(cornerRadius: 10))
                                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(picked ? palette.accent : (overTerminal ? palette.floatingLine : palette.subtleLine), lineWidth: 0.7))
                                }
                                .buttonStyle(.plain)
                                .disabled(deciding)
                            } else {
                                HStack(alignment: .top, spacing: 6) {
                                    Text("\(optIndex + 1).").font(.caption2.monospacedDigit().weight(.semibold)).foregroundStyle(secondary)
                                    Text(label).font(.caption).foregroundStyle(text).fixedSize(horizontal: false, vertical: true)
                                }
                                .padding(.horizontal, 10).padding(.vertical, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(overTerminal ? palette.floatingButton : palette.background, in: .rect(cornerRadius: 8))
                            }
                        }
                    }
                }
            }
            if interactive && !tapsImmediately {
                HStack {
                    Spacer(minLength: 0)
                    let ready = isChoiceMenu ? !selectedChoiceIDs.isEmpty : picks.complete
                    Button {
                        Haptics.success()
                        if isChoiceMenu {
                            let ordered = approval["options"].array.compactMap { $0["id"].string }.filter { selectedChoiceIDs.contains($0) }
                            answerChoice?(ordered)
                        } else {
                            answerQuestions?(picks.picks)
                        }
                    } label: {
                        Text(lang.t("Submit", zh: "确认提交"))
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 14).frame(minHeight: 40)
                            .foregroundStyle(overTerminal ? palette.terminalBackground : palette.invertedFg)
                            .background(overTerminal ? palette.floatingText : palette.invertedBg, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!ready || deciding)
                    .opacity(ready ? 1 : 0.45)
                }
            }
        }
    }
}

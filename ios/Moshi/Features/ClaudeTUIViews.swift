import SwiftUI
import MoshiCore

/// The Claude TUI look: chat and terminal drawn like the Claude Code terminal UI.
/// Colors follow the terminal's light or dark setting.
struct TUIColors {
    let background, text, secondary, rule, user, prompt, warn, addBackground, add, deleteBackground, delete: Color
    let orange = Color(hex: 0xd97757)
    let green = Color(hex: 0x3fb862)
    let blue = Color(hex: 0x7aa2f7)
    init(_ palette: Palette) {
        let dark = palette.terminalDark
        background = palette.terminalBackground
        text = palette.terminalText
        secondary = Color(hex: dark ? 0x8a8f99 : 0x6e7681)
        rule = Color(hex: dark ? 0x33363e : 0xdfe2e6)
        user = Color(hex: dark ? 0x24262c : 0xeef0f2)
        prompt = Color(hex: dark ? 0x7aa2f7 : 0x0969da)
        warn = Color(hex: dark ? 0xe5a54b : 0x9a6700)
        addBackground = Color(hex: dark ? 0x1d3a27 : 0xdafbe1); add = Color(hex: dark ? 0xb9f0c8 : 0x116329)
        deleteBackground = Color(hex: dark ? 0x4a1f23 : 0xffebe9); delete = Color(hex: dark ? 0xffc4c1 : 0x82071e)
    }
    static let font = Font.footnote.monospaced()
    static let small = Font.caption.monospaced()
}

extension WorkspaceStore {
    var claudeStyle: Bool { preferences.resolvedSessionStyle == .claude }
}

/// The orange block logo with the Agent, model and folder beside it.
struct ClaudeTUIBanner: View {
    let agent: String
    let model: String
    let directory: String
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        let c = TUIColors(palette)
        HStack(alignment: .center, spacing: 12) {
            Text(" ▐▛███▜▌\n▝▜█████▛▘\n  ▘▘ ▝▝").font(.system(size: 12, design: .monospaced)).lineSpacing(0).foregroundStyle(c.orange)
                .fixedSize().accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(agent).fontWeight(.bold).foregroundStyle(c.text)
                if !model.isEmpty { Text(model).foregroundStyle(c.secondary) }
                if !directory.isEmpty { Text(directory).foregroundStyle(c.secondary).lineLimit(3).truncationMode(.head) }
            }.font(TUIColors.small)
        }.padding(.bottom, 4).accessibilityElement(children: .combine).accessibilityIdentifier("tui.banner")
    }
}

/// One transcript block as the Agent's TUI prints it.
struct ClaudeTUIBlock: View {
    let block: ChatBlock
    let disclosures: ChatDisclosureStore
    let working: Bool
    var hostID: String? = nil
    var onOpenAttachment: ((ParsedUserAttachment) -> Void)? = nil
    var onOpenFile: ((String) -> Void)? = nil
    var onOpenCitation: ((FileCitation) -> Void)? = nil
    @Environment(\.moshiPalette) private var palette
    @State private var userExpanded = false
    var body: some View {
        let c = TUIColors(palette)
        switch block {
        case .entry(let entry):
            if entry.kind == "user" {
                let parsed = onOpenAttachment.map { _ in ChatMarkdownCache.shared.userMessage(for: entry.text) }
                let text = parsed?.cleanText ?? entry.text
                let preview = userMessagePreview(for: text)
                let shown = preview.shouldCollapse && !userExpanded ? preview.preview : text
                VStack(alignment: .leading, spacing: 4) {
                    if let parsed, let onOpenAttachment {
                        SessionAttachmentChips(attachments: parsed.attachments, hostID: hostID, onOpen: onOpenAttachment)
                    }
                    if !shown.isEmpty {
                        Text(ChatMarkdownView.linkified("> " + shown))
                            .font(TUIColors.font)
                            .foregroundStyle(c.text)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if preview.shouldCollapse {
                        Button(userExpanded ? "收起内容" : "展开全部（共 \(preview.totalLines) 行）") {
                            userExpanded.toggle()
                        }
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.link)
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(c.user)
            } else if entry.kind == "assistant" {
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    Text("⏺\u{FE0E} ").foregroundStyle(c.text)
                    ChatMarkdownView(source: entry.text, onOpenFile: onOpenFile, onOpenCitation: onOpenCitation)
                        .foregroundStyle(c.text)
                }.font(TUIColors.font)
                    .contextMenu { Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = entry.text } }
            } else {
                Text(entry.text).font(TUIColors.small).foregroundStyle(c.secondary).textSelection(.enabled)
            }
        case .process(let process):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(process.items, id: \.event.id) { item in
                    switch item {
                    case .tool(let row):
                        ClaudeTUIToolLine(row: row, running: working && row.result == nil, disclosures: disclosures)
                        if let plan = AgentPlan(name: row.event.name ?? "", input: row.event.text) {
                            ForEach(Array(plan.items.enumerated()), id: \.offset) { _, item in
                                Text((item.status == .done ? "☒ " : "☐ ") + item.text)
                                    .strikethrough(item.status == .done).font(TUIColors.font)
                                    .foregroundStyle(item.status == .done ? c.secondary : c.text)
                                    .fontWeight(item.status == .active ? .bold : .regular)
                            }
                        }
                    case .thinking(let event):
                        ChatThinkingLineView(event: event, disclosures: disclosures)
                    }
                }
            }
        case .artifact(_, _, let artifact):
            Text(artifact.title).font(TUIColors.small).foregroundStyle(c.secondary)
        }
    }
}

/// `⏺ Name(arg)` with `⎿ result` under it; tapping shows the full output or diff.
struct ClaudeTUIToolLine: View {
    let row: ChatToolRow
    var entry: ChatRowEvent { row.event }
    var failed: Bool { ChatRowsEngine.isToolRowFailed(row) }
    let running: Bool
    let disclosures: ChatDisclosureStore
    @Environment(\.moshiPalette) private var palette
    @Environment(\.chatRowWillResize) private var willResize
    private var expanded: Bool { disclosures[entry.id] }
    var body: some View {
        let c = TUIColors(palette)
        let summary = AgentToolSummary(name: entry.name ?? "", input: entry.text)
        let argument = summary.detail.isEmpty ? "" : "(\(summary.detail))"
        VStack(alignment: .leading, spacing: 1) {
            Button {
                willResize()
                disclosures.set(entry.id, open: !expanded)
            } label: {
                VStack(alignment: .leading, spacing: 1) {
                    HStack(alignment: .firstTextBaseline, spacing: 0) {
                        Text("⏺\u{FE0E} ").foregroundStyle(failed ? c.delete : running ? c.orange : c.green)
                        Text(entry.name.flatMap { $0.isEmpty ? nil : $0 } ?? "Tool").fontWeight(.bold)
                        Text(argument).lineLimit(expanded ? nil : 2)
                    }.foregroundStyle(c.text)
                    (Text("  ⎿  " + resultLine(summary)).foregroundStyle(failed ? c.delete : c.secondary)
                     + Text(expanded ? "" : "  (点按展开)").foregroundStyle(c.rule)).lineLimit(1)
                }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityElement(children: .combine).accessibilityIdentifier("tui.tool.\(entry.id)")
            if expanded {
                VStack(alignment: .leading, spacing: 0) {
                    if summary.kind == .edit && !summary.diff.isEmpty {
                        ForEach(Array(summary.diff.prefix(AgentToolSummary.diffLimit).enumerated()), id: \.offset) { _, line in
                            switch line.kind {
                            case .added: Text("+ " + line.text).foregroundStyle(c.add).frame(maxWidth: .infinity, alignment: .leading).background(c.addBackground)
                            case .removed: Text("- " + line.text).foregroundStyle(c.delete).frame(maxWidth: .infinity, alignment: .leading).background(c.deleteBackground)
                            case .file: Text(line.text).fontWeight(.bold).foregroundStyle(c.warn)
                            case .context: Text("  " + line.text).foregroundStyle(c.secondary)
                            }
                        }
                    } else if let result = row.result?.text, !result.isEmpty {
                        Text(result).foregroundStyle(failed ? c.delete : c.secondary).textSelection(.enabled)
                    } else {
                        Text(entry.text).foregroundStyle(c.secondary).textSelection(.enabled)
                    }
                }.padding(.leading, 5 * 7.8)
            }
        }.font(TUIColors.font)
    }
    private func resultLine(_ summary: AgentToolSummary) -> String {
        if running { return "运行中…" }
        if summary.kind == .edit && summary.added + summary.removed > 0 { return "+\(summary.added) −\(summary.removed)" }
        guard let result = row.result?.text, !result.isEmpty else { return "完成" }
        let lines = result.split(whereSeparator: \.isNewline)
        let first = lines.first.map(String.init) ?? ""
        return lines.count > 1 ? "\(first) … +\(lines.count - 1) 行" : first
    }
}

/// The orange permission box with numbered choices. Tap a choice to select it,
/// tap the selected one to answer; 2 is the same as esc.
struct ClaudeTUIApprovalBox: View {
    let approval: JSONValue
    let deciding: Bool
    let error: String?
    var decide: (Bool) -> Void
    var selectOption: ((_ id: String, _ label: String) -> Void)? = nil
    var answerChoice: ((_ optionIDs: [String]) -> Void)? = nil
    var answerQuestions: ((_ answers: [[String]]) -> Void)? = nil
    var returnToTerminal: (() -> Void)?
    /// Puts the box away so the terminal underneath can be seen.
    var dismiss: (() -> Void)?
    @Environment(\.moshiPalette) private var palette
    @State private var selected = 1
    @State private var picks = QuestionPicks(count: 0)
    @State private var selectedChoiceIDs: Set<String> = []

    private var promptIdentity: String {
        approval["id"].string ?? approval["permissionSeq"].number.map { "seq:\(Int($0))" } ?? ""
    }

    var body: some View {
        let c = TUIColors(palette)
        let choices = ApprovalChoices(approval)
        let isQuestion = approval["kind"].string == "question" || !choices.questions.isEmpty
        let isChoiceMenu = approval["id"].string?.hasPrefix("choice:") == true
        let tool = approval["tool"].string ?? ""
        let summary = AgentToolSummary(name: tool, input: approval["input"].string ?? "")
        let canAnswer = approval["canAnswer"].bool
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline) {
                Text(isQuestion ? "Question" : tool.isEmpty ? "Permission" : summary.kind == .command ? "\(tool) command" : tool).fontWeight(.bold)
                Spacer(minLength: 4)
                if let dismiss {
                    Button(action: dismiss) { Text("[收起]").foregroundStyle(c.secondary) }.buttonStyle(.plain)
                        .accessibilityLabel("收起卡片").accessibilityIdentifier("approval.dismiss")
                }
            }
            if isQuestion, !choices.questions.isEmpty {
                let interactive = choices.isAnswerable && (isChoiceMenu ? answerChoice != nil : answerQuestions != nil)
                let tapsImmediately = interactive && QuestionPicks.answersOnTap(choices.questions)
                ForEach(Array(choices.questions.enumerated()), id: \.offset) { qIndex, question in
                    let title = question["question"].string ?? ""
                    let multi = question["multiSelect"].bool
                    if !title.isEmpty { Text(title).padding(.top, 4) }
                    ForEach(Array(question["options"].array.enumerated()), id: \.offset) { optIndex, opt in
                        let optID = opt["id"].string ?? String(optIndex + 1)
                        let label = opt["label"].string ?? ""
                        let picked = isChoiceMenu ? selectedChoiceIDs.contains(optID) : picks.has(qIndex, label)
                        if interactive {
                            Button {
                                if isChoiceMenu {
                                    if multi {
                                        if picked { selectedChoiceIDs.remove(optID) } else { selectedChoiceIDs.insert(optID) }
                                    } else {
                                        answerChoice?([optID])
                                    }
                                } else {
                                    picks.toggle(qIndex, label, multiple: multi)
                                    if tapsImmediately { answerQuestions?(picks.picks) }
                                }
                            } label: {
                                Text((picked ? "❯ " : "  ") + "\(optIndex + 1). " + label)
                                    .fontWeight(picked ? .bold : .regular)
                                    .foregroundStyle(picked ? c.orange : c.text)
                                    .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                            }.buttonStyle(.plain).padding(.vertical, 3)
                                .accessibilityIdentifier("tui.question.\(qIndex).\(optIndex)")
                        } else {
                            Text("  \(optIndex + 1). \(label)").foregroundStyle(c.text).padding(.vertical, 2)
                        }
                    }
                }
                if interactive && !tapsImmediately {
                    let ready = isChoiceMenu ? !selectedChoiceIDs.isEmpty : picks.complete
                    Button {
                        if isChoiceMenu {
                            let ordered = approval["options"].array.compactMap { $0["id"].string }.filter { selectedChoiceIDs.contains($0) }
                            answerChoice?(ordered)
                        } else {
                            answerQuestions?(picks.picks)
                        }
                    } label: {
                        Text("  [确认提交]").foregroundStyle(ready ? c.orange : c.secondary)
                    }.buttonStyle(.plain).disabled(!ready).padding(.top, 4)
                        .accessibilityIdentifier("tui.question.submit")
                } else if !choices.isAnswerable, let returnToTerminal {
                    Button(action: returnToTerminal) { Text("  这个提示需要在终端里选择  [去终端]").foregroundStyle(c.orange) }
                        .buttonStyle(.plain).padding(.top, 6).accessibilityIdentifier("sessionChat.waiting.terminal")
                }
            } else {
                if !summary.detail.isEmpty { Text("  " + summary.detail).lineLimit(4).accessibilityIdentifier("approval.detail") }
                if canAnswer {
                    Text("Do you want to proceed?").padding(.top, 6)
                    option(1, "Yes", allow: true, c)
                    ForEach(Array(choices.extraOptions.enumerated()), id: \.offset) { offset, extra in
                        let optID = extra["id"].string ?? ""
                        let label = extra["label"].string ?? ""
                        if !optID.isEmpty, !label.isEmpty, let selectOption {
                            Button { selectOption(optID, label) } label: {
                                Text("  \(offset + 2). " + label).foregroundStyle(c.text)
                                    .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                            }.buttonStyle(.plain).padding(.vertical, 3)
                                .accessibilityIdentifier("tui.approval.option.\(optID)")
                        }
                    }
                    option(choices.extraOptions.count + 2, "No, and tell Claude what to do differently (esc)", allow: false, c)
                } else if let returnToTerminal {
                    Button(action: returnToTerminal) { Text("  这个提示需要在终端里选择  [去终端]").foregroundStyle(c.orange) }
                        .buttonStyle(.plain).padding(.top, 6).accessibilityIdentifier("sessionChat.waiting.terminal")
                }
            }
            if let error { Text(error).foregroundStyle(c.delete).accessibilityIdentifier("approval.error") }
        }
        .font(TUIColors.font).foregroundStyle(c.text)
        .padding(.horizontal, 10).padding(.vertical, 8).frame(maxWidth: .infinity, alignment: .leading)
        .background(c.background)
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(c.orange))
        .opacity(deciding ? 0.6 : 1).disabled(deciding)
        // A new prompt starts on "1. Yes", like the TUI.
        .onChange(of: promptIdentity, initial: true) { _, _ in
            selected = 1
            let questions = ApprovalChoices(approval).questions
            picks = QuestionPicks(count: questions.count)
            selectedChoiceIDs = Set(approval["options"].array.compactMap { $0["selected"].bool ? $0["id"].string : nil })
        }
        .accessibilityElement(children: .contain).accessibilityIdentifier("approval.card")
    }
    private func option(_ number: Int, _ label: String, allow: Bool, _ c: TUIColors) -> some View {
        let on = selected == number
        return Button {
            if on { decide(allow) } else { selected = number }
        } label: {
            Text((on ? "❯ " : "  ") + "\(number). " + label).fontWeight(on ? .bold : .regular)
                .foregroundStyle(on ? c.orange : c.text).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
        }.buttonStyle(.plain).padding(.vertical, 3)
            .accessibilityLabel(allow ? "允许一次" : "拒绝").accessibilityValue(on ? "已选中，再点一次确认" : "")
            .accessibilityIdentifier(allow ? "approval.allow" : "approval.deny")
    }
}

/// The blinking `✻` line while the Agent works.
struct ClaudeTUIWorkingLine: View {
    var interrupt: (() -> Void)?
    @Environment(\.moshiPalette) private var palette
    @State private var pulse = false
    var body: some View {
        let c = TUIColors(palette)
        HStack(spacing: 0) {
            Text("✻ ").foregroundStyle(c.orange).opacity(pulse ? 0.3 : 1)
                .onAppear { withAnimation(.easeInOut(duration: 0.6).repeatForever()) { pulse = true } }
            Text("处理中… ").foregroundStyle(c.orange)
            if let interrupt {
                Button(action: interrupt) { Text("(esc to interrupt)").foregroundStyle(c.secondary) }.buttonStyle(.plain)
                    .accessibilityLabel("停止").accessibilityIdentifier("sessionChat.interrupt")
            }
        }.font(TUIColors.font)
    }
}

/// A key on the Claude TUI key row: a flat bordered keycap, orange when on.
struct TUIKeycap: ViewModifier {
    let on: Bool
    @Environment(\.moshiPalette) private var palette
    func body(content: Content) -> some View {
        let c = TUIColors(palette)
        content.font(.system(size: 12, design: .monospaced)).lineLimit(1)
            .padding(.horizontal, 8).frame(minWidth: 34, minHeight: 32)
            .foregroundStyle(on ? .white : c.text)
            .background(on ? c.orange : .clear, in: .rect(cornerRadius: 5))
            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(on ? c.orange : c.rule))
    }
}

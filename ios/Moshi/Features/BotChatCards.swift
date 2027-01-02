import SwiftUI
import MoshiCore

/// Mac execution and approval state a Bot message's card is drawn from.
struct BotCardContext {
    private var executionsByID: [String: JSONValue] = [:]
    private var approvalIDs: Set<String> = []
    /// Ids of the newest message for each execution: only that one shows actions.
    var latestForExecution: [String: String] = [:]
    /// The Mac routes replies to a waiting execution (`replyToExecutionId`).
    var canReply = false
    var canAnswer: Bool { canReply }
    /// Scoped signature of only the executions/approvals relevant to this conversation's messages,
    /// avoiding full-list row reconfigurations when unrelated Bots update in the global snapshot.
    private(set) var signature: Int = 0

    func execution(_ id: String?) -> JSONValue? { id.flatMap { executionsByID[$0] } }
    func hasApproval(_ id: String) -> Bool { approvalIDs.contains(id) }
    func waiting(_ id: String?, for reason: String) -> Bool {
        guard let execution = execution(id) else { return false }
        return execution["state"].string == "waiting_user" && execution["waitingFor"].string == reason
    }
    func isLatest(_ message: JSONValue) -> Bool {
        guard let executionID = message["meta"]["executionId"].string else { return true }
        return latestForExecution[executionID] == message["id"].string
    }

    init(snapshot: JSONValue, messages: [JSONValue], capabilities: [String]) {
        for execution in snapshot["executions"].array {
            if let id = execution["id"].string { executionsByID[id] = execution }
        }
        approvalIDs = Set(snapshot["pendingApprovals"].array.compactMap { $0["id"].string })
        var referencedApprovals = Set<String>()
        for message in messages {
            if let id = message["meta"]["executionId"].string, let messageID = message["id"].string {
                latestForExecution[id] = messageID
            }
            if let approvalID = message["meta"]["approvalId"].string, !approvalID.isEmpty {
                referencedApprovals.insert(approvalID)
            }
        }
        canReply = capabilities.contains("mobile:bot-answer-question")
        var hasher = Hasher()
        hasher.combine(canReply)
        for executionID in latestForExecution.keys.sorted() {
            hasher.combine(executionID)
            hasher.combine(latestForExecution[executionID])
            hasher.combine(executionsByID[executionID])
        }
        for approvalID in referencedApprovals.sorted() {
            hasher.combine(approvalID)
            hasher.combine(approvalIDs.contains(approvalID))
        }
        signature = hasher.finalize()
    }
    init() {}
}

/// What the cards do; each call goes to the Mac.
struct BotCardActions {
    var confirmPlan: (String) -> Void = { _ in }
    var cancel: (String) -> Void = { _ in }
    var pause: (String) -> Void = { _ in }
    var resume: (String) -> Void = { _ in }
    var reply: (String) -> Void = { _ in }
    var confirmDone: (String) -> Void = { _ in }
    var decide: (_ approvalID: String, _ executionID: String, _ approve: Bool, _ always: Bool) -> Void = { _, _, _, _ in }
    var choose: (_ executionID: String, _ choiceID: String, _ optionIDs: [String]) -> Void = { _, _, _ in }
    var answerNative: (_ executionID: String, _ answers: [String: [String]]) -> Void = { _, _ in }
    var workOffer: (_ messageID: String, _ accept: Bool) -> Void = { _, _ in }
    var retryHandoff: () -> Void = {}
    var undoMemory: (String) -> Void = { _ in }
}

/// One Bot chat message with its card, as the Mac draws it.
struct BotMessageView: View {
    let message: JSONValue
    let senderName: String
    let context: BotCardContext
    let actions: BotCardActions
    var busy = false
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private var meta: JSONValue { message["meta"] }
    private var kind: String { meta["kind"].string ?? "" }
    private var text: String { message["text"].string ?? "" }

    var body: some View {
        switch message["sender"].string {
        case "me":
            VStack(alignment: .trailing, spacing: 6) {
                HStack {
                    Spacer(minLength: 48)
                    ChatInlineText(text: ChatMarkdownView.linkified(text), style: .userBubble)
                        .padding(.horizontal, 15).padding(.vertical, 10)
                        .background(palette.bubble, in: .rect(cornerRadius: 16)).textSelection(.enabled)
                }
                attachmentChips
            }
        case "bot":
            VStack(alignment: .leading, spacing: 8) {
                Text(senderName).font(.caption.weight(.semibold)).foregroundStyle(palette.secondary)
                if kind == "approval", let decision = meta["decision"].string {
                    Label(decision == "approved" ? lang.t("Approved", zh: "已允许") : lang.t("Denied", zh: "已拒绝"), systemImage: decision == "approved" ? "checkmark.circle.fill" : "xmark.circle.fill")
                        .font(.caption.weight(.semibold)).foregroundStyle(decision == "approved" ? palette.ok : palette.bad)
                    Text(text).font(.caption).foregroundStyle(palette.secondary).lineLimit(2)
                } else {
                    ChatMarkdownView(source: text, style: .body).foregroundStyle(palette.ink)
                        .contextMenu { Button(lang.t("Copy", zh: "复制"), systemImage: "doc.on.doc") { UIPasteboard.general.string = text } }
                }
                attachmentChips
                card
            }.frame(maxWidth: .infinity, alignment: .leading)
        default:
            systemLine
        }
    }

    @ViewBuilder private var attachmentChips: some View {
        let items = kind == "attachments" ? meta["items"].array : []
        let images = items.compactMap { $0["kind"].string == "image" ? $0["id"].string : nil }
        let chips = items.filter { $0["kind"].string != "image" }
        if !images.isEmpty {
            FlowRow(spacing: 6) {
                ForEach(images.indices, id: \.self) { index in
                    BotImageThumb(id: images[index], side: images.count == 1 ? 160 : 96)
                }
            }
        }
        if !chips.isEmpty {
            FlowRow(spacing: 6) {
                ForEach(chips.indices, id: \.self) { index in
                    let item = chips[index]
                    Text("\(Self.attachmentLabel(item["kind"].string)) · \(item["label"].string ?? "")")
                        .font(.caption2).foregroundStyle(palette.secondary)
                        .padding(.horizontal, 8).padding(.vertical, 4).background(palette.fill, in: Capsule())
                }
            }
        }
    }
    static func attachmentLabel(_ kind: String?) -> String {
        switch kind { case "task": "任务"; case "stage": "任务列"; case "host": "主机"; case "file": "文件"; case "image": "图片"; default: "附件" }
    }

    private var systemLine: some View {
        VStack(spacing: 6) {
            Text(text).font(.caption).foregroundStyle(palette.secondary).multilineTextAlignment(.center)
            if kind == "handoff", meta["held"].bool, context.isLatest(message) {
                smallButton("继续派活", prominent: true) { actions.retryHandoff() }
            }
            if kind == "memory" {
                if meta["undone"].bool {
                    let kept = Int(meta["kept"].number ?? 0)
                    Text(kept > 0 ? "已撤销，你之后改过的 \(kept) 条没有动" : "已撤销").font(.caption2).foregroundStyle(palette.faint)
                } else if let id = message["id"].string {
                    smallButton("撤销", prominent: false) { actions.undoMemory(id) }
                }
            }
        }.frame(maxWidth: .infinity)
    }

    @ViewBuilder private var card: some View {
        let executionID = meta["executionId"].string
        let latest = context.isLatest(message)
        switch kind {
        case "plan" where latest && context.waiting(executionID, for: "plan"):
            if let executionID {
                buttons {
                    smallButton(lang.t("Confirm Plan", zh: "确认执行"), prominent: true) { actions.confirmPlan(executionID) }
                    if context.canReply { smallButton(lang.t("Reply", zh: "回复"), prominent: false) { actions.reply(executionID) } }
                    smallButton(lang.t("Cancel Task", zh: "取消任务"), prominent: false, destructive: true) { actions.cancel(executionID) }
                }
            }
        case "question" where latest && context.waiting(executionID, for: "question"):
            if let executionID {
                if !meta["native"].array.isEmpty {
                    if context.canAnswer { NativeQuestionForm(executionID: executionID, questions: meta["native"].array, busy: busy, submit: actions.answerNative) }
                    else { unsupported }
                } else if context.canReply {
                    buttons {
                        if meta["confirmDone"].bool { smallButton(lang.t("Confirm Done", zh: "确认完成"), prominent: true) { actions.confirmDone(executionID) } }
                        smallButton(lang.t("Reply", zh: "回复"), prominent: false) { actions.reply(executionID) }
                    }
                } else { unsupported }
            }
        case "approval" where meta["decision"].string == nil:
            if let approvalID = meta["approvalId"].string, let executionID,
               context.hasApproval(approvalID) {
                buttons {
                    smallButton(lang.t("Allow", zh: "允许"), prominent: true) { actions.decide(approvalID, executionID, true, false) }
                    if meta["canAlwaysAllow"].bool && context.canAnswer {
                        smallButton(lang.t("Always Allow", zh: "总是允许"), prominent: false) { actions.decide(approvalID, executionID, true, true) }
                    }
                    smallButton(lang.t("Deny", zh: "拒绝"), prominent: false, destructive: true) { actions.decide(approvalID, executionID, false, false) }
                }
            }
        case "choice" where latest && context.waiting(executionID, for: "choice"):
            if let executionID, let choiceID = meta["choiceId"].string {
                if context.canAnswer {
                    ChoiceForm(options: meta["options"].array, multiple: meta["multiple"].bool, busy: busy) { actions.choose(executionID, choiceID, $0) }
                } else { unsupported }
            }
        case "work_offer":
            if meta["state"].string == "open", let id = message["id"].string {
                if context.canAnswer {
                    buttons {
                        smallButton(lang.t("Start", zh: "开始"), prominent: true) { actions.workOffer(id, true) }
                        smallButton(lang.t("Not Now", zh: "不用"), prominent: false) { actions.workOffer(id, false) }
                    }
                } else { unsupported }
            } else {
                Text(meta["state"].string == "started" ? lang.t("Started", zh: "已开始") : lang.t("Declined", zh: "没有开始")).font(.caption2).foregroundStyle(palette.faint)
            }
        default: EmptyView()
        }
    }

    private var unsupported: some View {
        Text("这一步需要在 Mac 上回答，或把 Mac 更新到支持手机回答的版本。").font(.caption2).foregroundStyle(palette.faint)
    }
    private func buttons(@ViewBuilder _ content: () -> some View) -> some View {
        HStack(spacing: 8) { content() }.disabled(busy)
    }
    private func smallButton(_ title: String, prominent: Bool, destructive: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.footnote.weight(.semibold)).padding(.horizontal, 14).frame(height: 32)
                .foregroundStyle(prominent ? palette.onAccent : destructive ? palette.bad : palette.ink)
                .background(prominent ? palette.accent : palette.fill, in: Capsule())
        }.buttonStyle(.plain).accessibilityIdentifier("botCard.\(title)")
    }
}

private struct BotFormSubmit: View {
    let title: LocalizedStringKey
    let enabled: Bool
    let action: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Button(action: action) {
            Text(title).font(.footnote.weight(.semibold)).padding(.horizontal, 16).frame(height: 32)
                .foregroundStyle(palette.onAccent).background(enabled ? palette.accent : palette.disabled, in: Capsule())
        }
        .buttonStyle(.plain).disabled(!enabled)
    }
}

/// An Agent's own multi-question form (Claude's AskUserQuestion, Codex's request_user_input).
private struct NativeQuestionForm: View {
    let executionID: String
    let questions: [JSONValue]
    let busy: Bool
    let submit: (String, [String: [String]]) -> Void
    @Environment(\.moshiPalette) private var palette
    @State private var picked: [String: [String]] = [:]
    @State private var typed: [String: String] = [:]

    private func answers(for question: JSONValue) -> [String] {
        let id = question["id"].string ?? ""
        let other = typed[id]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let chosen = picked[id] ?? []
        if question["multiSelect"].bool { return chosen + (other.isEmpty ? [] : [other]) }
        return other.isEmpty ? Array(chosen.prefix(1)) : [other]
    }
    private var complete: Bool { questions.allSatisfy { !answers(for: $0).isEmpty } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(questions.enumerated()), id: \.offset) { _, question in
                let id = question["id"].string ?? ""
                let multi = question["multiSelect"].bool
                VStack(alignment: .leading, spacing: 6) {
                    Text((question["header"].string ?? "") + (multi ? "（可多选）" : "")).font(.subheadline.weight(.semibold))
                    if let prompt = question["question"].string, prompt != question["header"].string { Text(prompt).font(.caption).foregroundStyle(palette.secondary) }
                    ForEach(Array(question["options"].array.enumerated()), id: \.offset) { _, option in
                        let label = option["label"].string ?? ""
                        let on = (picked[id] ?? []).contains(label)
                        Button {
                            var values = picked[id] ?? []
                            if multi { values = on ? values.filter { $0 != label } : values + [label] } else { values = [label]; typed[id] = "" }
                            picked[id] = values
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                Image(systemName: on ? (multi ? "checkmark.square.fill" : "largecircle.fill.circle") : (multi ? "square" : "circle"))
                                    .foregroundStyle(on ? palette.link : palette.faint)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(label).font(.subheadline)
                                    if let detail = option["description"].string, !detail.isEmpty { Text(detail).font(.caption2).foregroundStyle(palette.secondary) }
                                }
                                Spacer(minLength: 0)
                            }.padding(10).background(palette.fill, in: .rect(cornerRadius: 12)).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                    if question["allowOther"].bool || question["options"].array.isEmpty {
                        Group {
                            if question["secret"].bool { SecureField("输入答案", text: Binding(get: { typed[id] ?? "" }, set: { typed[id] = $0 })) }
                            else { TextField(question["options"].array.isEmpty ? "输入答案" : "其他答案", text: Binding(get: { typed[id] ?? "" }, set: { typed[id] = $0 })) }
                        }.padding(10).background(palette.fill, in: .rect(cornerRadius: 12))
                    }
                }
            }
            BotFormSubmit(title: "提交", enabled: complete && !busy) {
                submit(executionID, Dictionary(uniqueKeysWithValues: questions.map { ($0["id"].string ?? "", answers(for: $0)) }))
            }
            .accessibilityIdentifier("botCard.提交")
        }
        .padding(12).background(palette.card, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(palette.needLine))
    }
}

/// A menu the Agent showed in its terminal, answered from the chat.
private struct ChoiceForm: View {
    let options: [JSONValue]
    let multiple: Bool
    let busy: Bool
    let choose: ([String]) -> Void
    @Environment(\.moshiPalette) private var palette
    @State private var picked: [String] = []
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                let id = option["id"].string ?? ""
                let on = picked.contains(id)
                Button {
                    if multiple { picked = on ? picked.filter { $0 != id } : picked + [id] } else { choose([id]) }
                } label: {
                    HStack(spacing: 10) {
                        Text(id).font(.caption.monospaced().weight(.bold)).frame(width: 22, height: 22)
                            .background(on ? palette.link.opacity(0.2) : palette.card, in: .rect(cornerRadius: 6))
                        Text(option["label"].string ?? "").font(.subheadline)
                        Spacer(minLength: 0)
                    }.padding(10).background(palette.fill, in: .rect(cornerRadius: 12)).contentShape(Rectangle())
                }.buttonStyle(.plain).disabled(busy)
            }
            if multiple {
                BotFormSubmit(title: "提交选择", enabled: !picked.isEmpty && !busy) { choose(picked) }
            }
        }
    }
}

/// Executions of this conversation that are still going, with pause, resume and cancel.
struct BotExecutionStrip: View {
    let executions: [JSONValue]
    let actions: BotCardActions
    var busy = false
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        VStack(spacing: 6) {
            ForEach(executions, id: \.botMessageID) { execution in row(execution) }
        }
    }

    private func row(_ execution: JSONValue) -> some View {
        let id = execution["id"].string ?? ""
        let state = execution["state"].string ?? ""
        let waitingFor = execution["waitingFor"].string
        let items = execution["workItems"].array
        let done = items.count { ["done", "skipped"].contains($0["state"].string ?? "") }
        let (label, color) = Self.label(state: state, waitingFor: waitingFor, palette: palette)
        return HStack(spacing: 10) {
            Circle().fill(color).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(execution["goal"].string ?? "任务").font(.footnote.weight(.semibold)).lineLimit(1)
                HStack(spacing: 6) {
                    Text(label).foregroundStyle(color)
                    if !items.isEmpty { Text("\(done) / \(items.count) 项") }
                    if let target = execution["target"].string, !target.isEmpty { Text(target).font(.caption2.monospaced()).lineLimit(1) }
                }.font(.caption2).foregroundStyle(palette.secondary)
            }
            Spacer(minLength: 4)
            if state == "running" || state == "understanding" {
                stripButton("暂停") { actions.pause(id) }
            } else if state == "waiting_user" && waitingFor == "paused" {
                stripButton("继续") { actions.resume(id) }
            }
            stripButton("取消", destructive: true) { actions.cancel(id) }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(palette.card, in: .rect(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(palette.line, lineWidth: 0.5))
        .accessibilityElement(children: .contain).accessibilityIdentifier("botExecution.\(id)")
    }
    private func stripButton(_ title: String, destructive: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.caption.weight(.semibold)).padding(.horizontal, 10).frame(height: 28)
                .foregroundStyle(destructive ? palette.bad : palette.ink).background(palette.fill, in: Capsule())
        }.buttonStyle(.plain).disabled(busy)
    }
    static func label(state: String, waitingFor: String?, palette: Palette) -> (String, Color) {
        switch state {
        case "queued": ("排队中", palette.faint)
        case "understanding": ("理解中", palette.runDot)
        case "running": ("运行中", palette.runDot)
        case "verifying": ("验证中", palette.runDot)
        case "reconnecting": ("重连中", palette.needDot)
        case "waiting_approval": ("等你批准", palette.needDot)
        case "waiting_user":
            switch waitingFor {
            case "plan": ("等你确认方案", palette.needDot)
            case "question": ("等你回答", palette.needDot)
            case "choice": ("等你选择", palette.needDot)
            case "paused": ("已暂停", palette.faint)
            default: ("等你", palette.needDot)
            }
        default: (state, palette.faint)
        }
    }
    static let active: Set<String> = ["queued", "understanding", "waiting_user", "running", "waiting_approval", "reconnecting", "verifying"]
}

#if DEBUG
/// Fixed Mac Bot messages, one per card kind, for the isolated card UI test.
struct BotCardsTestHost: View {
    @State private var log: [String] = []
    private let messages: [JSONValue] = [
        ["id": "m1", "sender": "me", "text": "帮我修复登录超时", "meta": ["kind": "attachments", "items": [["kind": "task", "id": "t", "label": "登录超时"]]]],
        ["id": "m2", "sender": "bot", "senderBotId": "b", "text": "方案：加 10 秒超时和重试按钮。", "meta": ["kind": "plan", "executionId": "e1"]],
        ["id": "m3", "sender": "bot", "senderBotId": "b", "text": "Bash 想运行 git push", "meta": ["kind": "approval", "executionId": "e2", "approvalId": "a1", "canAlwaysAllow": true]],
        ["id": "m4", "sender": "bot", "senderBotId": "b", "text": "改完了，确认一下？", "meta": ["kind": "question", "executionId": "e3", "confirmDone": true]],
        ["id": "m5", "sender": "bot", "senderBotId": "b", "text": "选哪个方案？", "meta": ["kind": "choice", "executionId": "e4", "choiceId": "c1", "multiple": false,
            "options": [["id": "1", "label": "保留旧接口"], ["id": "2", "label": "直接替换"]]]],
        ["id": "m6", "sender": "bot", "senderBotId": "b", "text": "需要几个信息", "meta": ["kind": "question", "executionId": "e5",
            "native": [["id": "q1", "header": "目标分支", "question": "推到哪个分支？", "options": [["label": "main"], ["label": "pr-1842"]]]]]],
        ["id": "m7", "sender": "bot", "senderBotId": "b", "text": "我可以接着把测试补上。", "meta": ["kind": "work_offer", "botId": "b", "goal": "补测试", "state": "open"]],
        ["id": "m8", "sender": "system", "text": "记住了：你偏好中文提交信息", "meta": ["kind": "memory", "botId": "b", "changes": []]],
    ]
    private var snapshot: JSONValue {
        ["executions": [
            ["id": "e1", "state": "waiting_user", "waitingFor": "plan", "goal": "修复登录超时", "conversationId": "c"],
            ["id": "e2", "state": "waiting_approval", "goal": "推送", "conversationId": "c"],
            ["id": "e3", "state": "waiting_user", "waitingFor": "question", "goal": "确认", "conversationId": "c"],
            ["id": "e4", "state": "waiting_user", "waitingFor": "choice", "goal": "选择", "conversationId": "c"],
            ["id": "e5", "state": "waiting_user", "waitingFor": "question", "goal": "提问", "conversationId": "c"],
            ["id": "e6", "state": "running", "goal": "跑回归", "conversationId": "c", "workItems": [["state": "done"], ["state": "running"]]],
         ], "pendingApprovals": [["id": "a1", "executionId": "e2"]]]
    }
    var body: some View {
        let context = BotCardContext(snapshot: snapshot, messages: messages, capabilities: ["mobile:bot-answer-question"])
        let actions = BotCardActions(
            confirmPlan: { log.append("confirm \($0)") }, cancel: { log.append("cancel \($0)") },
            pause: { log.append("pause \($0)") }, resume: { log.append("resume \($0)") },
            reply: { log.append("reply \($0)") }, confirmDone: { log.append("done \($0)") },
            decide: { log.append("decide \($0) \($1) \($2) \($3)") },
            choose: { log.append("choose \($0) \($1) \($2.joined(separator: ","))") },
            answerNative: { log.append("answer \($0) \($1["q1"]?.joined() ?? "")") },
            workOffer: { log.append("offer \($0) \($1)") },
            undoMemory: { log.append("undo \($0)") })
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                ForEach(messages, id: \.botMessageID) { message in
                    BotMessageView(message: message, senderName: "代码助手", context: context, actions: actions)
                }
                BotExecutionStrip(executions: snapshot["executions"].array.filter { $0["id"].string == "e6" }, actions: actions)
                Text(log.last ?? "").font(.caption).accessibilityIdentifier("botCards.last")
            }.padding()
        }
    }
}
#endif

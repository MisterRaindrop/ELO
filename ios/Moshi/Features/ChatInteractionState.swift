import Foundation
import MoshiCore

/// Keep the prompt snapshot with its answer. An answer must never be applied
/// to the next permission on the same pane, even after a biometric dialog.
struct ChatInteractionSubmission: Equatable, Sendable {
    let interaction: ChatInteractionModel
    let structured: ChatInteractionAnswerModel

    var optionIds: [String] {
        switch structured {
        case .question(let answers, _): answers.flatMap(\.optionIds)
        case .permission(let id, _), .review(let id, _, _, _): [id]
        }
    }

    var text: String? {
        switch structured {
        case .question(let answers, _):
            let texts = answers.compactMap(\.otherText)
            return texts.isEmpty ? nil : texts.joined(separator: "\n")
        case .permission(_, let comment), .review(_, _, let comment, _): return comment
        }
    }

    struct Request: Equatable, Sendable {
        let command: String
        let input: JSONValue
        let needsApproval: Bool
    }

    private enum Validated {
        case question(ChatQuestionInteractionModel, [ChatQuestionAnswerModel], decline: Bool)
        case permission(ChatDecisionModel)
        case review(ChatDecisionModel)

        var needsApproval: Bool {
            switch self {
            case .question: false
            case .permission(let choice), .review(let choice): ChatDecisionOrder.approves(choice)
            }
        }
    }

    /// Validate against the displayed revision before either transport can send an answer.
    private var validated: Validated? {
        switch (interaction, structured) {
        case (.permission(let permission), .permission(let id, let note)):
            guard let choice = permission.decisions.first(where: { $0.id == id }),
                  ChatDecisionOrder.accepts(note, for: choice) else { return nil }
            return .permission(choice)
        case (.review(let review), .review(let id, let revision, let note, let mode)):
            guard revision == review.artifact.revision,
                  review.artifact.reviewState == nil || review.artifact.reviewState == "pending",
                  let choice = review.decisions.first(where: { $0.id == id }),
                  ChatDecisionOrder.accepts(note, for: choice),
                  mode.map({ review.executionModes?.contains($0) == true }) ?? true else { return nil }
            return .review(choice)
        case (.question(let question), .question(let answers, let action)):
            if action == "decline" {
                guard question.canDecline == true, answers.isEmpty else { return nil }
            } else {
                guard action == nil || action == "accept", !answers.isEmpty,
                      answers.count == question.questions.count else { return nil }
                for (field, answer) in zip(question.questions, answers) {
                    guard field.id == answer.questionId, answer.skipped != true || question.canSkip || !field.required,
                          answer.optionIds.allSatisfy({ id in field.options.contains { $0.id == id } }),
                          ChatQuestionDraft.validate(field, answer, zh: false) == nil else { return nil }
                }
            }
            return .question(question, answers, decline: action == "decline")
        default: return nil
        }
    }

    private var answerFields: [String: JSONValue] {
        var answer: [String: JSONValue] = [
            "optionIds": .array(optionIds.map(JSONValue.string)), "structured": structured.toJSONValue()
        ]
        answer["text"] = text.map(JSONValue.string)
        return answer
    }

    /// The bridge frames V2 for older parsers. Keep the original prompt ID and
    /// legacy values alongside the typed answer, even when the interaction ID differs.
    func dailyRequest(chatID: String, prompt: DailyChatPrompt, agent: String) -> Request? {
        guard !chatID.isEmpty, !prompt.id.isEmpty,
              ChatInteractionNormalizer.normalize(dailyPrompt: prompt, agent: agent) == interaction,
              let validated else { return nil }
        return Request(command: "daily-chat:answer", input: [
            "chatId": .string(chatID), "promptId": .string(prompt.id), "answer": .object(answerFields)
        ], needsApproval: validated.needsApproval)
    }

    /// Terminal V1 uses labels for AskUserQuestion and numeric IDs for
    /// choice menus. A scoped permission also needs the exact displayed label.
    func request(prompt: JSONValue, hostID: String, sessionID: String, rich: Bool) -> Request? {
        guard prompt["open"].bool, SessionInteraction.canAnswer(prompt),
              !interaction.id.hasPrefix("pending-tool:"), let validated else { return nil }
        var fields: [String: JSONValue] = ["hostId": .string(hostID), "sessionId": .string(sessionID)]
        if rich {
            guard let id = prompt["id"].string, !id.isEmpty else { return nil }
            fields["promptId"] = .string(id)
            fields.merge(answerFields) { _, answer in answer }
        } else {
            guard let seq = prompt["permissionSeq"].number else { return nil }
            fields["permissionSeq"] = .number(seq)
        }

        let approve = validated.needsApproval
        switch validated {
        case .question(let promptInfo, let answers, let decline):
            if decline {
                guard rich, prompt["interaction"] != .null else { return nil }
                fields["approve"] = false
            } else {
                var labels: [JSONValue] = []
                for (question, answer) in zip(promptInfo.questions, answers) {
                    var row: [JSONValue] = []
                    for id in answer.optionIds {
                        guard let option = question.options.first(where: { $0.id == id }) else { return nil }
                        row.append(.string(option.label))
                    }
                    if let other = answer.otherText { row.append(.string(other)) }
                    labels.append(.array(row))
                }
                if !prompt["questions"].array.isEmpty {
                    fields["approve"] = true
                    fields["answers"] = .array(labels)
                } else if !rich { return nil }
            }
        case .permission(let choice):
            guard prompt["canAnswer"].bool else { return nil }
            let id = choice.id
            fields["approve"] = .bool(approve)
            if approve && id != "approve" {
                let selected = prompt["options"].array.first { option in
                    guard let key = option["id"].string, !option["deny"].bool,
                          option["label"].string == choice.label else { return false }
                    return id == key || id.hasPrefix("option:" + key + ":")
                }
                if let selected {
                    fields["option"] = selected["id"]
                    fields["label"] = selected["label"]
                    fields["optionIds"] = rich ? ["approve"] : nil
                } else if prompt["interaction"] == .null { return nil }
            }
        case .review:
            guard rich, prompt["interaction"] != .null, prompt["canAnswer"].bool else { return nil }
        }
        return Request(command: rich ? "mobile:session-chat-answer" : "mobile:session-approval-decide",
                       input: .object(fields), needsApproval: approve)
    }
}

extension ChatInteractionModel {
    var containsSecret: Bool {
        if case .question(let prompt) = self { return prompt.questions.contains(where: \.isSecret) }
        return false
    }

    var displayTitle: String {
        if case .review(let review) = self { return review.artifact.title }
        return title
    }

    struct Identity: Hashable {
        let id: String
        let revision: Int
        let artifactRevision: String?
    }

    var dockIdentity: Identity {
        let artifactRevision: String? = if case .review(let review) = self { review.artifact.revision } else { nil }
        return .init(id: id, revision: revision, artifactRevision: artifactRevision)
    }
}

/// Local-only, batch-scoped wizard state. No draft goes through the composer,
/// clipboard, transcript cache or voice context.
struct ChatQuestionDraft {
    let prompt: ChatQuestionInteractionModel
    private(set) var answers: [ChatQuestionAnswerModel]
    private(set) var page = 0
    var warning: String?
    var revealed = false

    init(_ prompt: ChatQuestionInteractionModel) {
        self.prompt = prompt
        answers = prompt.questions.map { .init(questionId: $0.id) }
    }

    var last: Bool { page + 1 == prompt.questions.count }
    var question: ChatQuestionModel { prompt.questions[page] }
    var answer: ChatQuestionAnswerModel { answers[page] }
    var multiple: Bool { question.selection == "multiple" && !question.isSecret }
    var textOnly: Bool { question.selection == "text" || question.isSecret }

    var heading: (tag: String?, notes: [String]) {
        func plain(_ value: String) -> String {
            value.lowercased().filter { !$0.isWhitespace && $0 != "…" && $0 != "." }
        }
        let title = plain(question.question)
        var notes: [String] = []
        var tag: String?
        for (index, value) in [question.header, prompt.detail].enumerated() {
            guard let text = value?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !text.isEmpty, !title.contains(plain(text)), text != tag, !notes.contains(text) else { continue }
            if index == 0 && text.count <= 24 { tag = text }
            else { notes.append(text) }
        }
        return (tag, notes)
    }

    mutating func move(_ index: Int) {
        guard answers.indices.contains(index) else { return }
        page = index
        warning = nil
        revealed = false
    }

    mutating func write(_ value: String) {
        let clipped = question.maxLength.map { String(value.prefix(max(0, $0))) } ?? value
        answers[page] = .init(questionId: question.id, optionIds: multiple ? answer.optionIds : [], otherText: clipped)
        warning = nil
    }

    mutating func pick(_ id: String?, zh: Bool) {
        guard !textOnly, id.map({ key in question.options.contains { $0.id == key } }) ?? question.allowOther else { return }
        let checked = id.map(answer.optionIds.contains) ?? (answer.otherText != nil)
        let count = answer.optionIds.count + (answer.otherText == nil ? 0 : 1)
        if multiple, !checked, let max = question.maxSelections, count >= max {
            warning = zh ? "最多选择 \(max) 项" : "Choose at most \(max) options"
            return
        }
        var ids = multiple ? answer.optionIds : []
        var other = multiple ? answer.otherText : nil
        if let id {
            if multiple && checked { ids.removeAll { $0 == id } }
            else { ids.append(id) }
        } else {
            other = multiple && checked ? nil : answer.otherText ?? ""
        }
        answers[page] = .init(questionId: question.id, optionIds: ids, otherText: other)
        warning = nil
    }

    static func validate(_ q: ChatQuestionModel, _ answer: ChatQuestionAnswerModel, zh: Bool) -> String? {
        if answer.skipped == true && answer.optionIds.isEmpty && answer.otherText == nil { return nil }
        let textOnly = q.selection == "text" || q.isSecret
        let value = answer.otherText ?? ""
        let hasText = q.isSecret ? !value.isEmpty : !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if !hasText && (textOnly ? q.required : answer.otherText != nil) {
            return zh ? "请填写回答" : "Enter an answer"
        }
        guard (!textOnly || answer.optionIds.isEmpty), (q.allowOther || textOnly || !hasText),
              Set(answer.optionIds).count == answer.optionIds.count,
              q.maxLength.map({ value.count <= $0 }) ?? true else { return zh ? "回答无效" : "Invalid answer" }
        let minimum = q.minSelections ?? (q.required ? 1 : 0)
        let count = answer.optionIds.count + (hasText ? 1 : 0)
        if !textOnly, count < minimum { return zh ? "请至少选择 \(minimum) 项" : "Select at least \(minimum)" }
        let limit = q.selection == "multiple" ? q.maxSelections : 1
        if let limit, count > limit { return zh ? "最多选择 \(limit) 项" : "Choose at most \(limit) options" }
        return nil
    }

    func incomplete(zh: Bool) -> (Int, String)? {
        for index in (last ? 0 : page)...page {
            if let error = Self.validate(prompt.questions[index], answers[index], zh: zh) { return (index, error) }
        }
        return nil
    }

    mutating func advance(skip: Bool = false, zh: Bool) -> ChatInteractionAnswerModel? {
        if (skip && prompt.canSkip) || (!question.required && answer.optionIds.isEmpty &&
            answer.otherText == nil && (question.minSelections ?? 0) == 0) {
            answers[page] = .init(questionId: question.id, skipped: true)
        }
        if let (index, reason) = incomplete(zh: zh) {
            move(index)
            warning = reason
            return nil
        }
        if !last { move(page + 1); return nil }
        return .question(answers: answers, action: "accept")
    }
}

enum ChatDecisionOrder {
    static func approves(_ decision: ChatDecisionModel) -> Bool {
        decision.effect == .allow || decision.effect == .continue
    }

    static func accepts(_ note: String?, for choice: ChatDecisionModel) -> Bool {
        let empty = note?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false
        return choice.comment == "required" ? !empty : choice.comment != "none" || empty
    }

    static func lead(_ choices: [ChatDecisionModel], review: Bool) -> ChatDecisionModel? {
        if review { return choices.first { $0.effect == .continue } ?? choices.first { $0.effect == .allow } }
        return choices.first { $0.defaultFocus == true }
            ?? choices.first { approves($0) && $0.scope == .once }
            ?? choices.first { approves($0) && $0.scope != .persistent }
    }

    static func ordered(_ choices: [ChatDecisionModel], review: Bool = false) -> [ChatDecisionModel] {
        let lead = lead(choices, review: review)
        func rank(_ d: ChatDecisionModel) -> Int {
            if d == lead { return 5 }
            if review || d.effect == .cancel { return 0 }
            if !approves(d) { return 1 }
            return d.scope == .persistent ? 2 : d.scope == .session ? 3 : 4
        }
        return choices.sorted { rank($0) < rank($1) }
    }

    static func subtitle(_ d: ChatDecisionModel, zh: Bool) -> String? {
        let label = d.label.lowercased()
        switch d.scope {
        case .once where approves(d) && !label.contains(/一次|仅此|\bonce\b/): return zh ? "仅此次" : "Once"
        case .session where !label.contains(/会话|\bsession\b/): return zh ? "本次会话" : "This session"
        case .persistent where !label.contains(/始终|永久|持久|\balways\b|\bpersist/): return zh ? "持久规则" : "Persistent rule"
        default: return nil
        }
    }

    static func unshown(_ detail: String?, shown: [String?]) -> String {
        var rest = "\n\n" + (detail ?? "") + "\n\n"
        for case let text? in shown where !text.isEmpty {
            rest = rest.replacingOccurrences(of: "\n\n\(text)\n\n", with: "\n\n")
        }
        return rest.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

enum SessionInteraction {
    static func canAnswer(_ prompt: JSONValue) -> Bool {
        guard prompt["id"].string?.hasPrefix("pending-tool:") != true else { return false }
        // Older hooks attach verified questions separately from the flag
        // indicating whether the terminal accepts yes/no permission keys.
        if prompt["id"] == .null, prompt["permissionSeq"].number != nil, prompt["interaction"] == .null {
            return ApprovalChoices.answerable(prompt)
        }
        return prompt["canAnswer"].bool
    }

    /// A transcript question alone is never authorization to write into a PTY.
    /// Prefer a host-provided interaction, enriching only old hook prompts.
    static func display(_ prompt: JSONValue, agent: String) -> ChatInteractionModel? {
        guard prompt["open"].bool else { return nil }
        let normalized = ChatInteractionNormalizer.normalize(legacySessionPrompt: prompt, agent: agent)
        if prompt["interaction"] != .null, let normalized {
            if case .handoff = normalized { return normalized }
            if canAnswer(prompt) { return normalized }
        }
        let tool = prompt["tool"].string ?? ""
        let summary = AgentToolSummary(name: tool, input: prompt["input"].string ?? "")
        let command = summary.kind == .command && !summary.detail.isEmpty
        if canAnswer(prompt), prompt["interaction"] == .null, let normalized {
            guard case .permission(let p) = normalized else { return normalized }
            let path = summary.previewFilePath ?? summary.detail
            let edit = summary.kind == .edit && !path.isEmpty
            guard command || edit else { return normalized }
            let patch = summary.diff.map { line in
                switch line.kind {
                case .added: "+" + line.text
                case .removed: "-" + line.text
                case .context: " " + line.text
                case .file: "diff --git " + line.text
                }
            }.joined(separator: "\n")
            return .permission(.init(
                id: p.id, source: p.source, title: p.title, detail: prompt["detail"].string,
                category: command ? "command" : "fileChange",
                command: command ? .init(display: summary.detail) : nil,
                diffs: edit ? [.init(path: path, unifiedDiff: patch, truncated: summary.diffTruncated)] : nil,
                decisions: p.decisions
            ))
        }
        let questions = prompt["questions"].array.compactMap { q -> String? in
            guard let text = q["question"].string else { return nil }
            return ([text] + q["options"].array.compactMap { $0["label"].string ?? $0.string }).joined(separator: "\n")
        }.joined(separator: "\n\n")
        let reason = [questions, command ? "$ " + summary.detail : summary.detail, prompt["prompt"].string,
                      prompt["screen"].string, normalized?.title].compactMap { $0 }.first { !$0.isEmpty }
        return handoff(agent: agent, id: normalized?.id ?? "waiting", title: normalized?.title, reason: reason)
    }

    static func handoff(agent: String, id: String = "waiting", title: String? = nil, reason: String? = nil) -> ChatInteractionModel {
        .handoff(.init(id: id, source: .init(agent: agent, transport: "terminal"),
                       title: title ?? EloL10n.t("Waiting for input", zh: "等待确认"), target: "terminal",
                       reason: reason ?? ""))
    }
}

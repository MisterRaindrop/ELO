import Foundation

// Wire types shared by Work Session and Daily Chat. Timestamps on events are
// ISO strings. The live execution clock uses epoch milliseconds.
public enum ChatDecisionEffect: String, Codable, Hashable, Sendable {
    case allow, deny, revise, `continue`, cancel
}

public enum ChatDecisionScope: String, Codable, Hashable, Sendable {
    case once, session, persistent
}

public struct ChatInteractionSource: Codable, Hashable, Sendable {
    public let agent: String
    public let transport: String
    public let turnId: String?
    public let toolCallId: String?

    public init(agent: String, transport: String, turnId: String? = nil, toolCallId: String? = nil) {
        self.agent = agent
        self.transport = transport
        self.turnId = turnId
        self.toolCallId = toolCallId
    }
}

public struct ChatOptionModel: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let description: String?
    public let recommended: Bool?
    public let preview: String?

    public init(
        id: String, label: String, description: String? = nil, recommended: Bool? = nil, preview: String? = nil
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.recommended = recommended
        self.preview = preview
    }
}

public struct ChatQuestionModel: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let header: String?
    public let question: String
    public let options: [ChatOptionModel]
    public let selection: String
    public let allowOther: Bool
    public let isSecret: Bool
    public let required: Bool
    public let minSelections: Int?
    public let maxSelections: Int?
    public let maxLength: Int?
    public let placeholder: String?

    public init(
        id: String, header: String? = nil, question: String, options: [ChatOptionModel], selection: String,
        allowOther: Bool = false, isSecret: Bool = false, required: Bool = true, minSelections: Int? = nil,
        maxSelections: Int? = nil, maxLength: Int? = nil, placeholder: String? = nil
    ) {
        self.id = id
        self.header = header
        self.question = question
        self.options = options
        self.selection = selection
        self.allowOther = allowOther
        self.isSecret = isSecret
        self.required = required
        self.minSelections = minSelections
        self.maxSelections = maxSelections
        self.maxLength = maxLength
        self.placeholder = placeholder
    }
}

public struct ChatArtifactModel: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let revision: String
    public let title: String
    public let fileName: String?
    public let path: String?
    public let mimeType: String
    public let kind: String
    public let contentRef: String?
    public let inlineContent: String?
    public let summary: String?
    public let userFacing: Bool?
    public let requestFeedback: Bool?
    public let reviewState: String?
    public let toolCallId: String?
    public let truncated: Bool?

    public init(
        id: String, revision: String, title: String, fileName: String? = nil, path: String? = nil,
        mimeType: String, kind: String, contentRef: String? = nil, inlineContent: String? = nil,
        summary: String? = nil, userFacing: Bool? = nil, requestFeedback: Bool? = nil, reviewState: String? = nil,
        toolCallId: String? = nil, truncated: Bool? = nil
    ) {
        self.id = id
        self.revision = revision
        self.title = title
        self.fileName = fileName
        self.path = path
        self.mimeType = mimeType
        self.kind = kind
        self.contentRef = contentRef
        self.inlineContent = inlineContent
        self.summary = summary
        self.userFacing = userFacing
        self.requestFeedback = requestFeedback
        self.reviewState = reviewState
        self.toolCallId = toolCallId
        self.truncated = truncated
    }
}

public struct ChatApprovalCommandModel: Codable, Hashable, Sendable {
    public let display: String
    public let executable: String?
    public let args: [String]?
    public let cwd: String?
    public let reason: String?
    public let kind: String?
    public let networkHost: String?
    public let extraPermissions: [String]?

    public init(
        display: String, executable: String? = nil, args: [String]? = nil, cwd: String? = nil,
        reason: String? = nil, kind: String? = nil, networkHost: String? = nil, extraPermissions: [String]? = nil
    ) {
        self.display = display
        self.executable = executable
        self.args = args
        self.cwd = cwd
        self.reason = reason
        self.kind = kind
        self.networkHost = networkHost
        self.extraPermissions = extraPermissions
    }
}

public struct ChatApprovalDiffModel: Codable, Hashable, Sendable {
    public let path: String
    public let newPath: String?
    public let kind: String?
    public let oldText: String?
    public let newText: String?
    public let unifiedDiff: String?
    public let truncated: Bool?

    public init(
        path: String, newPath: String? = nil, kind: String? = nil, oldText: String? = nil, newText: String? = nil,
        unifiedDiff: String? = nil, truncated: Bool? = nil
    ) {
        self.path = path
        self.newPath = newPath
        self.kind = kind
        self.oldText = oldText
        self.newText = newText
        self.unifiedDiff = unifiedDiff
        self.truncated = truncated
    }
}

public struct ChatPermissionScopeGroupModel: Codable, Hashable, Sendable {
    public let scope: String
    public let entries: [String]

    public init(scope: String, entries: [String]) {
        self.scope = scope
        self.entries = entries
    }
}

public struct ChatDecisionModel: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let description: String?
    public let effect: ChatDecisionEffect
    public let scope: ChatDecisionScope?
    public let comment: String
    public let recommended: Bool?
    public let defaultFocus: Bool?
    public let requiresConfirmation: Bool?

    public init(
        id: String, label: String, description: String? = nil, effect: ChatDecisionEffect,
        scope: ChatDecisionScope? = nil, comment: String = "none", recommended: Bool? = nil,
        defaultFocus: Bool? = nil, requiresConfirmation: Bool? = nil
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.effect = effect
        self.scope = scope
        self.comment = comment
        self.recommended = recommended
        self.defaultFocus = defaultFocus
        self.requiresConfirmation = requiresConfirmation
    }
}

public struct ChatTestPlanItemModel: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let status: String

    public init(id: String, title: String, status: String) {
        self.id = id
        self.title = title
        self.status = status
    }
}

public struct ChatTurnDiffModel: Codable, Hashable, Sendable {
    public let turnId: String
    public let revision: Int
    public let unifiedDiff: String
    public let partial: Bool?
    public let updatedAt: String

    public init(turnId: String, revision: Int, unifiedDiff: String, partial: Bool? = nil, updatedAt: String) {
        self.turnId = turnId
        self.revision = revision
        self.unifiedDiff = unifiedDiff
        self.partial = partial
        self.updatedAt = updatedAt
    }
}

public struct ChatPlanStepModel: Codable, Hashable, Sendable {
    public let id: String?
    public let title: String
    public let status: String

    public init(id: String? = nil, title: String, status: String) {
        self.id = id
        self.title = title
        self.status = status
    }
}

public struct ChatActiveTurnModel: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let userEventId: String?
    public let startedAt: Double
    public let waitingSince: Double?
    public let waitedMs: Double?

    public init(
        id: String, userEventId: String? = nil, startedAt: Double, waitingSince: Double? = nil,
        waitedMs: Double? = nil
    ) {
        self.id = id
        self.userEventId = userEventId
        self.startedAt = startedAt
        self.waitingSince = waitingSince
        self.waitedMs = waitedMs
    }
}

public struct ChatTurnResultModel: Codable, Hashable, Sendable {
    public let status: String
    public let endedAt: String

    public init(status: String, endedAt: String) {
        self.status = status
        self.endedAt = endedAt
    }
}

public struct ChatRecoveryModel: Codable, Hashable, Sendable {
    public let kind: String
    public let text: String
    public let action: String
    public let continueAt: String?

    public init(kind: String, text: String, action: String, continueAt: String? = nil) {
        self.kind = kind
        self.text = text
        self.action = action
        self.continueAt = continueAt
    }
}

public struct ChatApprovalReceiptModel: Codable, Hashable, Sendable {
    public let toolCallId: String?
    public let title: String
    public let answer: String
    public let denied: Bool?
    public let effect: ChatDecisionEffect?
    public let scope: ChatDecisionScope?
    public let isSecret: Bool?

    public init(
        toolCallId: String? = nil, title: String, answer: String, denied: Bool? = nil,
        effect: ChatDecisionEffect? = nil, scope: ChatDecisionScope? = nil, isSecret: Bool? = nil
    ) {
        self.toolCallId = toolCallId
        self.title = title
        self.answer = answer
        self.denied = denied
        self.effect = effect
        self.scope = scope
        self.isSecret = isSecret
    }
}

public struct ChatTargetSelectionModel: Codable, Hashable, Sendable {
    public let agent: String
    public let model: String?
    public let effort: String?
    public let accountId: String?
    public let confirmedRelaxation: Bool?

    public init(
        agent: String, model: String? = nil, effort: String? = nil, accountId: String? = nil,
        confirmedRelaxation: Bool? = nil
    ) {
        self.agent = agent
        self.model = model
        self.effort = effort
        self.accountId = accountId
        self.confirmedRelaxation = confirmedRelaxation
    }
}

public struct ChatQueuedMessageModel: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let text: String
    public let imageCount: Int
    public let attachmentCount: Int?
    public let target: ChatTargetSelectionModel?
    public let createdAt: String

    public init(
        id: String, text: String, imageCount: Int, attachmentCount: Int? = nil,
        target: ChatTargetSelectionModel? = nil, createdAt: String
    ) {
        self.id = id
        self.text = text
        self.imageCount = imageCount
        self.attachmentCount = attachmentCount
        self.target = target
        self.createdAt = createdAt
    }
}

public struct ChatQuestionAnswerModel: Codable, Hashable, Sendable {
    public let questionId: String
    public let optionIds: [String]
    public let otherText: String?
    public let skipped: Bool?

    public init(questionId: String, optionIds: [String] = [], otherText: String? = nil, skipped: Bool? = nil) {
        self.questionId = questionId
        self.optionIds = optionIds
        self.otherText = otherText
        self.skipped = skipped
    }
}

private protocol InteractionFields {
    var id: String { get }
    var revision: Int { get }
    var source: ChatInteractionSource { get }
    var title: String { get }
    var detail: String? { get }
    var createdAt: String? { get }
    var expiresAt: String? { get }
}

public struct ChatQuestionInteractionModel: Codable, Hashable, Sendable, InteractionFields, Identifiable {
    public let id: String
    public let revision: Int
    public let source: ChatInteractionSource
    public let title: String
    public let detail: String?
    public let createdAt: String?
    public let expiresAt: String?
    public let questions: [ChatQuestionModel]
    public let submission: String
    public let canSkip: Bool
    public let canDecline: Bool?

    public init(
        id: String, revision: Int = 1, source: ChatInteractionSource, title: String, detail: String? = nil,
        createdAt: String? = nil, expiresAt: String? = nil, questions: [ChatQuestionModel],
        submission: String = "batch", canSkip: Bool = false, canDecline: Bool? = nil
    ) {
        self.id = id
        self.revision = revision
        self.source = source
        self.title = title
        self.detail = detail
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.questions = questions
        self.submission = submission
        self.canSkip = canSkip
        self.canDecline = canDecline
    }
}

public struct ChatPermissionInteractionModel: Codable, Hashable, Sendable, InteractionFields, Identifiable {
    public let id: String
    public let revision: Int
    public let source: ChatInteractionSource
    public let title: String
    public let detail: String?
    public let createdAt: String?
    public let expiresAt: String?
    public let category: String?
    public let command: ChatApprovalCommandModel?
    public let diffs: [ChatApprovalDiffModel]?
    public let permissionsSummary: [ChatPermissionScopeGroupModel]?
    public let mcpServer: String?
    public let mcpTool: String?
    public let truncated: Bool?
    public let decisions: [ChatDecisionModel]
    public let requiresHuman: Bool?
    public let allowApproveShortcut: Bool?

    public init(
        id: String, revision: Int = 1, source: ChatInteractionSource, title: String, detail: String? = nil,
        createdAt: String? = nil, expiresAt: String? = nil, category: String? = nil,
        command: ChatApprovalCommandModel? = nil, diffs: [ChatApprovalDiffModel]? = nil,
        permissionsSummary: [ChatPermissionScopeGroupModel]? = nil, mcpServer: String? = nil,
        mcpTool: String? = nil, truncated: Bool? = nil, decisions: [ChatDecisionModel], requiresHuman: Bool? = nil,
        allowApproveShortcut: Bool? = nil
    ) {
        self.id = id
        self.revision = revision
        self.source = source
        self.title = title
        self.detail = detail
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.category = category
        self.command = command
        self.diffs = diffs
        self.permissionsSummary = permissionsSummary
        self.mcpServer = mcpServer
        self.mcpTool = mcpTool
        self.truncated = truncated
        self.decisions = decisions
        self.requiresHuman = requiresHuman
        self.allowApproveShortcut = allowApproveShortcut
    }
}

public struct ChatReviewInteractionModel: Codable, Hashable, Sendable, InteractionFields, Identifiable {
    public let id: String
    public let revision: Int
    public let source: ChatInteractionSource
    public let title: String
    public let detail: String?
    public let createdAt: String?
    public let expiresAt: String?
    public let artifact: ChatArtifactModel
    public let files: [ChatArtifactModel]?
    public let testPlan: [ChatTestPlanItemModel]?
    public let decisions: [ChatDecisionModel]
    public let executionModes: [String]?
    public let defaultAction: String?

    public init(
        id: String, revision: Int = 1, source: ChatInteractionSource, title: String, detail: String? = nil,
        createdAt: String? = nil, expiresAt: String? = nil, artifact: ChatArtifactModel,
        files: [ChatArtifactModel]? = nil, testPlan: [ChatTestPlanItemModel]? = nil,
        decisions: [ChatDecisionModel], executionModes: [String]? = nil, defaultAction: String? = nil
    ) {
        self.id = id
        self.revision = revision
        self.source = source
        self.title = title
        self.detail = detail
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.artifact = artifact
        self.files = files
        self.testPlan = testPlan
        self.decisions = decisions
        self.executionModes = executionModes
        self.defaultAction = defaultAction
    }
}

public struct ChatHandoffInteractionModel: Codable, Hashable, Sendable, InteractionFields, Identifiable {
    public let id: String
    public let revision: Int
    public let source: ChatInteractionSource
    public let title: String
    public let detail: String?
    public let createdAt: String?
    public let expiresAt: String?
    public let target: String
    public let reason: String

    public init(
        id: String, revision: Int = 1, source: ChatInteractionSource, title: String, detail: String? = nil,
        createdAt: String? = nil, expiresAt: String? = nil, target: String, reason: String
    ) {
        self.id = id
        self.revision = revision
        self.source = source
        self.title = title
        self.detail = detail
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.target = target
        self.reason = reason
    }
}

/// The discriminator and payload occupy the same JSON object on the bridge.
public enum ChatInteractionModel: Codable, Hashable, Sendable, Identifiable {
    case question(ChatQuestionInteractionModel)
    case permission(ChatPermissionInteractionModel)
    case review(ChatReviewInteractionModel)
    case handoff(ChatHandoffInteractionModel)

    private var fields: any InteractionFields {
        switch self {
        case .question(let value): value
        case .permission(let value): value
        case .review(let value): value
        case .handoff(let value): value
        }
    }

    public var id: String { fields.id }
    public var revision: Int { fields.revision }
    public var source: ChatInteractionSource { fields.source }
    public var title: String { fields.title }
    public var detail: String? { fields.detail }
    public var createdAt: String? { fields.createdAt }
    public var expiresAt: String? { fields.expiresAt }

    public var kind: String {
        switch self {
        case .question: "question"
        case .permission: "permission"
        case .review: "review"
        case .handoff: "handoff"
        }
    }

    private enum CodingKeys: String, CodingKey { case kind }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .kind) {
        case "question": self = .question(try ChatQuestionInteractionModel(from: decoder))
        case "permission": self = .permission(try ChatPermissionInteractionModel(from: decoder))
        case "review": self = .review(try ChatReviewInteractionModel(from: decoder))
        case "handoff": self = .handoff(try ChatHandoffInteractionModel(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: container, debugDescription: "Unknown chat interaction")
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(kind, forKey: .kind)
        switch self {
        case .question(let value): try value.encode(to: encoder)
        case .permission(let value): try value.encode(to: encoder)
        case .review(let value): try value.encode(to: encoder)
        case .handoff(let value): try value.encode(to: encoder)
        }
    }
}

public enum ChatInteractionAnswerModel: Codable, Hashable, Sendable {
    case question(answers: [ChatQuestionAnswerModel], action: String? = nil)
    case permission(decisionId: String, comment: String? = nil)
    case review(decisionId: String, artifactRevision: String? = nil, comment: String? = nil, executionMode: String? = nil)

    private enum CodingKeys: String, CodingKey {
        case kind, answers, action, decisionId, comment, artifactRevision, executionMode
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        switch try values.decode(String.self, forKey: .kind) {
        case "question":
            self = .question(answers: try values.decode([ChatQuestionAnswerModel].self, forKey: .answers),
                             action: try values.decodeIfPresent(String.self, forKey: .action))
        case "permission":
            self = .permission(decisionId: try values.decode(String.self, forKey: .decisionId),
                               comment: try values.decodeIfPresent(String.self, forKey: .comment))
        case "review":
            self = .review(decisionId: try values.decode(String.self, forKey: .decisionId),
                           artifactRevision: try values.decodeIfPresent(String.self, forKey: .artifactRevision),
                           comment: try values.decodeIfPresent(String.self, forKey: .comment),
                           executionMode: try values.decodeIfPresent(String.self, forKey: .executionMode))
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: values, debugDescription: "Unknown chat answer")
        }
    }

    /// Value of the structured field. Each transport adds its own prompt ID and envelope.
    public func toJSONValue() -> JSONValue {
        var fields: [String: JSONValue]
        switch self {
        case .question(let answers, let action):
            fields = ["kind": "question", "answers": .array(answers.map { answer in
                var item: [String: JSONValue] = [
                    "questionId": .string(answer.questionId), "optionIds": .array(answer.optionIds.map(JSONValue.string)),
                ]
                item["otherText"] = answer.otherText.map(JSONValue.string)
                item["skipped"] = answer.skipped.map(JSONValue.bool)
                return .object(item)
            })]
            fields["action"] = action.map(JSONValue.string)
        case .permission(let id, let comment):
            fields = ["kind": "permission", "decisionId": .string(id)]
            fields["comment"] = comment.map(JSONValue.string)
        case .review(let id, let revision, let comment, let mode):
            fields = ["kind": "review", "decisionId": .string(id)]
            fields["artifactRevision"] = revision.map(JSONValue.string)
            fields["comment"] = comment.map(JSONValue.string)
            fields["executionMode"] = mode.map(JSONValue.string)
        }
        return .object(fields)
    }

    public func encode(to encoder: any Encoder) throws {
        try toJSONValue().encode(to: encoder)
    }
}

public enum ChatInteractionNormalizer {
    public static func normalize(dailyPrompt prompt: DailyChatPrompt, agent: String) -> ChatInteractionModel {
        if let interaction = prompt.interaction { return interaction }
        return legacy(id: prompt.id, kind: prompt.kind, title: prompt.title, detail: prompt.detail,
                      source: source(agent, toolCallId: prompt.toolCallId), options: prompt.options,
                      multiple: prompt.multiSelect == true, allowsText: prompt.allowsText == true)
    }

    public static func normalize(legacySessionPrompt prompt: JSONValue, agent: String) -> ChatInteractionModel? {
        if prompt["open"] == .bool(false) { return nil }
        if prompt["interaction"] != .null {
            return try? decodeMobileResult(ChatInteractionModel.self, from: prompt["interaction"])
        }
        let sequence = prompt["permissionSeq"].number.flatMap(Int.init(exactly:))
        guard let id = nonempty(prompt["id"].string) ?? sequence.map({ "permission:\($0)" }) else { return nil }
        let origin = source(nonempty(prompt["agent"].string) ?? agent, toolCallId: prompt["toolCallId"].string)
        let rawQuestions = prompt["questions"].array
        let title = nonempty(prompt["title"].string) ?? nonempty(prompt["tool"].string)
            ?? rawQuestions.first?["question"].string ?? nonempty(prompt["prompt"].string) ?? "Agent"
        let detail = nonempty(prompt["detail"].string) ?? nonempty(prompt["input"].string)
            ?? nonempty(prompt["prompt"].string) ?? nonempty(prompt["screen"].string)
        let questions = rawQuestions.enumerated().compactMap { index, question -> ChatQuestionModel? in
            guard let text = nonempty(question["question"].string) else { return nil }
            let choices = options(question["options"], numbered: false)
            let multiple = question["multiSelect"].bool || question["is_multi_select"].bool
            return ChatQuestionModel(
                id: question["id"].string ?? "q-\(index)", header: nonempty(question["header"].string),
                question: text, options: choices, selection: choices.isEmpty ? "text" : multiple ? "multiple" : "single",
                allowOther: question["allowOther"].bool || question["allowsText"].bool
            )
        }
        if !questions.isEmpty {
            return .question(.init(id: id, source: origin, title: title, detail: detail, questions: questions))
        }
        let kind = prompt["kind"].string ?? "permission"
        var choices = options(prompt["options"], numbered: true)
        // The hook's default approval and Escape are implicit in V1. Other
        // numbered grants retain their IDs and labels for the V1 option path.
        if kind == "permission", prompt["canAnswer"].bool,
           choices.isEmpty || prompt["options"].array.contains(where: { $0["deny"] != .null }) {
            let raw = prompt["options"].array
            let deny = raw.first { $0["deny"].bool }?["label"].string
            let first = choices.first { $0.id == "1" }?.label
            choices = [.init(id: "approve", label: first ?? "Allow once")]
                + options(.array(raw.filter { !$0["deny"].bool && $0["id"].string != "1" }), numbered: true)
                + [.init(id: "deny", label: deny ?? "Deny")]
        }
        return legacy(id: id, kind: kind, title: title, detail: detail, source: origin, options: choices,
                      multiple: prompt["multiple"].bool || prompt["multiSelect"].bool, allowsText: prompt["allowsText"].bool)
    }

    private static func options(_ raw: JSONValue, numbered: Bool) -> [ChatOptionModel] {
        raw.array.enumerated().compactMap { index, item in
            guard let label = nonempty(item["label"].string ?? item.string) else { return nil }
            return ChatOptionModel(id: item["id"].string ?? (numbered ? "\(index + 1)" : "option-\(index)"),
                                   label: label, description: nonempty(item["description"].string),
                                   recommended: item["recommended"].bool ? true : nil)
        }
    }

    private static func nonempty(_ value: String?) -> String? {
        value.flatMap { $0.isEmpty ? nil : $0 }
    }

    private static func source(_ agent: String, toolCallId: String?) -> ChatInteractionSource {
        .init(agent: agent, transport: agent == "claude" ? "claude-sdk" : agent == "codex" ? "codex" : "acp",
              toolCallId: nonempty(toolCallId))
    }

    private static func legacy(
        id: String, kind: String, title: String, detail: String?, source: ChatInteractionSource,
        options: [ChatOptionModel], multiple: Bool, allowsText: Bool
    ) -> ChatInteractionModel {
        let detail = nonempty(detail)
        if options.isEmpty && !allowsText {
            return .handoff(.init(id: id, source: source, title: title, detail: detail,
                                  target: "terminal", reason: detail ?? title))
        }
        if kind == "question" || kind == "choice" {
            let choices = options.map { ChatOptionModel(id: $0.id, label: $0.label, description: nonempty($0.description),
                                                        recommended: $0.recommended == true ? true : nil) }
            let question = ChatQuestionModel(id: id, header: detail, question: title, options: choices,
                                             selection: choices.isEmpty ? "text" : multiple ? "multiple" : "single",
                                             allowOther: allowsText)
            return .question(.init(id: id, source: source, title: title, detail: detail, questions: [question]))
        }
        let decisions = options.map { option in
            let token = "\(option.id) \(option.label)".lowercased()
            let effect: ChatDecisionEffect
            if token.contains(/\b(?:cancel|abort)\b|停止|取消/) { effect = .cancel }
            else if token.contains(/\b(?:revise|replan)\b|继续规划|修改/) { effect = .revise }
            else if token.contains(/\b(?:reject|deny|decline)\b|拒绝/) { effect = .deny }
            else { effect = .allow }
            var scope: ChatDecisionScope?
            if effect == .allow {
                if token.contains(/always|persist|永久|始终/) { scope = .persistent }
                else if token.contains(/session|会话/) { scope = .session }
                else if token.contains(/once|一次/) { scope = .once }
            }
            return ChatDecisionModel(
                id: option.id, label: option.label, description: nonempty(option.description), effect: effect, scope: scope,
                comment: allowsText && (effect == .deny || effect == .revise) ? "optional" : "none",
                recommended: option.recommended == true ? true : nil
            )
        }
        return .permission(.init(id: id, source: source, title: title, detail: detail, category: "generic",
                                 decisions: decisions, allowApproveShortcut: false))
    }
}

public enum ChatTurnDiffSummary {
    public static func summarize(patch: String) -> (files: Int, added: Int, removed: Int)? {
        guard patch.contains(where: { !$0.isWhitespace }) else { return nil }
        var files = 0, headers = 0, added = 0, removed = 0
        var oldRemaining = 0, newRemaining = 0
        for line in patch.split(whereSeparator: \.isNewline) {
            if line.hasPrefix("diff --git ") {
                files += 1
                oldRemaining = 0
                newRemaining = 0
                continue
            }
            if let hunk = line.prefixMatch(of: /@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/) {
                oldRemaining = hunk.1.flatMap { Int($0) } ?? 1
                newRemaining = hunk.2.flatMap { Int($0) } ?? 1
                continue
            }
            // Inside a hunk, source lines can themselves look like file headers.
            if oldRemaining <= 0 && newRemaining <= 0 {
                if line.hasPrefix("--- ") { headers += 1; continue }
                if line.hasPrefix("+++ ") { continue }
            }
            switch line.first {
            case "+": added += 1; newRemaining -= 1
            case "-": removed += 1; oldRemaining -= 1
            case " ": oldRemaining -= 1; newRemaining -= 1
            default: break
            }
        }
        return (files > 0 ? files : max(1, headers), added, removed)
    }
}

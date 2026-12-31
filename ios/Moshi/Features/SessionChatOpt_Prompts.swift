import SwiftUI
import MoshiCore

/// Both surfaces use the same live prompt and transport. Only the terminal
/// overlay can dismiss an answerable prompt without responding to it.
struct SessionInteractionDock: View {
    let interaction: ChatInteractionModel
    let model: AgentSessionModel
    let sessionID: String
    var overTerminal = false
    var onOpenTerminal: (() -> Void)?
    var onOpenFile: ((String) -> Void)?
    var onDismiss: (() -> Void)?
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        let prompt = model.displayPrompt
        let count = prompt?["pendingPromptCount"].number.flatMap(Int.init(exactly:)) ?? model.pendingPromptCount
        let scope = model.scope(store: store, sessionID: sessionID)
        let connection = store.connectionGeneration
        ChatInteractionDockView(
            interaction: interaction, pendingCount: count, busy: model.deciding, error: model.approvalError,
            overTerminal: overTerminal, screen: prompt?["screen"].string ?? prompt?["prompt"].string,
            onSubmit: { submission in
                Task {
                    guard connection == store.connectionGeneration,
                          scope == model.scope(store: store, sessionID: sessionID) else { return }
                    await model.submitInteraction(submission, store: store, sessionID: sessionID)
                }
            },
            onOpenTerminal: onOpenTerminal, onOpenFile: onOpenFile, onDismiss: onDismiss
        )
        .id(scope)
    }
}

/// Numbered choices in idle assistant prose are replies, not host permissions.
struct ApprovalChoicePromptCard: View {
    let id: String
    let prompt: ApprovalChoices.NumberedPrompt
    let onSubmit: (String) -> Void

    var body: some View {
        let choices = prompt.options.map { ChatOptionModel(id: $0.id, label: $0.label) }
        let question = ChatQuestionModel(id: id, question: prompt.title, options: choices,
                                         selection: prompt.multiSelect ? "multiple" : "single")
        ChatInteractionDockView(interaction: .question(.init(
            id: id, source: .init(agent: "assistant", transport: "transcript"), title: prompt.title, questions: [question]
        )), onSubmit: { submission in
            let ids = Set(submission.optionIds)
            let answer = choices.map(\.id).filter(ids.contains).joined(separator: ", ")
            if !answer.isEmpty { onSubmit(answer) }
        })
    }
}

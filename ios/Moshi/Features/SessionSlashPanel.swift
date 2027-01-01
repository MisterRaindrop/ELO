import MoshiCore
import SwiftUI

/// One scroll surface keeps workflow completions and saved phrases reachable together.
struct SessionSlashPanel: View {
    let query: SlashQuery
    let agent: String
    let availableCommands: [AgentSlashCommand]
    let canCompact: Bool
    let onCommand: (SlashCommandCatalog.Command, Bool) -> Void
    let onSnippet: (PromptSnippet) -> Void
    let onManageSnippets: () -> Void
    @Environment(\.moshiPalette) private var palette
    @State private var contentHeight: CGFloat = 272

    var body: some View {
        let sections = SlashCommandCatalog(agent: agent, availableCommands: availableCommands).sections(matching: query)
        let snippets = query.chain.isEmpty
            ? PromptSnippetStore.matching(query: query.query, in: PromptSnippetStore.allSnippets()) : []
        if !sections.isEmpty || !snippets.isEmpty || query.query.isEmpty {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(sections) { section in
                        header(section.id.title, count: section.commands.count)
                        ForEach(section.commands) { item in commandRow(item) }
                    }
                    if query.chain.isEmpty {
                        HStack {
                            header("快捷短语", count: snippets.count)
                            Spacer()
                            Button("管理", action: onManageSnippets)
                                .font(.caption.weight(.medium)).foregroundStyle(palette.link)
                                .padding(.horizontal, 12).frame(minHeight: 36)
                        }
                        ForEach(snippets) { snippet in
                            Button { onSnippet(snippet) } label: {
                                label(snippet.trigger, detail: snippet.title, hint: nil)
                            }
                        }
                    }
                }
                .padding(.vertical, 4)
            }
            .id(query)
            .onScrollGeometryChange(for: CGFloat.self) { min(272, $0.contentSize.height) } action: { _, height in
                if height > 0 { contentHeight = height }
            }
            .frame(maxHeight: contentHeight)
            .scrollBounceBehavior(.basedOnSize)
            .buttonStyle(.plain)
            .background(palette.card, in: .rect(cornerRadius: 16))
            .clipShape(.rect(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(palette.line, lineWidth: 0.5))
            .accessibilityIdentifier("sessionChat.slashPanel")
        }
    }

    private func header(_ title: String, count: Int) -> some View {
        HStack(spacing: 5) {
            Text(title)
            Text("\(count)").monospacedDigit().padding(.horizontal, 5).background(palette.fill, in: Capsule())
        }
        .font(.caption2.weight(.semibold)).foregroundStyle(palette.secondary)
        .padding(.horizontal, 12).padding(.vertical, 7)
    }

    private func commandRow(_ item: SlashCommandCatalog.Command) -> some View {
        let compact = item.name == "compact"
        return HStack(spacing: 0) {
            Button { onCommand(item, false) } label: {
                label(item.name, detail: item.command.description, hint: item.command.inputHint)
            }
            .disabled(compact && !canCompact)
            .accessibilityIdentifier("sessionChat.command/\(item.name)")
            if compact {
                Button { onCommand(item, true) } label: {
                    Image(systemName: "pencil.line").font(.callout)
                        .foregroundStyle(palette.secondary).frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }.accessibilityLabel("填写压缩时要保留的重点")
            }
        }
    }

    private func label(_ name: String, detail: String?, hint: String?) -> some View {
        HStack(spacing: 8) {
            Text("/" + name).font(.subheadline.monospaced().weight(.semibold))
                .foregroundStyle(palette.ink).lineLimit(2).layoutPriority(1)
            if let hint { Text(hint).font(.caption2).foregroundStyle(palette.secondary) }
            Spacer(minLength: 0)
            if let detail { Text(detail).font(.caption).foregroundStyle(palette.secondary).lineLimit(2) }
        }
        .padding(.horizontal, 12).frame(minHeight: 44).contentShape(Rectangle())
    }
}

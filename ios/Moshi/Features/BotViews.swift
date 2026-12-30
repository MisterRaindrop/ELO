import SwiftUI
import MoshiCore
import UIKit

struct NewBotView: View {
    var onCreated: (Bot) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var responsibility = ""
    @State private var symbol = "sparkles"
    @State private var runHostID: String?
    @State private var hostIDs: Set<String> = []
    @State private var error: String?
    private let symbols = ["sparkles", "hammer", "magnifyingglass", "terminal", "leaf", "paperplane"]
    var body: some View {
        Form {
            Section("形象") {
                HStack {
                    ForEach(symbols, id: \.self) { item in
                        Button { symbol = item } label: {
                            Image(systemName: item).font(.title3).frame(maxWidth: .infinity).frame(height: 44)
                                .background(symbol == item ? Color.accentColor.opacity(0.12) : .clear, in: .rect(cornerRadius: 12))
                        }.buttonStyle(.plain).accessibilityLabel("形象 \(item)")
                    }
                }
            }
            Section("Bot 信息") {
                TextField("Bot 名称", text: $name).accessibilityIdentifier("botName")
                TextField("主要职责", text: $responsibility, axis: .vertical).lineLimit(3...6)
            }
            Section("执行主机") {
                Picker("默认主机", selection: $runHostID) {
                    Text("每次选择").tag(String?.none)
                    ForEach(store.snapshot.hosts) { host in Text(host.name).tag(Optional(host.id)) }
                }.accessibilityIdentifier("botRunHost")
            }
            Section { ForEach(store.snapshot.hosts) { host in
                Toggle(host.name, isOn: Binding(get: { hostIDs.contains(host.id) }, set: { enabled in if enabled { hostIDs.insert(host.id) } else { hostIDs.remove(host.id) } })).tint(.green)
            } } header: { Text("可见主机") } footer: { Text("选择 Bot 常用的主机，不选表示全部主机。默认主机用于之后创建会话。")} 
            if error != nil { Section { ErrorText(text: error) } }
        }.navigationTitle("新建 Bot").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("创建") {
                    do { onCreated(try store.createBot(name: name, symbol: symbol, responsibility: responsibility, runHostID: runHostID, hostIDs: Array(hostIDs))) }
                    catch { self.error = error.localizedDescription }
                }.accessibilityIdentifier("createBot") }
            }
    }
}

struct BotConversationView: View {
    let botID: String
    var body: some View { PreviewBotChat(botID: botID).id(botID) }
}

private struct PreviewBotChat: View {
    let botID: String
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var draft = ChatComposerDraft()
    @State private var error: String?
    @FocusState private var composerFocused: Bool
    @State private var scroll = BotScrollState()
    private var bot: Bot? { store.snapshot.bots.first { $0.id == botID } }
    var body: some View {
        let messages = store.snapshot.messages.filter { $0.botID == botID }
        ZStack {
            WorkspaceBackground()
            VStack(spacing: 0) {
                PreviewBotMessageCollectionView(messages: messages, botName: bot?.name ?? "助手", state: scroll)
                ErrorText(text: error)
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                let maxWidth = SessionTitleView.maxTitleWidth(containerWidth: HoldToTalkButton.screenSize.width, trailingButtonCount: 2)
                VStack(spacing: 1) {
                    Text(bot?.name ?? "助手")
                        .font(.headline)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Text(conversationSubtitle)
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .frame(minWidth: 0, maxWidth: maxWidth)
                .clipped()
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { composerFocused = true } label: { Image(systemName: "square.and.pencil") }
                    .accessibilityLabel("开始新消息")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button(store.isConversationPinned(botID) ? "取消置顶" : "置顶对话", systemImage: store.isConversationPinned(botID) ? "pin.slash" : "pin") {
                        store.toggleConversationPinned(botID)
                    }.accessibilityIdentifier("bot.pin")
                } label: { Image(systemName: "ellipsis.circle") }
                    .accessibilityLabel("对话设置")
                    .accessibilityIdentifier("bot.more")
            }
        }
        .safeAreaInset(edge: .bottom) {
            ChatDraftEditor(draft: draft) { text in
                VStack(alignment: .leading, spacing: 0) {
                    TextField("发送消息给 \(bot?.name ?? "助手")…", text: text, axis: .vertical)
                        .lineLimit(1...6).padding(.horizontal, 16).padding(.top, 13).padding(.bottom, 8)
                        .focused($composerFocused).accessibilityIdentifier("chatDraft")
                    HStack(alignment: .center) {
                        Menu {
                            Button("本地预览暂不支持附件", systemImage: "paperclip") {}
                                .disabled(true)
                        } label: {
                            Image(systemName: "plus").font(.title3.weight(.medium)).frame(width: 40, height: 40)
                        }
                        Spacer()
                        Button { sendPreviewMessage() } label: {
                            Image(systemName: "arrow.up").font(.headline)
                                .frame(width: 42, height: 42).background(palette.accent, in: Circle()).foregroundStyle(palette.onAccent)
                        }
                        .buttonStyle(.plain).disabled(!draft.hasContent)
                        .accessibilityLabel("保存预览消息")
                    }.padding(.horizontal, 8).padding(.bottom, 7)
                }
                .glassSurface(radius: 29).padding(.horizontal, 16).padding(.bottom, 8)
            }
        }
    }
    private var conversationSubtitle: String {
        let host = store.host(bot?.runHostID)?.name ?? "未指定主机"
        return "预览对话 · \(host)"
    }
    private func sendPreviewMessage() {
        do { try store.savePreviewMessage(draft.text, botID: botID); draft.text = ""; error = nil }
        catch { self.error = error.localizedDescription }
    }
}

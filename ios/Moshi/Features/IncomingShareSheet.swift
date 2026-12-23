import SwiftUI
import MoshiCore

/// Displays pending items shared from other iOS apps via `MoshiShareInboxStore`
/// and lets the user route them into a running session or Daily Chat.
struct IncomingShareSheet: View {
    let coordinator: NavigationCoordinator
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var payloads: [MoshiSharedPayload] = []
    @State private var statusMessage: String?

    private let inbox = MoshiShareInboxStore()

    var body: some View {
        NavigationStack {
            List {
                if let statusMessage {
                    Section {
                        Text(statusMessage).font(.footnote).foregroundStyle(palette.ok)
                            .listRowBackground(palette.card)
                    }
                }
                if payloads.isEmpty {
                    ContentUnavailableView(
                        "没有待处理的分享内容",
                        systemImage: "square.and.arrow.down",
                        description: Text("从 Safari、相册或其他应用通过系统「共享 → Moshi」发来的内容会出现在这里。")
                    )
                    .listRowBackground(palette.background)
                } else {
                    ForEach(payloads) { item in
                        Section {
                            VStack(alignment: .leading, spacing: 8) {
                                if let text = item.text, !text.isEmpty {
                                    Text(text).font(.subheadline).foregroundStyle(palette.ink).lineLimit(6)
                                }
                                if let url = item.url {
                                    Label(url.absoluteString, systemImage: "link")
                                        .font(.caption)
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(2)
                                }
                                if !item.filePaths.isEmpty {
                                    Label("\(item.filePaths.count) 个附件文件", systemImage: "paperclip")
                                        .font(.caption)
                                        .foregroundStyle(palette.secondary)
                                }
                                HStack(spacing: 8) {
                                    Button("复制到剪贴板") {
                                        UIPasteboard.general.string = formatted(item)
                                        consume(item.id)
                                        statusMessage = "已复制到剪贴板"
                                    }
                                    .buttonStyle(SecondaryCapsuleStyle())

                                    Button("发到 Chat") {
                                        UIPasteboard.general.string = formatted(item)
                                        consume(item.id)
                                        coordinator.push(.dailyChat(chatID: nil))
                                        dismiss()
                                    }
                                    .buttonStyle(PrimaryCapsuleStyle())
                                }
                                .padding(.top, 4)
                            }
                            .padding(.vertical, 4)
                            .listRowBackground(palette.card)
                        } header: {
                            ListHeader(title: item.sourceApp ?? "系统分享", detail: item.createdAt.formatted(date: .omitted, time: .shortened))
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle("收到的分享")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                if !payloads.isEmpty {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("清空", role: .destructive) {
                            try? inbox.clearAll()
                            payloads = []
                        }
                    }
                }
            }
            .onAppear { payloads = inbox.pending() }
        }
    }

    private func formatted(_ item: MoshiSharedPayload) -> String {
        [item.text, item.url?.absoluteString].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
    }

    private func consume(_ id: String) {
        try? inbox.consume(id: id)
        payloads = inbox.pending()
    }
}

/// Hardware-keyboard / iPad `⌘K` quick command & session switcher palette.
struct MoshiCommandPaletteSheet: View {
    let coordinator: NavigationCoordinator
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @FocusState private var searchFocused: Bool

    var body: some View {
        let topology = store.topology
        let sessions = topology.resolvedSessions(hostIDs: nil, query: query.trimmingCharacters(in: .whitespacesAndNewlines))
        NavigationStack {
            List {
                if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Section("快捷跳转") {
                        paletteAction("待处理看板", symbol: "square.grid.2x2") {
                            dismiss()
                            coordinator.openPendingBoard()
                        }
                        paletteAction("新建会话", symbol: "plus.circle") {
                            dismiss()
                            coordinator.openCreateWorkspace(.session)
                        }
                        paletteAction("Daily Chat", symbol: "bubble.left") {
                            dismiss()
                            coordinator.selectTab(.chat)
                        }
                        paletteAction("用量与账号", symbol: "gauge.medium") {
                            dismiss()
                            coordinator.systemPath = [.usage]
                            coordinator.selectTab(.system)
                        }
                    }
                }

                Section("会话 (\(sessions.count))") {
                    ForEach(sessions.prefix(15)) { item in
                        Button {
                            dismiss()
                            coordinator.openSession(item, topology: topology)
                        } label: {
                            SessionListRow(item: item, subtitle: item.detailLine(includeHost: true))
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(palette.background)
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle("快速命令")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "搜索会话、主机或命令…")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
        }
    }

    private func paletteAction(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                RowGlyph(symbol: symbol)
                Text(title).font(.body).foregroundStyle(palette.ink)
            }
        }
        .buttonStyle(.plain)
        .listRowBackground(palette.background)
    }
}

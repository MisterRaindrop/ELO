import SwiftUI
import MoshiCore

struct RemoteOrderView: View {
    var hostID: String? = nil
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var saving = false
    @State private var error: String?
    private struct Item: Identifiable { var id: String; var title: String }
    private var items: [Item] {
        if let hostID {
            return store.snapshot.sessions.filter { $0.hostID == hostID && $0.id.hasPrefix("manual:") }.map { Item(id: $0.id, title: $0.name) }
        }
        return store.snapshot.hosts.map { Item(id: $0.id, title: $0.name) }
    }
    var body: some View {
        List {
            Section {
                ForEach(items) { item in
                    Label(item.title, systemImage: hostID == nil ? "laptopcomputer" : "terminal")
                        .frame(minHeight: 36).contentShape(Rectangle())
                        .accessibilityIdentifier("order.\(item.id)")
                        .contextMenu {
                            Button("上移", systemImage: "arrow.up") { shift(item.id, by: -1) }.disabled(saving || items.first?.id == item.id)
                            Button("下移", systemImage: "arrow.down") { shift(item.id, by: 1) }.disabled(saving || items.last?.id == item.id)
                        }
                }.onMove { positions, destination in
                    guard let source = positions.first else { return }
                    move(source, to: destination > source ? destination - 1 : destination)
                }.moveDisabled(saving)
            } footer: { Text(hostID == nil ? "点编辑拖动排序，或长按主机上下移动。顺序同步到 Mac。" : "点编辑拖动或长按上下移动。仅调整手动连接的顺序，不改变远端 tmux 会话。") }
            if items.isEmpty { ContentUnavailableView("暂无可排序项目", systemImage: "list.bullet") }
            if let error { ErrorText(text: error) }
        }.navigationTitle(hostID == nil ? "主机排序" : "会话排序").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { EditButton().disabled(saving) }
                if hostID == nil { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.accessibilityIdentifier("hostOrderDone") } }
            }
    }
    private func shift(_ id: String, by offset: Int) {
        guard let source = items.firstIndex(where: { $0.id == id }) else { return }
        move(source, to: source + offset)
    }
    private func move(_ source: Int, to destination: Int) {
        var list = items
        guard !saving, list.indices.contains(source), list.indices.contains(destination), source != destination else { return }
        let moving = list.remove(at: source)
        let before = destination < list.count ? list[destination].id : nil
        var input: [String: JSONValue] = [hostID == nil ? "hostId" : "sessionId": .string(moving.id)]
        if let before { input[hostID == nil ? "beforeHostId" : "beforeSessionId"] = .string(before) }
        saving = true; error = nil
        Task { defer { saving = false }; do { try await store.command(hostID == nil ? "host:move" : "session:move", input: .object(input)) } catch { self.error = error.localizedDescription } }
    }
}

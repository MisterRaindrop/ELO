import SwiftUI
import MoshiCore

/// Mobile view to inspect and toggle MCP Servers configured on the paired Mac (Claude / Codex / Project).
struct MCPServersView: View {
    var projectPath: String? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    @State private var servers: [RemoteMCPServer] = []
    @State private var loading = false
    @State private var togglingID: String?
    @State private var error: String?
    @State private var notice: String?

    var body: some View {
        List {
            if let notice {
                Label(notice, systemImage: "checkmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(.green)
                    .listRowBackground(palette.background)
            }
            if let error {
                ErrorText(text: error)
                    .listRowBackground(palette.background)
            }

            if loading && servers.isEmpty {
                HStack {
                    Spacer()
                    ProgressView()
                    Spacer()
                }
                .listRowBackground(palette.background)
            } else if servers.isEmpty {
                ContentUnavailableView(
                    "未检测到 MCP Server",
                    systemImage: "puzzlepiece.extension",
                    description: Text("请确认已连接 Mac 端 ELO，且 Claude / Codex / 项目目录中配置了 MCP。")
                )
                .listRowBackground(palette.background)
            } else {
                let grouped = Dictionary(grouping: servers, by: \.source)
                ForEach(grouped.keys.sorted(), id: \.self) { source in
                    Section {
                        ForEach(grouped[source] ?? []) { server in
                            HStack(spacing: 12) {
                                Circle()
                                    .fill(server.enabled ? Color.green : palette.faint)
                                    .frame(width: 8, height: 8)
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(server.name)
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(palette.ink)
                                        Text(server.transport.uppercased())
                                            .font(.caption2.monospaced())
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1)
                                            .background(palette.fill, in: Capsule())
                                            .foregroundStyle(palette.secondary)
                                    }
                                    Text(server.commandOrUrl)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(2)
                                }
                                Spacer()
                                if togglingID == server.id {
                                    ProgressView().controlSize(.small)
                                } else if projectPath != nil && server.source != "codex"
                                    && store.capabilities.contains("remote-mcp:toggle") {
                                    Toggle("", isOn: Binding(
                                        get: { server.enabled },
                                        set: { next in Task { await toggle(server, enabled: next) } }
                                    ))
                                    .labelsHidden()
                                    .tint(palette.ok)
                                }
                            }
                            .padding(.vertical, 2)
                            .listRowBackground(palette.background)
                        }
                    } header: {
                        ListHeader(title: sourceTitle(source))
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .navigationTitle("MCP 服务")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await load() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(loading)
            }
        }
        .refreshable { await load() }
        .task { await load() }
    }

    private func sourceTitle(_ source: String) -> String {
        switch source.lowercased() {
        case "claude": return "Claude 配置"
        case "codex": return "Codex 配置"
        case "project": return "当前项目 (.mcp.json)"
        default: return source.uppercased()
        }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            servers = try await RemoteWorkspaceToolsClient.listMCPServers(store: store, projectPath: projectPath)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func toggle(_ server: RemoteMCPServer, enabled: Bool) async {
        guard togglingID == nil else { return }
        togglingID = server.id
        error = nil
        notice = nil
        defer { togglingID = nil }
        do {
            _ = try await RemoteWorkspaceToolsClient.toggleMCPServer(
                store: store,
                server: server,
                projectPath: projectPath,
                enabled: enabled
            )
            MoshiHaptics.play(.selection)
            notice = "\(server.name) 已\(enabled ? "启用" : "停用")"
            await load()
        } catch {
            MoshiHaptics.play(.errorOrAbort)
            self.error = error.localizedDescription
        }
    }
}

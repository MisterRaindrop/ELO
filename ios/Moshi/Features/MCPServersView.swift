import SwiftUI
import MoshiCore

/// Mobile view to inspect and toggle MCP Servers configured on the paired Mac (Claude / Codex / Project).
struct MCPServersView: View {
    var projectPath: String? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var servers: [RemoteMCPServer] = []
    @State private var loading = false
    @State private var togglingID: String?
    @State private var error: String?
    @State private var notice: String?

    var body: some View {
        List {
            if let notice {
                Section {
                    HStack(spacing: 10) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(EloTypography.settingsRow)
                            .accessibilityHidden(true)
                        Text(notice)
                            .font(EloTypography.settingsValue.weight(.medium))
                        Spacer(minLength: 8)
                    }
                    .foregroundStyle(palette.ok)
                    .listRowBackground(palette.okBackground)
                }
            }
            if let error {
                Section {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(EloTypography.settingsRow)
                            .accessibilityHidden(true)
                        Text(error)
                            .font(EloTypography.settingsValue)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(palette.bad)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("错误：\(error)")
                    .listRowBackground(palette.badBackground)
                }
            }

            if loading && servers.isEmpty {
                Section {
                    ProgressView()
                        .controlSize(.small)
                        .tint(palette.secondary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .listRowBackground(palette.settingsCard)
                }
            } else if servers.isEmpty {
                Section {
                    emptyState
                        .listRowBackground(palette.settingsCard)
                }
            } else {
                let grouped = Dictionary(grouping: servers, by: \.source)
                ForEach(grouped.keys.sorted(), id: \.self) { source in
                    Section {
                        ForEach(grouped[source] ?? []) { server in
                            serverRow(server)
                                .listRowBackground(palette.settingsCard)
                        }
                    } header: {
                        EloSettingsSectionHeader(sourceTitle(source))
                    }
                }
            }
        }
        .eloSettingsListChrome()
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

    // MARK: - Rows

    private func serverRow(_ server: RemoteMCPServer) -> some View {
        HStack(spacing: 11) {
            Circle()
                .fill(server.enabled ? palette.dotOk : palette.dotOff)
                .frame(width: 7, height: 7)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(server.name)
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                    Text(server.transport.uppercased())
                        .font(EloTypography.settingsBadge)
                        .foregroundStyle(palette.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(palette.fill, in: Capsule())
                        .fixedSize()
                }
                Text(server.commandOrUrl)
                    .font(EloTypography.settingsMono)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if togglingID == server.id {
                ProgressView().controlSize(.small).tint(palette.secondary)
            } else if projectPath != nil && server.source != "codex"
                && store.capabilities.contains("remote-mcp:toggle") {
                Toggle("", isOn: Binding(
                    get: { server.enabled },
                    set: { next in Task { await toggle(server, enabled: next) } }
                ))
                .labelsHidden()
                .tint(palette.switchOn)
            } else {
                // Read-only rows: spell the state out, since the dot alone is easy to miss.
                Text(server.enabled ? lang.t("Enabled", zh: "已启用") : lang.t("Disabled", zh: "已停用"))
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.secondary)
                    .fixedSize()
            }
        }
        .padding(.vertical, 3)
    }

    private var emptyState: some View {
        VStack(spacing: 8) {
            Image(systemName: "puzzlepiece.extension")
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(palette.secondary)
                .padding(.bottom, 2)
                .accessibilityHidden(true)
            Text("未检测到 MCP Server")
                .font(EloTypography.settingsTitle)
                .tracking(EloTypography.settingsTitleTracking)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.center)
            Text("请确认已连接 Mac 端 ELO，且 Claude / Codex / 项目目录中配置了 MCP。")
                .font(EloTypography.settingsValue)
                .foregroundStyle(palette.secondary)
                .multilineTextAlignment(.center)
                .lineSpacing(1.5)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 22)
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

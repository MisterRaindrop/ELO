import SwiftUI
import MoshiCore

/// Settings categories link to the pages that own their controls.
@MainActor
struct MinimalSettingsView: View {
    @Binding var path: [SystemRoute]
    let coordinator: NavigationCoordinator?
    let onClose: (() -> Void)?

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss

    @State private var searchQuery = ""
    @FocusState private var isSearchFocused: Bool

    init(
        path: Binding<[SystemRoute]>,
        coordinator: NavigationCoordinator? = nil,
        quotaSummaryPercent _: String? = nil,
        onClose: (() -> Void)? = nil
    ) {
        self._path = path
        self.coordinator = coordinator
        self.onClose = onClose
    }

    var body: some View {
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let sections = MinimalSettingsCatalog.buildSections(
            store: store,
            hasCoordinator: coordinator != nil,
            lang: lang,
            query: query
        )

        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                topBar

                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        searchPill
                            .padding(.top, 4)
                            .padding(.bottom, 12)

                        if sections.isEmpty {
                            emptySearchState
                        } else {
                            if !query.isEmpty {
                                Text(lang.t("Matching settings categories", zh: "命中二级设置所属分类（点击进入）"))
                                    .font(EloTypography.settingsSubtitle)
                                    .foregroundStyle(palette.secondary)
                                    .padding(.horizontal, 12)
                                    .padding(.bottom, 10)
                            }

                            ForEach(sections) { section in
                                settingsSectionView(section)
                                    .padding(.bottom, 14)
                            }
                        }
                    }
                    .padding(.top, 6)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 28)
                }
                .scrollIndicators(.hidden)
                .scrollDismissesKeyboard(.interactively)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(palette.bgSoft.ignoresSafeArea(edges: .bottom))
            }
            .background(palette.bgSoft.ignoresSafeArea())
            .navigationTitle(lang.t("Settings", zh: "设置"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: SystemRoute.self, destination: destination)
        }
    }

    // MARK: - Top Navigation Bar

    private var topBar: some View {
        EloTopNavBar(showBorder: true, background: nil) {
            Button {
                handleClose()
            } label: {
                HStack(spacing: 1) {
                    EloLineIcon(kind: .back, size: 16.5, lineWidth: 2.05)
                    Text(lang.t("Back", zh: "返回"))
                        .font(EloTypography.settingsButton)
                        .tracking(EloTypography.settingsRowTracking)
                }
                .foregroundStyle(palette.ink)
                .padding(.leading, 2)
                .padding(.trailing, 6)
                .frame(height: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(SettingsBackLabelButtonStyle())
            .accessibilityLabel(lang.t("Back", zh: "返回"))
            .accessibilityIdentifier("settings.back")
        } center: {
            EloNavTitle(title: lang.t("Settings", zh: "设置"))
        }
        .background(palette.background.ignoresSafeArea(edges: .top))
    }

    private func handleClose() {
        isSearchFocused = false
        if let onClose {
            onClose()
        } else {
            dismiss()
        }
    }

    // MARK: - Search Pill

    private var searchPill: some View {
        HStack(spacing: 7) {
            EloLineIcon(kind: .search, size: 15, lineWidth: 1.9)
                .foregroundStyle(palette.secondary)

            TextField(
                "",
                text: $searchQuery,
                prompt: Text(lang.t("Search settings…", zh: "搜索设置…"))
                    .foregroundStyle(palette.muted)
            )
            .font(EloTypography.settingsBody)
            .foregroundStyle(palette.ink)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled(true)
            .submitLabel(.search)
            .focused($isSearchFocused)
            .accessibilityIdentifier("settings.search")

            if !searchQuery.isEmpty {
                Button {
                    searchQuery = ""
                } label: {
                    ZStack {
                        Circle()
                            .fill(palette.muted)
                            .frame(width: 17, height: 17)
                        EloLineIcon(kind: .close, size: 8.5, lineWidth: 2.5)
                            .foregroundStyle(palette.background)
                    }
                    .frame(width: 26, height: 26)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Clear search", zh: "清除搜索"))
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, searchQuery.isEmpty ? 12 : 7)
        .frame(height: 36)
        .background(palette.fill, in: Capsule())
    }

    // MARK: - Inset Grouped Sections & Rows

    private func settingsSectionView(_ section: MinimalSettingsSectionModel) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if let title = section.title {
                Text(title)
                    .font(EloTypography.settingsSectionHeader)
                    .tracking(EloTypography.settingsSectionHeaderTracking)
                    .foregroundStyle(palette.secondary)
                    .padding(.horizontal, 12)
                    .padding(.top, 4)
                    .padding(.bottom, 6)
                    .accessibilityAddTraits(.isHeader)
            }

            VStack(spacing: 0) {
                ForEach(Array(section.items.enumerated()), id: \.element.id) { index, item in
                    settingsRow(item, isLast: index == section.items.count - 1)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .background(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(palette.settingsCard)
                    .shadow(color: cardShadowColor, radius: 2, x: 0, y: 0.5)
            )
        }
    }

    @ViewBuilder
    private func settingsRow(_ item: MinimalSettingsRowItem, isLast: Bool) -> some View {
        if case .route(let route) = item.action {
            Button {
                isSearchFocused = false
                path.append(route)
            } label: {
                HStack(spacing: 12) {
                    EloSettingsLineIcon(kind: item.icon, size: 17.5)
                    Text(item.label)
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                        .foregroundStyle(palette.muted)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(SettingsRowButtonStyle(highlight: palette.bgSoft))
            .modifier(SettingsAccessibilityIdentifier(id: item.accessibilityIdentifier))
            .overlay(alignment: .bottom) {
                if !isLast {
                    Rectangle()
                        .fill(palette.subtleLine)
                        .frame(height: 0.5)
                        .padding(.leading, 48)
                        .padding(.trailing, 14)
                }
            }
        }
    }

    // MARK: - Empty Search State

    private var emptySearchState: some View {
        VStack(spacing: 10) {
            EloLineIcon(kind: .search, size: 20, lineWidth: 1.7)
                .foregroundStyle(palette.muted)
            Text(lang.t("No matching settings", zh: "未找到相关设置项"))
                .font(EloTypography.settingsBody)
                .foregroundStyle(palette.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 72)
        .padding(.horizontal, 28)
    }

    private var cardShadowColor: Color {
        Color.black.opacity(palette.dark ? 0 : 0.04)
    }

    // MARK: - SystemRoute Destinations

    @ViewBuilder
    private func destination(_ route: SystemRoute) -> some View {
        Group {
            switch route {
            case .connection:
                SettingsConnectionsView(path: $path)
            case .addDevice:
                SettingsAddDeviceView()
            case .nodeDetail(let nodeID):
                SettingsNodeDetailView(nodeID: nodeID, path: $path)
            case .diagnostics:
                ConnectionDiagnosticsView(path: $path)
            case .nodeDiagnostics(let nodeID):
                SingleNodeDiagnosticsView(nodeID: nodeID)
            case .general:
                GeneralSettingsView()
            case .appearance:
                AppearanceSettingsView()
            case .sessionMode:
                MinimalSessionTerminalSettingsView()
            case .shortcuts:
                TerminalShortcutSettings()
            case .voice:
                VoiceSettingsView()
            case .notifications:
                SessionNotificationSettings()
            case .aiAgent:
                SettingsAIAgentHubView()
            case .agentDefaults:
                AgentDefaultsSettingsView()
            case .aiSettings:
                AISettingsView()
            case .usage:
                UsageAndAccountsView()
            case .botHub:
                SettingsBotHubView(coordinator: coordinator)
            case .botControl:
                BotControlSettingsView()
            case .automations:
                if let coordinator {
                    AutomationsListView(coordinator: coordinator)
                }
            case .knowledgeBase:
                KnowledgeBaseView()
            case .hosts:
                MinimalHostsManagementView(coordinator: coordinator)
            case .cloud:
                SettingsCloudView()
            case .gitHub:
                SettingsGitWorktreeHubView()
            case .gitDefaults:
                GitDefaultsSettingsView()
            case .worktreeCleanup:
                WorktreeCleanupView()
            case .mcpHub:
                SettingsMCPPluginsHubView()
            case .mcpServers:
                MCPServersView()
            case .pluginWorkers:
                PluginWorkersView()
            case .securityAndData:
                SecurityAndDataSettingsView()
            case .about:
                SettingsAboutHubView()
            case .storage:
                CacheRecoveryView()
            case .envDoctor:
                EnvironmentDoctorView()
            case .runtimeControls:
                RuntimeControlsSettingsView()
            case .workspaces:
                if let coordinator {
                    WorkspacesDirectoryView(onlyHostID: nil, coordinator: coordinator)
                }
            case .unlinkedSessions:
                if let coordinator {
                    UnlinkedSessionsListView(coordinator: coordinator)
                }
            }
        }
        .toolbar(.visible, for: .navigationBar)
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - Button Styles & Modifiers

private struct SettingsBackLabelButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.55 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct SettingsRowButtonStyle: ButtonStyle {
    let highlight: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? highlight : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct SettingsAccessibilityIdentifier: ViewModifier {
    let id: String?

    func body(content: Content) -> some View {
        if let id {
            content.accessibilityIdentifier(id)
        } else {
            content
        }
    }
}

// MARK: - SSH Servers

@MainActor
private struct MinimalHostsManagementView: View {
    var coordinator: NavigationCoordinator? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var addingHost = false

    /// Same card cadence as the root list: 14pt side padding, two-line rows land on 48pt.
    private static let rowInsets = EdgeInsets(top: 2, leading: 14, bottom: 2, trailing: 14)

    var body: some View {
        let hosts = store.snapshot.hosts.filter { $0.environmentKind != "cloud" }

        List {
            Section {
                ForEach(hosts) { host in
                    NavigationLink {
                        MinimalHostDestination(hostID: host.id, coordinator: coordinator)
                    } label: {
                        HStack(spacing: 12) {
                            // The dot shares the 22pt icon column, so every title in the card lines up.
                            Circle()
                                .fill(host.online ? palette.dotOk : palette.dotOff)
                                .frame(width: 7, height: 7)
                                .frame(width: 22, height: 22)
                                .accessibilityHidden(true)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(host.name)
                                    .font(EloTypography.settingsRow)
                                    .tracking(EloTypography.settingsRowTracking)
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Text(hostSubtitle(host))
                                    .font(EloTypography.settingsMono)
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 8)
                            rowChevron
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    // One chevron style per card: the drawn one, not the system indicator.
                    .navigationLinkIndicatorVisibility(.hidden)
                    .listRowInsets(Self.rowInsets)
                }

                Button {
                    addingHost = true
                } label: {
                    HStack(spacing: 12) {
                        EloLineIcon(kind: .plus, size: 16)
                            .foregroundStyle(palette.ink.opacity(0.78))
                            .frame(width: 22, height: 22)
                        Text(lang.t("Add Server", zh: "添加服务器"))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                        Spacer(minLength: 8)
                        rowChevron
                    }
                    .contentShape(Rectangle())
                }
                .listRowInsets(Self.rowInsets)
            } header: {
                EloSettingsSectionHeader(lang.t("Remote SSH / Mosh Servers", zh: "远端 SSH / Mosh 服务器"))
            }
            .listRowBackground(palette.settingsCard)
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("SSH Servers", zh: "SSH 服务器"))
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $addingHost) {
            NavigationStack {
                AddHostView { _ in
                    addingHost = false
                }
            }
        }
        .refreshable {
            await store.refreshRemote()
        }
    }

    private var rowChevron: some View {
        EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
            .foregroundStyle(palette.muted)
    }

    private func hostSubtitle(_ host: Host) -> String {
        let state = host.online ? lang.t("Online", zh: "在线") : lang.t("Offline", zh: "离线")
        let transport = host.preferredTransport == "mosh" ? "Mosh" : "SSH"
        let trimmedAddress = host.address.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedAddress.isEmpty {
            return "\(state) · \(transport)"
        }
        return "\(state) · \(transport) · \(trimmedAddress)"
    }
}

private struct MinimalHostDestination: View {
    let hostID: String
    var coordinator: NavigationCoordinator? = nil

    @Environment(WorkspaceStore.self) private var store
    @State private var sessionID: String?

    var body: some View {
        HostRouterView(hostID: hostID) { sessionID = $0.id }
            .toolbar(.visible, for: .navigationBar)
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(item: $sessionID) { id in
                SessionPagerView(
                    sessionID: id,
                    sessionIDs: store.snapshot.sessions.filter { $0.hostID == hostID }.map(\.id),
                    coordinator: coordinator
                )
            }
    }
}

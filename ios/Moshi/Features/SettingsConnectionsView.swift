import SwiftUI
import MoshiCore

struct SettingsConnectionsView: View {
    @Binding var path: [SystemRoute]
    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var injectedDiscovery: NodeDiscoveryCoordinator?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var inactiveMac: (id: String, online: Bool)?
    @State private var refreshing = false
    @State private var actionError: String?
    @State private var showingPicker = false
    @State private var selectedNode: PairedNode?
    @State private var confirmingDisconnect = false

    /// Same card cadence as the root list: 14pt side padding, two-line rows land on 48pt.
    private static let rowInsets = EdgeInsets(top: 2, leading: 14, bottom: 2, trailing: 14)
    /// Trailing action capsules (`切换` / `加入` / `刷新` / `解除`): 12pt Medium.
    private static let pillFont = Font.system(size: 12, weight: .medium)

    init(path: Binding<[SystemRoute]>) { self._path = path }

    private var discovery: NodeDiscoveryCoordinator { injectedDiscovery ?? .shared }

    private var nodes: [PairedNode] {
        if let catalog = discovery.catalog { return catalog.nodes }
        guard store.isRemote, let client = store.macClient, !client.isUplink else { return [] }
        return [PairedNode(mac: client.credentials)]
    }

    private var busy: Bool {
        refreshing || discovery.joiningMacSpace || discovery.switchingNodeID != nil || discovery.isUnpairing
    }

    var body: some View {
        List {
            if let error = actionError ?? discovery.lastSwitchError {
                Section {
                    // The warning mark sits in the icon column, so the message lines up with device names.
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.system(size: 13, weight: .medium))
                            .frame(width: 22)
                            .accessibilityHidden(true)
                        Text(error)
                            .font(EloTypography.settingsValue)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .foregroundStyle(palette.bad)
                    .padding(.vertical, 8)
                    .listRowInsets(Self.rowInsets)
                }
                .listRowBackground(palette.settingsCard)
            }

            devicesSection
            relaySection

            Section {
                Button { path.append(.diagnostics) } label: {
                    HStack(spacing: 12) {
                        EloSettingsLineIcon(kind: .pulse, size: 17.5)
                        Text(lang.t("Connection Diagnostics", zh: "连接诊断"))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                        Spacer(minLength: 8)
                        chevron
                    }
                    .contentShape(Rectangle())
                }
                .listRowInsets(Self.rowInsets)
            }
            .listRowBackground(palette.settingsCard)

            if !nodes.isEmpty {
                Section {
                    Button {
                        selectedNode = nil
                        showingPicker = true
                    } label: {
                        HStack(spacing: 8) {
                            Text(lang.t("Disconnect Device", zh: "解除设备连接"))
                                .font(EloTypography.settingsRow)
                                .tracking(EloTypography.settingsRowTracking)
                                .foregroundStyle(palette.bad)
                            Spacer(minLength: 8)
                            if discovery.isUnpairing { ProgressView().controlSize(.small) }
                            chevron
                        }
                        .contentShape(Rectangle())
                    }
                    .disabled(busy)
                    .listRowInsets(Self.rowInsets)
                }
                .listRowBackground(palette.settingsCard)
            }
        }
        .eloSettingsListChrome()
        .listSectionSpacing(14)
        .navigationTitle(lang.t("Connections & Devices", zh: "连接与设备"))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: store.isRestoringCache ? nil : store.connectionGeneration) {
            guard !store.isRestoringCache else { return }
            await discovery.reloadCatalog()
            await discovery.refreshMacSpaceStatus(store: store, force: true)
            await checkInactiveMac()
        }
        .refreshable { await refresh(includeWorkspace: true) }
        .sheet(isPresented: $showingPicker, onDismiss: {
            // Present only after the sheet's dismissal animation completes.
            confirmingDisconnect = selectedNode != nil
        }) {
            disconnectPicker
        }
        .alert(disconnectTitle, isPresented: $confirmingDisconnect, presenting: selectedNode) { node in
            Button(lang.t("Cancel", zh: "取消"), role: .cancel) { selectedNode = nil }
            Button(lang.t("Confirm Disconnect", zh: "确认解除"), role: .destructive) {
                selectedNode = nil
                Task { await disconnect(node) }
            }
        } message: { node in
            Text(disconnectMessage(for: node))
        }
    }

    private var devicesSection: some View {
        Section {
            if nodes.isEmpty {
                Text(lang.t("No paired devices yet", zh: "暂无已配对设备"))
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity)
                    .listRowInsets(Self.rowInsets)
            }
            ForEach(nodes) { node in
                deviceRow(node)
                    .listRowInsets(Self.rowInsets)
            }
            Button { path.append(.addDevice) } label: {
                // No explicit colour here: the label follows the list tint and dims while `busy` disables it.
                HStack(spacing: 12) {
                    EloLineIcon(kind: .plus, size: 16)
                        .opacity(0.78)
                        .frame(width: 22, height: 22)
                    Text(lang.t("Add Device", zh: "添加设备"))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                    Spacer(minLength: 8)
                    chevron
                }
                .contentShape(Rectangle())
            }
            .disabled(busy)
            .listRowInsets(Self.rowInsets)
        } header: {
            EloSettingsSectionHeader(lang.t("Devices", zh: "设备"))
        }
        .listRowBackground(palette.settingsCard)
    }

    private var chevron: some View {
        EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
            .foregroundStyle(palette.muted)
    }

    private func deviceRow(_ node: PairedNode) -> some View {
        let active = discovery.isNodeActive(node, in: store)
        let online = isOnline(node, active: active)
        return HStack(spacing: 6) {
            Button { path.append(.nodeDetail(nodeID: node.id)) } label: {
                deviceLabel(node, active: active, online: online)
            }
            .accessibilityIdentifier("nodeRow_\(node.id)")
            Spacer(minLength: 0)
            if discovery.switchingNodeID == node.id {
                ProgressView().controlSize(.small)
            } else if !active, online == true {
                pill(lang.t("Switch", zh: "切换")) {
                    actionError = nil
                    Task { await discovery.switchToNode(node, store: store, verifyFirst: true) }
                }
                .accessibilityLabel(lang.t("Switch to \(node.name)", zh: "切换到\(node.name)"))
            }
            chevron
        }
    }

    private func deviceLabel(_ node: PairedNode, active: Bool, online: Bool?) -> some View {
        let icon: EloLineIconKind = switch node.endpoint {
        case .mac: .laptop
        case .uplink: .server
        }
        return HStack(spacing: 12) {
            EloLineIcon(kind: icon, size: 17.5, lineWidth: 1.65)
                .foregroundStyle(palette.ink.opacity(0.78))
                .frame(width: 22, height: 22)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(node.name)
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                    if active {
                        Text(lang.t("Current", zh: "当前"))
                            .font(EloTypography.settingsBadge)
                            .foregroundStyle(palette.dotOk)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(palette.dotOk.opacity(0.12), in: Capsule())
                            .fixedSize()
                    }
                }
                HStack(spacing: 5) {
                    Circle()
                        .fill(online == true ? palette.dotOk : palette.dotOff)
                        .frame(width: 6, height: 6)
                        .accessibilityHidden(true)
                    Text(status(for: node, active: active, online: online))
                        .font(EloTypography.settingsSubtitle)
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                }
            }
            .lineLimit(1)
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
    }

    private func isOnline(_ node: PairedNode, active: Bool) -> Bool? {
        if active, store.connectionError != nil { return false }
        if let online = discovery.isNodeOnline(node, in: store) { return online }
        if active { return store.lastSyncedAt == nil ? nil : true }
        return inactiveMac?.id == node.id ? inactiveMac?.online : nil
    }

    private func status(for node: PairedNode, active: Bool, online: Bool?) -> String {
        guard let online else {
            if case .uplink = node.endpoint { return lang.t("Awaiting discovery", zh: "待发现") }
            return lang.t("Checking…", zh: "检测中…")
        }
        guard online else { return lang.t("Offline", zh: "离线") }
        let relay = lang.t("Relay", zh: "中继")
        let lan = lang.t("LAN", zh: "局域网")
        guard case .mac(let mac) = node.endpoint else { return relay }
        let route: String
        switch active ? store.activeRoute.kind : (mac.relay == nil ? .direct : .relay) {
        case .lan: route = lan
        case .tailscale: route = "Tailscale"
        case .relay: route = relay
        case .direct:
            switch MacConnectionRoute.activeRouteLabel(for: mac.baseURL, language: lang) {
            case "LAN": route = lan
            case "Tailscale": route = "Tailscale"
            default: route = lang.t("Direct", zh: "直连")
            }
        }
        if active, let latency = store.activeRoute.latencyMs { return "\(route) · \(latency) ms" }
        return route
    }

    // Relay presence covers uplinks only. Check the paired Mac without switching workspaces.
    private func checkInactiveMac() async {
        guard let catalog = discovery.catalog, let mac = catalog.macNode,
              !discovery.isNodeActive(mac, in: store),
              let client = try? catalog.makeClient(for: mac.id, requestTimeout: 3) else {
            inactiveMac = nil
            return
        }
        let generation = store.connectionGeneration
        let online = (try? await client.protocolCompatibility()) != nil
        guard !Task.isCancelled, store.connectionGeneration == generation, discovery.catalog?.macNode?.id == mac.id else { return }
        inactiveMac = (mac.id, online)
    }

    @ViewBuilder private var relaySection: some View {
        if discovery.canOneTapJoinMacSpace || discovery.catalog?.account != nil || discovery.macSpaceStatus?.configured == true {
            Section {
                Group {
                    if discovery.canOneTapJoinMacSpace, let macSpace = discovery.macSpaceStatus {
                        HStack(spacing: 8) {
                            spaceLabel(macSpace.spaceId ?? "Relay Space", subtitle: lang.t(
                                macSpace.hostCount == 1 ? "1 device found" : "\(macSpace.hostCount) devices found",
                                zh: "发现 \(macSpace.hostCount) 台设备"
                            ))
                            Spacer(minLength: 8)
                            if discovery.joiningMacSpace {
                                ProgressView().controlSize(.small)
                            } else {
                                pill(lang.t("Join", zh: "加入"), prominent: true) {
                                    actionError = nil
                                    Task { await discovery.joinMacSpace(store: store) }
                                }
                            }
                        }
                        // Holds the row at 48pt while the capsule swaps for a spinner.
                        .frame(minHeight: 44)
                    } else if let account = discovery.catalog?.account {
                        HStack(spacing: 8) {
                            spaceLabel(account.spaceID, subtitle: discovery.discovery.connected
                                ? lang.t("Joined · Live discovery", zh: "已加入 · 实时发现")
                                : lang.t("Joined · Reconnecting", zh: "已加入 · 重连中"))
                            Spacer(minLength: 8)
                            if refreshing {
                                ProgressView().controlSize(.small)
                            } else {
                                pill(lang.t("Refresh", zh: "刷新")) {
                                    Task { await refresh(includeWorkspace: false) }
                                }
                                .accessibilityIdentifier("refreshSpaceRoster")
                            }
                        }
                        .frame(minHeight: 44)
                    } else if let macSpace = discovery.macSpaceStatus, macSpace.configured {
                        Text(macSpace.anchored
                             ? lang.t("Join from the primary Mac.", zh: "请在主控 Mac 上添加此设备")
                             : lang.t("Initialize Relay Space on your desktop.", zh: "请先在桌面端初始化中继空间"))
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }
                .listRowInsets(Self.rowInsets)
            } header: {
                EloSettingsSectionHeader(lang.t("Relay Space", zh: "中继空间"))
            }
            .listRowBackground(palette.settingsCard)
        }
    }

    private func spaceLabel(_ title: String, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
            Text(subtitle)
                .font(EloTypography.settingsSubtitle)
                .monospacedDigit()
                .foregroundStyle(palette.secondary)
        }
        .lineLimit(1)
    }

    /// One capsule geometry for every trailing action on this page and its sheet.
    private func pillLabel(_ title: String, foreground: Color, background: Color) -> some View {
        Text(title)
            .font(Self.pillFont)
            .foregroundStyle(foreground)
            .padding(.horizontal, 11)
            .frame(height: 26)
            .background(background, in: Capsule())
    }

    private func pill(_ title: String, prominent: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            pillLabel(title,
                      foreground: prominent ? palette.invertedFg : palette.ink,
                      background: prominent ? palette.invertedBg : palette.fill)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .disabled(busy)
    }

    private func refresh(includeWorkspace: Bool) async {
        guard !busy else { return }
        refreshing = true
        defer { refreshing = false }
        actionError = nil
        discovery.clearErrors()
        await discovery.reloadCatalog()
        if discovery.hasSpaceAccount { await discovery.refreshRosterAndPresence(store: store) }
        if includeWorkspace {
            await store.refreshRemote()
            await discovery.refreshMacSpaceStatus(store: store, force: true)
            await checkInactiveMac()
        }
    }

    private var disconnectPicker: some View {
        NavigationStack {
            List(nodes) { node in
                let active = discovery.isNodeActive(node, in: store)
                Button {
                    selectedNode = node
                    showingPicker = false
                } label: {
                    HStack(spacing: 8) {
                        deviceLabel(node, active: active, online: isOnline(node, active: active))
                        Spacer(minLength: 8)
                        // The row is the button; the capsule only names the action, in the page's pill geometry.
                        pillLabel(lang.t("Disconnect", zh: "解除"), foreground: palette.bad, background: palette.fill)
                            .fixedSize()
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(busy)
                .listRowInsets(Self.rowInsets)
                .listRowBackground(palette.settingsCard)
            }
            .eloSettingsListChrome()
            .navigationTitle(lang.t("Choose a Device to Disconnect", zh: "选择要解除连接的设备"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { showingPicker = false } label: {
                        Text(lang.t("Cancel", zh: "取消"))
                            .font(EloTypography.settingsButton)
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private var disconnectTitle: String {
        guard let node = selectedNode else { return "" }
        return lang.t("Disconnect from “\(node.name)”?", zh: "解除与「\(node.name)」的连接？")
    }

    private func disconnectMessage(for node: PairedNode) -> String {
        switch node.endpoint {
        case .mac:
            lang.t("Only the pairing saved on this iPhone will be removed. Hosts, tasks, and sessions on this Mac will keep running.",
                   zh: "仅移除这台 iPhone 上保存的 Mac 配对授权。Mac 上的主机、任务和会话不受影响。")
        case .uplink:
            lang.t("Leaving the Relay Space removes its key and all its device listings from this iPhone. Remote Linux hosts, tasks, and sessions will keep running.",
                   zh: "这台 iPhone 将退出整个中继空间，清除本机保存的空间密钥和该空间的全部设备记录。远端 Linux 主机、任务和会话不受影响。")
        }
    }

    private func disconnect(_ node: PairedNode) async {
        actionError = nil
        do {
            try await discovery.unpairNode(node, store: store)
        } catch UplinkSpaceError.unknownNode, UplinkSpaceError.differentSpace {
            actionError = lang.t("Pairing details changed. Select the device again.", zh: "配对信息已变更，请重新选择设备。")
        } catch {
            actionError = error.localizedDescription
        }
    }
}

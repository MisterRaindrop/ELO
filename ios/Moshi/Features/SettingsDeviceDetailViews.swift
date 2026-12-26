import AVFoundation
import MoshiCore
import SwiftUI
import UIKit
import VisionKit

struct SettingsNodeDetailView: View {
    let nodeID: String
    @Binding var path: [SystemRoute]

    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var injectedDiscovery: NodeDiscoveryCoordinator?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private enum Action { case switchNode, sync, probe, unpair }
    @State private var action: Action?
    @State private var loaded = false
    @State private var confirmingUnpair = false
    @State private var feedback: String?
    @State private var errorMessage: String?

    init(nodeID: String, path: Binding<[SystemRoute]>) {
        self.nodeID = nodeID
        self._path = path
    }

    private var discovery: NodeDiscoveryCoordinator { injectedDiscovery ?? .shared }

    private var node: PairedNode? {
        if let paired = discovery.catalog?.nodes.first(where: { $0.id == nodeID }) { return paired }
        guard let client = store.macClient, !client.isUplink else { return nil }
        let mac = PairedNode(mac: client.credentials)
        return mac.id == nodeID ? mac : nil
    }

    var body: some View {
        List {
            if let node {
                let active = discovery.isNodeActive(node, in: store)
                Group {
                    Section { statusCard(node, active: active) }
                    connectionMethod(node)
                    statusRows(node, active: active)
                    Section {
                        Button {
                            path.append(.nodeDiagnostics(nodeID: nodeID))
                        } label: {
                            HStack(spacing: 12) {
                                EloSettingsLineIcon(kind: .pulse)
                                Text(lang.t("View Device Diagnostics", zh: "查看此设备链路诊断"))
                                    .font(EloTypography.settingsRow)
                                    .tracking(EloTypography.settingsRowTracking)
                                Spacer(minLength: 8)
                                chevron
                            }
                        }
                        .accessibilityIdentifier("nodeDiagnostics")
                    }
                    unpairSection(node)
                }
                .listRowBackground(palette.settingsCard)
                .disabled(action != nil || discovery.switchingNodeID != nil || discovery.joiningMacSpace)
            }
        }
        .eloSettingsListChrome()
        .listSectionSpacing(14)
        .foregroundStyle(palette.ink, palette.secondary)
        .navigationTitle(lang.t("Device Details", zh: "设备详情"))
        .navigationBarTitleDisplayMode(.inline)
        .overlay {
            if node == nil {
                if !loaded || action == .unpair {
                    ProgressView()
                } else {
                    // Compact empty state on the Settings scale instead of the 22pt system one.
                    VStack(spacing: 8) {
                        EloSettingsLineIcon(kind: .link, size: 22, tint: palette.muted)
                        Text(lang.t("Device Removed", zh: "设备已移除"))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.secondary)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .task(id: nodeID) {
            await discovery.reloadCatalog()
            loaded = true
        }
        .task(id: feedback) {
            guard feedback != nil else { return }
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            feedback = nil
        }
    }

    private func statusCard(_ node: PairedNode, active: Bool) -> some View {
        let icon: EloLineIconKind
        let endpoint: URL?
        let canSwitch: Bool
        switch node.endpoint {
        case .mac(let mac):
            icon = .laptop
            endpoint = mac.relay?.relayURL ?? mac.baseURL
            // An inactive Mac has no relay presence record. Verify it before switching.
            canSwitch = discovery.isNodeOnline(node, in: store) != false
        case .uplink:
            icon = .server
            endpoint = discovery.catalog?.account?.relayURL
            canSwitch = discovery.discoveredHost(for: node)?.isCoreReadyOnline == true
        }
        let syncing = action == .sync || (active && store.isRefreshing)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 11) {
                EloLineIcon(kind: icon, size: 20, lineWidth: 1.7)
                    .frame(width: 38, height: 38)
                    .background(palette.fill, in: Circle())
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(node.name)
                            .font(EloTypography.settingsTitle)
                            .tracking(EloTypography.settingsTitleTracking)
                            .foregroundStyle(palette.ink)
                        if active {
                            // Same pill as the device list one level up, so the two screens pair.
                            Text(lang.t("Current", zh: "当前"))
                                .font(EloTypography.settingsBadge)
                                .foregroundStyle(palette.dotOk)
                                .padding(.horizontal, 7).padding(.vertical, 2)
                                .background(palette.dotOk.opacity(0.12), in: Capsule())
                                .fixedSize()
                        }
                    }
                    if let endpoint {
                        Text(endpoint.absoluteString)
                            .font(EloTypography.settingsMono)
                            .foregroundStyle(palette.secondary)
                            .textSelection(.enabled)
                    }
                }
            }
            HStack(spacing: 8) {
                if !active && canSwitch {
                    Button {
                        Task { await perform(.switchNode, for: node) }
                    } label: {
                        Text(action == .switchNode ? lang.t("Switching…", zh: "正在切换…") : lang.t("Switch to Device", zh: "切换至此设备"))
                    }
                    .buttonStyle(SettingsCardCapsuleStyle(prominent: true))
                }
                Button {
                    Task { await perform(.sync, for: node) }
                } label: {
                    Text(syncing ? lang.t("Syncing…", zh: "正在同步…") : lang.t("Sync Now", zh: "立即同步"))
                }
                .buttonStyle(SettingsCardCapsuleStyle())
                .disabled(syncing)
            }
            if let errorMessage {
                Text(errorMessage)
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.bad)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 3)
    }

    private var chevron: some View {
        EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
            .foregroundStyle(palette.muted)
    }

    private func connectionMethod(_ node: PairedNode) -> some View {
        Section {
            Picker(selection: Binding(
                get: { store.preferences.resolvedConnectionPath(forNodeID: nodeID) },
                set: { setRoute($0, for: node) }
            )) {
                Text(lang.t("Smart Auto", zh: "智能切换")).tag("Auto")
                Text(lang.t("LAN Only", zh: "仅局域网")).tag("LAN")
                Text(lang.t("Tailscale Only", zh: "仅 Tailscale")).tag("Tailscale")
                Text(lang.t("Force Relay", zh: "强制中继")).tag("Relay")
            } label: {
                Text(lang.t("Connection Path", zh: "连接路径"))
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
            }
            .pickerStyle(.menu)
            // The menu value inherits this: one step below the 14pt row title.
            .font(EloTypography.settingsValue)
            .accessibilityIdentifier("macConnectionPath")
            Button {
                Task { await perform(.probe, for: node) }
            } label: {
                HStack(spacing: 8) {
                    Text(lang.t("Probe Optimal Route", zh: "探测最优信号"))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                    Spacer(minLength: 8)
                    if action == .probe {
                        ProgressView().controlSize(.small)
                    } else if let feedback {
                        Text(feedback)
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(palette.secondary)
                    } else {
                        chevron
                    }
                }
            }
            .accessibilityIdentifier("probeNodeRoute")
        } header: {
            EloSettingsSectionHeader(lang.t("Connection Method", zh: "连接方式"))
        }
    }

    private func setRoute(_ next: String, for node: PairedNode) {
        store.preferences.setConnectionPath(next, forNodeID: nodeID)
        guard discovery.isNodeActive(node, in: store) else {
            // The setter removes "Auto". Preserve an explicit choice over another node's global route.
            if next == "Auto", store.preferences.resolvedConnectionPath(forNodeID: nodeID) != next {
                var paths = store.preferences.preferredConnectionPathsByNodeID ?? [:]
                paths[nodeID] = next
                store.preferences.preferredConnectionPathsByNodeID = paths
            }
            return
        }
        store.preferences.preferredConnectionPath = next == "Auto" ? nil : next
        Task {
            guard discovery.isNodeActive(node, in: store),
                  store.preferences.resolvedConnectionPath(forNodeID: nodeID) == next else { return }
            await store.macClient?.setPreferredRoute(PreferredConnectionRoute(preferenceString: next))
        }
    }

    private func statusRows(_ node: PairedNode, active: Bool) -> some View {
        Section {
            statusRow(lang.t("Current Route", zh: "当前链路")) {
                Text(active ? store.activeRoute.shortLabel(in: lang) : inactiveRoute(node))
            }
            if active {
                statusRow(lang.t("Sync Channel", zh: "同步通道")) {
                    Text(store.isEventStreamConnected
                         ? lang.t("Live Push", zh: "实时推送") : lang.t("Polling", zh: "定时轮询"))
                }
                if let date = store.lastSyncedAt {
                    statusRow(lang.t("Last Synced", zh: "上次同步")) {
                        Text(date, style: .relative).monospacedDigit()
                    }
                }
            }
            statusRow(lang.t("Node Type", zh: "节点类型")) {
                switch node.endpoint {
                case .mac: Text(lang.t("Desktop Hub", zh: "桌面 Hub"))
                case .uplink: Text("Linux Uplink")
                }
            }
        } header: {
            EloSettingsSectionHeader(lang.t("Status", zh: "状态"))
        }
    }

    /// One status line: 14pt row title on the left, 13pt muted value on the right.
    private func statusRow(_ title: String, @ViewBuilder value: () -> some View) -> some View {
        LabeledContent {
            value()
                .font(EloTypography.settingsValue)
                .foregroundStyle(palette.secondary)
                .multilineTextAlignment(.trailing)
        } label: {
            Text(title)
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
        }
    }

    private func inactiveRoute(_ node: PairedNode) -> String {
        if case .mac(let mac) = node.endpoint, mac.relay == nil {
            return MacConnectionRoute.activeRouteLabel(for: mac.baseURL, language: lang)
        }
        return discovery.isNodeOnline(node, in: store) == false
            ? lang.t("Offline", zh: "离线") : lang.t("Relay", zh: "中继")
    }

    private func perform(_ requested: Action, for node: PairedNode) async {
        guard action == nil, discovery.switchingNodeID == nil, !discovery.joiningMacSpace else { return }
        action = requested
        defer { action = nil }
        feedback = nil
        errorMessage = nil
        let active = discovery.isNodeActive(node, in: store)
        switch requested {
        case .switchNode:
            // Connecting loads the destination's cached workspace preferences.
            let selectedRoute = store.preferences.preferredConnectionPathsByNodeID?[nodeID]
            if await discovery.switchToNode(node, store: store, verifyFirst: true) {
                if let selectedRoute { setRoute(selectedRoute, for: node) }
                errorMessage = store.connectionError
            } else {
                errorMessage = discovery.lastSwitchError ?? lang.t("Could not switch devices.", zh: "无法切换设备。")
            }
        case .sync:
            if active {
                await store.refreshRemote()
                errorMessage = store.connectionError
            } else {
                await discovery.refreshRosterAndPresence(store: store)
                errorMessage = discovery.lastSwitchError
            }
        case .probe:
            if active, store.macClient?.credentials.relay != nil {
                await store.macClient?.probeDirectNow()
                feedback = store.preferences.resolvedConnectionPath(forNodeID: nodeID) == "Relay"
                    ? lang.t("Relay forced", zh: "已强制中继") : lang.t("Probe requested", zh: "已请求探测")
            } else {
                await discovery.refreshRosterAndPresence(store: store)
                errorMessage = discovery.lastSwitchError
                if errorMessage == nil { feedback = lang.t("Refreshed", zh: "已刷新") }
            }
        case .unpair:
            do { try await unpair(node) }
            catch UplinkSpaceError.unknownNode {
                await discovery.reloadCatalog()
                errorMessage = lang.t("The pairing changed. Check the device list and try again.",
                                      zh: "配对信息已变更，请核对设备列表后重试。")
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func unpairSection(_ node: PairedNode) -> some View {
        let title = lang.t("Unpair “\(node.name)”", zh: "解除与「\(node.name)」的连接")
        let sharedSpace = discovery.uplinkNodes.count > 1 && discovery.uplinkNodes.contains(node)
        return Section {
            Button(role: .destructive) {
                confirmingUnpair = true
            } label: {
                Text(action == .unpair ? lang.t("Unpairing…", zh: "正在解除…") : title)
                    .font(EloTypography.settingsButton)
                    .foregroundStyle(palette.bad)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
            }
            .alert(title, isPresented: $confirmingUnpair) {
                if !sharedSpace {
                    Button(lang.t("Unpair", zh: "解除连接"), role: .destructive) {
                        Task { await perform(.unpair, for: node) }
                    }
                }
                Button(sharedSpace ? lang.t("OK", zh: "好") : lang.t("Cancel", zh: "取消"), role: .cancel) {}
            } message: {
                if sharedSpace {
                    Text(lang.t("This iPhone uses one pairing for all devices in this Uplink space. It can’t remove just this device.",
                                zh: "此空间内的设备共用一个 Uplink 授权，无法在这台 iPhone 上单独解除其中一台设备的连接。"))
                } else if case .uplink = node.endpoint {
                    Text(lang.t("This removes the Uplink space key from this iPhone. Your Linux host keeps running.",
                                zh: "将从这台 iPhone 移除 Uplink 空间密钥，Linux 主机将继续运行。"))
                } else {
                    Text(lang.t("This removes the pairing from this iPhone. Remote sessions keep running.",
                                zh: "仅删除本机保存的授权，远端会话将继续运行。"))
                }
            }
        }
    }

    private func unpair(_ node: PairedNode) async throws {
        switch node.endpoint {
        case .mac:
            if let saved = try await MacCredentials.shared.load(), PairedNode(mac: saved).id != nodeID {
                throw UplinkSpaceError.unknownNode
            }
            if let client = store.macClient, !client.isUplink, PairedNode(mac: client.credentials).id == nodeID {
                try await store.disconnect()
                await discovery.refreshMacSpaceStatus(store: store)
            } else {
                // disconnect() would detach the active Uplink and leave the Mac credential intact.
                try await MacCredentials.shared.remove()
            }
        case .uplink:
            // removeSpace clears the entire signed roster. Recheck the target after confirmation.
            let current = try await NodeCatalogStore.shared.load()
            guard current.uplinkNodes == [node], current.account == discovery.catalog?.account else {
                throw UplinkSpaceError.unknownNode
            }
            let updated: NodeCatalog
            do {
                updated = try await NodeCatalogStore.shared.removeSpace(unregisterPushWith: UplinkPushClient())
            } catch {
                let latest = try await NodeCatalogStore.shared.load()
                guard latest.account == current.account, latest.uplinkNodes == [node] else { throw error }
                updated = try await NodeCatalogStore.shared.removeSpace()
            }
            if discovery.isNodeActive(node, in: store) {
                store.detach()
                if let mac = updated.macNode, let client = try? updated.makeClient(for: mac.id) {
                    try? await store.connect(to: client)
                }
            }
        }
        await discovery.reloadCatalog()
        if path.last == .nodeDetail(nodeID: nodeID) { path.removeLast() }
    }
}

struct SettingsAddDeviceView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var injectedDiscovery: NodeDiscoveryCoordinator?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss

    private enum Tab { case scan, paste, manual }
    private enum Action { case camera, pair, refreshRoster, saveHost }
    @State private var tab: Tab = .scan
    @State private var action: Action?
    @State private var errorMessage: String?
    @State private var scanning = false
    @State private var pendingScan: String?
    @State private var invitation = ""
    @State private var pendingUplinkClientID: String?

    @State private var name = ""
    @State private var address = ""
    @State private var username = ""
    @State private var port = "22"
    @State private var authKind = "ssh-agent"
    @State private var password = ""
    @State private var privateKeyPath = ""
    @State private var privateKeyPassphrase = ""
    @State private var preferredTransport = "ssh"

    init() {}

    private var discovery: NodeDiscoveryCoordinator { injectedDiscovery ?? .shared }

    var body: some View {
        List {
            Section {
                Picker(lang.t("Add Device", zh: "添加设备"), selection: $tab) {
                    Text(lang.t("Scan QR", zh: "扫码配对")).tag(Tab.scan)
                    Text(lang.t("Paste Link", zh: "粘贴配对码")).tag(Tab.paste)
                    Text(lang.t("Manual Host", zh: "手动地址")).tag(Tab.manual)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .accessibilityIdentifier("addDeviceMethod")
            }
            .listRowBackground(palette.settingsCard)

            switch tab {
            case .scan: viewfinder
            case .paste: pairingField
            case .manual: manualHostFields
            }

            if let errorMessage {
                Text(errorMessage)
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.bad)
                    .fixedSize(horizontal: false, vertical: true)
                    .listRowBackground(palette.settingsCard)
            }
            if tab != .manual && pendingUplinkClientID != nil {
                Button {
                    action = .refreshRoster
                } label: {
                    Text(lang.t("Refresh Device List", zh: "刷新设备列表"))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                }
                .listRowBackground(palette.settingsCard)
            }
            submitButton
        }
        .eloSettingsListChrome()
        .listSectionSpacing(14)
        .scrollDismissesKeyboard(.interactively)
        .foregroundStyle(palette.ink, palette.secondary)
        .navigationTitle(lang.t("Add Device", zh: "添加设备"))
        .navigationBarTitleDisplayMode(.inline)
        .disabled(action != nil)
        .onChange(of: tab) { errorMessage = nil }
        .onChange(of: authKind) { clearSecrets() }
        .onChange(of: store.connectionGeneration) { clearSecrets() }
        .task(id: action) {
            guard let action else { return }
            await perform(action)
        }
        .sheet(isPresented: $scanning, onDismiss: {
            if pendingScan != nil { action = .pair }
        }) {
            NavigationStack {
                DevicePairingQRScanner { value in
                    guard scanning else { return }
                    pendingScan = value
                    if value == nil { errorMessage = cameraUnavailable }
                    scanning = false
                }
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(lang.t("Scan Pairing Code", zh: "扫描配对二维码"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(lang.t("Cancel", zh: "取消")) { scanning = false }
                    }
                }
            }
        }
    }

    private var viewfinder: some View {
        Section {
            VStack(spacing: 12) {
                Image(systemName: "qrcode")
                    .font(.system(size: 54, weight: .light))
                    .foregroundStyle(.white.opacity(0.48))
                    .frame(width: 122, height: 122)
                    .overlay {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(.white.opacity(0.4), style: StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
                        Capsule().fill(palette.dotOk).frame(height: 2).padding(.horizontal, 9)
                    }
                    .accessibilityHidden(true)
                Text(lang.t("Scan a pairing code from your host or relay space.",
                            zh: "扫描主机或中继空间生成的配对二维码"))
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(.white.opacity(0.8))
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, minHeight: 188)
        }
        .listRowBackground(Color(hex: 0x121216))
    }

    private var pairingField: some View {
        Section {
            TextField(lang.t("Paste moshi://pair?... or elo-uplink://pair/v1?...", zh: "粘贴 moshi://pair?... 或 elo-uplink://pair/v1?..."),
                      text: $invitation, axis: .vertical)
                .lineLimit(3...6)
                .font(EloTypography.settingsMono)
                .lineSpacing(3)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .privacySensitive()
                .accessibilityIdentifier("macPairingInput")
        } header: {
            EloSettingsSectionHeader(lang.t("Pairing Link", zh: "配对链接"))
        }
        .listRowBackground(palette.settingsCard)
    }

    @ViewBuilder private var manualHostFields: some View {
        Section {
            TextField(lang.t("Host Name", zh: "主机名称"), text: $name)
                .font(EloTypography.settingsBody)
                .accessibilityIdentifier("hostName")
            TextField(lang.t("Tailscale IP or Hostname", zh: "Tailscale IP 或主机名"), text: $address)
                .font(Self.monoInput)
                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                .accessibilityIdentifier("hostAddress")
            TextField(lang.t("SSH User", zh: "SSH 用户"), text: $username)
                .font(EloTypography.settingsBody)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .accessibilityIdentifier("hostUsername")
            LabeledContent {
                TextField("22", text: $port)
                    .font(Self.monoInput)
                    .foregroundStyle(palette.ink)
                    .keyboardType(.numberPad).multilineTextAlignment(.trailing).frame(width: 90)
                    .accessibilityIdentifier("hostPort")
            } label: {
                Text(lang.t("Port", zh: "端口"))
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
            }
        } header: {
            EloSettingsSectionHeader(lang.t("Host Information", zh: "主机信息"))
        }
        .listRowBackground(palette.settingsCard)

        Section {
            let authTitle = lang.t("Authentication Method", zh: "认证方式")
            VStack(alignment: .leading, spacing: 7) {
                fieldCaption(authTitle)
                Picker(authTitle, selection: $authKind) {
                    Text("SSH Agent").tag("ssh-agent")
                    Text(lang.t("Password", zh: "密码")).tag("password")
                    Text(lang.t("Private Key", zh: "私钥文件")).tag("private-key")
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }
            .padding(.vertical, 2)
            if authKind == "password" {
                SecureField(lang.t("SSH Password", zh: "SSH 密码"), text: $password)
                    .font(EloTypography.settingsBody)
            } else if authKind == "private-key" {
                TextField(lang.t("Private Key Path on Host", zh: "宿主端私钥路径"), text: $privateKeyPath)
                    .font(Self.monoInput)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                SecureField(lang.t("Key Passphrase (Optional)", zh: "私钥口令（可选）"), text: $privateKeyPassphrase)
                    .font(EloTypography.settingsBody)
            }
            let transportTitle = lang.t("Terminal Transport", zh: "终端连接方式")
            VStack(alignment: .leading, spacing: 7) {
                fieldCaption(transportTitle)
                Picker(transportTitle, selection: $preferredTransport) {
                    Text("SSH").tag("ssh")
                    Text("Mosh").tag("mosh")
                }
                .pickerStyle(.segmented)
                .labelsHidden()
            }
            .padding(.vertical, 2)
        } header: {
            EloSettingsSectionHeader(lang.t("Authentication & Transport", zh: "认证与传输"))
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                EloSettingsSectionFooter(lang.t("Passwords are sent over an encrypted connection to the host’s keychain. This iPhone does not store host passwords.",
                                                zh: "密码经加密通道交给宿主钥匙串保存，手机本地不留存主机密码。"))
                if !store.isRemote {
                    EloSettingsSectionFooter(lang.t("This adds a host to local preview only. Pair a device for remote access.",
                                                    zh: "当前仅添加到本地预览。请先配对设备以使用远程连接。"))
                }
            }
        }
        .listRowBackground(palette.settingsCard)
    }

    /// Address, port and key-path inputs: the 13.5pt input size in a monospaced face, so they line
    /// up with the neighbouring text inputs instead of dropping to the 11pt metadata size.
    private static let monoInput = EloTypography.settingsBody.monospaced()

    /// Small muted caption above a segmented control inside a card.
    private func fieldCaption(_ title: String) -> some View {
        Text(title)
            .font(EloTypography.settingsSubtitle)
            .foregroundStyle(palette.secondary)
    }

    private var submitButton: some View {
        Section {
            Button {
                switch tab {
                case .scan: action = .camera
                case .paste: action = .pair
                case .manual: action = .saveHost
                }
            } label: {
                HStack(spacing: 7) {
                    if action != nil {
                        ProgressView().controlSize(.small).tint(palette.secondary)
                        Text(tab == .manual ? lang.t("Adding…", zh: "正在添加…") : lang.t("Pairing…", zh: "正在配对…"))
                    } else {
                        switch tab {
                        case .scan:
                            EloLineIcon(kind: .camera, size: 16, lineWidth: 1.9)
                            Text(lang.t("Start Scan", zh: "开始扫码"))
                        case .paste: Text(lang.t("Pair & Sync", zh: "配对并同步"))
                        case .manual: Text(lang.t("Add & Connect", zh: "添加并连接"))
                        }
                    }
                }
                .font(EloTypography.settingsButton)
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(tab == .paste && invitation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityIdentifier(tab == .scan ? "scanMacPairingQR" : tab == .paste ? "pairMac" : "saveHost")
            .listRowInsets(EdgeInsets())
        }
        .listRowBackground(Color.clear)
    }

    private func perform(_ requested: Action) async {
        errorMessage = nil
        defer { action = nil }
        do {
            switch requested {
            case .camera:
                await openScanner()
            case .pair:
                try await pair()
            case .refreshRoster:
                let roster = try await NodeCatalogStore.shared.refreshRoster()
                guard roster.account?.clientID == pendingUplinkClientID else {
                    pendingUplinkClientID = nil
                    throw UplinkSpaceError.differentSpace
                }
                try await connectUplink(in: roster)
            case .saveHost:
                try await store.saveHost(
                    name: name, address: address, username: username, port: port, authKind: authKind,
                    password: authKind == "password" ? password : "",
                    privateKeyPath: authKind == "private-key" ? privateKeyPath : "",
                    privateKeyPassphrase: authKind == "private-key" ? privateKeyPassphrase : "",
                    preferredTransport: preferredTransport
                )
                clearSecrets()
                if !Task.isCancelled { dismiss() }
            }
        } catch is CancellationError {
            return
        } catch UplinkSpaceError.differentSpace {
            errorMessage = lang.t("This pairing belongs to a different Uplink space. Check the device list.",
                                  zh: "配对信息与当前 Uplink 空间不符，请核对设备列表。")
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func clearSecrets() {
        password = ""
        privateKeyPassphrase = ""
    }

    private var cameraUnavailable: String {
        lang.t("The camera is unavailable. Use Paste Link to pair this device.",
               zh: "相机暂时不可用，请切换到「粘贴配对码」完成配对。")
    }

    private func openScanner() async {
        #if targetEnvironment(simulator)
        errorMessage = lang.t("The simulator can’t scan QR codes. Use Paste Link to pair a device.",
                              zh: "模拟器不支持扫码，请切换到「粘贴配对码」完成配对。")
        #else
        guard DataScannerViewController.isSupported else {
            errorMessage = lang.t("This device can’t scan QR codes. Use Paste Link to pair it.",
                                  zh: "此设备不支持扫码，请切换到「粘贴配对码」完成配对。")
            return
        }
        if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
            _ = await AVCaptureDevice.requestAccess(for: .video)
        }
        guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
            errorMessage = lang.t("Allow camera access for ELO in Settings, or use Paste Link.",
                                  zh: "请在系统设置中允许 ELO 使用相机，或切换到「粘贴配对码」。")
            return
        }
        guard DataScannerViewController.isAvailable else {
            errorMessage = cameraUnavailable
            return
        }
        if !Task.isCancelled { scanning = true }
        #endif
    }

    private func pair() async throws {
        let trimmed = (pendingScan ?? invitation).trimmingCharacters(in: .whitespacesAndNewlines)
        pendingScan = nil
        if let uri = try? UplinkPairingURI(trimmed) {
            invitation = trimmed
            try await enroll(uri)
        } else if let pairing = try? PairingInvitation(trimmed) {
            invitation = trimmed
            let client = try await MacClient.pair(pairing, deviceName: UIDevice.current.name)
            try await MacCredentials.shared.save(client.credentials)
            invitation = ""
            pendingUplinkClientID = nil
            _ = try? await NodeCatalogStore.shared.activate(PairedNode(mac: client.credentials).id)
            try await store.connect(to: client)
            await discovery.reloadCatalog()
            await store.refreshRemote()
            await discovery.refreshMacSpaceStatus(store: store, force: true)
            finishPairing()
        } else {
            errorMessage = lang.t("Invalid pairing code. Generate a new ELO pairing link or QR code.",
                                  zh: "配对码无效，请重新生成 ELO 配对链接或二维码。")
        }
    }

    private func enroll(_ uri: UplinkPairingURI) async throws {
        let previous = try await NodeCatalogStore.shared.load().account
        let roster: NodeCatalog
        do {
            roster = try await NodeCatalogStore.shared.enroll(uri, deviceName: UIDevice.current.name)
        } catch {
            // Enrollment persists the new account before its first roster fetch can fail.
            guard let saved = try? await NodeCatalogStore.shared.load(), let account = saved.account,
                  account != previous, account.spaceID == uri.spaceID, account.relayURL == uri.relayURL,
                  account.ownerPublicKey == uri.ownerPublicKey, account.rootEpoch == uri.rootEpoch else { throw error }
            roster = saved
        }
        invitation = ""
        await discovery.reloadCatalog()
        await discovery.syncPushTokenIfAvailable()
        try await connectUplink(in: roster)
    }

    private func connectUplink(in initial: NodeCatalog) async throws {
        var roster = initial
        // The primary Mac may still be publishing this iPhone's grant. Never reuse the one-time code.
        for _ in 0..<5 {
            if !roster.uplinkNodes.isEmpty { break }
            try await Task.sleep(for: .seconds(1))
            if let updated = try? await NodeCatalogStore.shared.refreshRoster() { roster = updated }
        }
        await discovery.reloadCatalog()
        try Task.checkCancellation()
        guard let account = initial.account, discovery.catalog?.account == account else {
            pendingUplinkClientID = nil
            throw UplinkSpaceError.differentSpace
        }
        guard let node = discovery.onlineCoreReadyUplinkNodes.first ?? discovery.uplinkNodes.first else {
            pendingUplinkClientID = account.clientID
            errorMessage = lang.t("Space joined. Refresh the device list once the primary Mac publishes your access.",
                                  zh: "已加入空间，正在等待主控 Mac 更新授权。请稍后刷新设备列表。")
            return
        }
        pendingUplinkClientID = nil
        guard await discovery.switchToNode(node, store: store, verifyFirst: false) else {
            errorMessage = discovery.lastSwitchError ?? lang.t("Could not switch devices.", zh: "无法切换设备。")
            return
        }
        finishPairing()
    }

    private func finishPairing() {
        errorMessage = store.connectionError
        if errorMessage == nil && !Task.isCancelled { dismiss() }
    }
}

/// The two actions inside a Settings hero card: `settingsButton` type in a 38pt capsule, so a filled
/// and a soft action sit side by side at exactly the same size. Colours follow the shared
/// `PrimaryCapsuleStyle` / `SecondaryCapsuleStyle`.
private struct SettingsCardCapsuleStyle: ButtonStyle {
    var prominent = false
    @Environment(\.moshiPalette) private var palette
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        let filled = prominent && enabled
        configuration.label
            .font(EloTypography.settingsButton)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 38)
            .foregroundStyle(filled ? palette.onAccent : enabled ? palette.ink : palette.secondary)
            .background(filled ? palette.accent : palette.fill, in: Capsule())
            .opacity(configuration.isPressed ? 0.7 : 1)
            .contentShape(Capsule())
    }
}

private struct DevicePairingQRScanner: UIViewControllerRepresentable {
    let onResult: (String?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onResult: onResult) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .accurate, recognizesMultipleItems: false, isHighFrameRateTrackingEnabled: false,
            isPinchToZoomEnabled: true, isGuidanceEnabled: true, isHighlightingEnabled: true
        )
        let coordinator = context.coordinator
        scanner.delegate = coordinator
        DispatchQueue.main.async { [weak scanner] in
            guard let scanner, scanner.delegate != nil else { return }
            do { try scanner.startScanning() }
            catch { coordinator.finish(nil) }
        }
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.delegate = nil
        scanner.stopScanning()
    }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private var onResult: ((String?) -> Void)?
        init(onResult: @escaping (String?) -> Void) { self.onResult = onResult }

        func finish(_ value: String?) {
            let callback = onResult
            onResult = nil
            callback?(value)
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem],
                         allItems: [RecognizedItem]) {
            for case .barcode(let code) in addedItems {
                if let value = code.payloadStringValue {
                    finish(value)
                    return
                }
            }
        }

        func dataScanner(_ dataScanner: DataScannerViewController,
                         becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            finish(nil)
        }
    }
}

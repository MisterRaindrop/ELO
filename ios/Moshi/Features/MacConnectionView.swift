import SwiftUI
import UIKit
import MoshiCore
import VisionKit
import AVFoundation
import Network

enum MacConnectionRoute {
    static func activeRouteLabel(for url: URL?, language: ResolvedAppLanguage = EloL10n.currentLanguage) -> String {
        guard let host = url?.host?.lowercased(), !host.isEmpty else { return language.t("Not Paired", zh: "未配对") }
        // Relay and Uplink use this synthetic origin for their inner HTTP requests.
        if host == "moshi.local", url?.port == nil { return "Relay" }
        if host.hasSuffix(".ts.net") { return "Tailscale" }
        if host == "localhost" || host.hasSuffix(".local") || host == "::1" || host == "[::1]" { return "LAN" }
        guard let address = IPv4Address(host) else { return "Relay" }
        let bytes = address.rawValue
        switch (bytes[0], bytes[1]) {
        case (100, 64...127): return "Tailscale"
        case (10, _), (127, _), (172, 16...31), (192, 168): return "LAN"
        default: return "Relay"
        }
    }
}

struct MacConnectionView: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var injectedDiscovery: NodeDiscoveryCoordinator?
    @Environment(\.dismiss) private var dismiss
    private var discovery: NodeDiscoveryCoordinator { injectedDiscovery ?? .shared }
    @State private var invitation = ""
    @State private var working = false
    @State private var error: String?
    @State private var forget = false
    @State private var scanning = false
    @State private var showPairing = false
    @State private var copyID: UUID?
    @State private var catalog: NodeCatalog?
    @State private var compatibilityWarning: String?
    @State private var forgetSpace = false

    private enum ConnectionPath: String, CaseIterable {
        case auto = "Auto"
        case tailscale = "Tailscale"
        case lan = "LAN"
        case relay = "Relay"

        func label(in lang: ResolvedAppLanguage) -> String {
            switch self {
            case .auto: lang.t("Auto (Direct first, Relay fallback)", zh: "自动（直连优先，断连切中继）")
            case .tailscale: "Tailscale"
            case .lan: "LAN"
            case .relay: lang.t("Relay (Force Relay)", zh: "中继（强制走中继）")
            }
        }
    }

    private var preferredPath: ConnectionPath {
        let activeNode = discovery.activeNode(in: store)
        let raw = discovery.effectiveConnectionPath(for: activeNode, in: store)
        return ConnectionPath(rawValue: raw) ?? .auto
    }

    private var activeRouteLabel: String {
        guard store.isRemote else { return lang.t("Not Paired", zh: "未配对") }
        return store.activeRoute.shortLabel(in: lang)
    }

    private var needsReconnect: Bool { store.connectionError != nil || store.lastSyncedAt == nil }
    private var refreshing: Bool { working || store.isRefreshing }
    var body: some View {
        Form { Group {
            Section {
                Label(store.isRemote ? store.macName : lang.t("Connect Your Mac", zh: "连接你的 Mac"), systemImage: "laptopcomputer.and.iphone").font(.title3.weight(.semibold))
                Text(store.isRemote
                     ? (store.isRefreshing && needsReconnect ? lang.t("Reconnecting…", zh: "正在重新连接…") : store.localizedConnectionStatus(in: lang))
                     : lang.t("Sync hosts, tasks, and sessions from ELO on your Mac.", zh: "同步 ELO 的主机、任务和会话。"))
                    .foregroundStyle(.secondary).accessibilityIdentifier("macConnectionStatus")
                if let url = displayedEndpointURL { Text(url.absoluteString).font(.caption.monospaced()).textSelection(.enabled) }
                if let time = store.lastSyncedAt { LabeledContent(lang.t("Last Synced", zh: "上次同步")) { Text(time, style: .relative) } }
            }
            if let compatibilityWarning {
                Section {
                    Label(compatibilityWarning, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.orange)
                        .accessibilityIdentifier("protocolVersionWarning")
                }
            }
            if discovery.canOneTapJoinMacSpace, let macSpace = discovery.macSpaceStatus {
                Section {
                    VStack(alignment: .leading, spacing: 6) {
                        Label(lang.t("Mac Relay Space Available", zh: "发现 Mac 所属中继空间"), systemImage: "point.3.connected.trianglepath.dotted")
                            .font(.subheadline.weight(.semibold))
                        Text(lang.t("Space \(macSpace.spaceId ?? "") has \(macSpace.hostCount) server(s). Join once to discover and connect directly via relay even when your Mac is offline.",
                                    zh: "空间 \(macSpace.spaceId ?? "") 包含 \(macSpace.hostCount) 台主机。一键加入后即可自动发现并经中继直连，无需逐台扫码，Mac 断线也能继续访问。"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Button {
                            Task {
                                await discovery.joinMacSpace(store: store)
                                catalog = discovery.catalog
                                if let err = discovery.lastSwitchError { error = err }
                            }
                        } label: {
                            HStack {
                                Text(discovery.joiningMacSpace ? lang.t("Joining Space…", zh: "正在加入中继空间…") : lang.t("Join Relay Space Automatically", zh: "一键加入中继空间"))
                                Spacer()
                                if discovery.joiningMacSpace { ProgressView() }
                            }
                        }
                        .disabled(discovery.joiningMacSpace || working)
                    }
                } header: {
                    Text(lang.t("Automatic Relay Discovery", zh: "中继自动发现"))
                }
            } else if let macSpace = discovery.macSpaceStatus, macSpace.configured, !macSpace.anchored, discovery.catalog?.account == nil {
                Section {
                    Label(lang.t("Your Mac has a Relay Space configured, but multi-device DeviceRoster is not initialized yet. Open Settings → SSH Hosts → Manage Devices on Mac to initialize it.",
                                 zh: "Mac 已配置中继空间，但尚未初始化多设备名单（DeviceRoster）。请先在 Mac「设置 → SSH 主机 → 多设备管理」完成初始化，之后手机即可一键自动发现所有中继主机。"),
                          systemImage: "info.circle")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } header: {
                    Text(lang.t("Automatic Relay Discovery", zh: "中继自动发现"))
                }
            }
            if let activeCatalog = discovery.catalog ?? catalog, !activeCatalog.nodes.isEmpty || activeCatalog.account != nil {
                Section {
                    ForEach(activeCatalog.nodes) { node in
                        let isActive = discovery.isNodeActive(node, in: store)
                        let discovered = discovery.discoveredHost(for: node)
                        let online = discovery.isNodeOnline(node, in: store)
                        Button {
                            Task { await switchNode(node) }
                        } label: {
                            HStack {
                                Image(systemName: node.alwaysOn ? "server.rack" : "laptopcomputer")
                                    .foregroundStyle(palette.accent)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(node.name).foregroundStyle(.primary)
                                    HStack(spacing: 5) {
                                        Circle()
                                            .fill(online == true ? palette.okDot : (online == false ? palette.faint : palette.accent.opacity(0.6)))
                                            .frame(width: 6, height: 6)
                                        Text(nodeDetailLabel(node: node, discovered: discovered))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer()
                                if discovery.switchingNodeID == node.id {
                                    ProgressView().controlSize(.small)
                                } else if isActive {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(palette.accent)
                                }
                            }
                        }
                        .disabled(working || discovery.switchingNodeID != nil)
                        .accessibilityIdentifier("nodeRow_\(node.id)")
                    }
                    if activeCatalog.account != nil {
                        LabeledContent(
                            lang.t("Live Discovery", zh: "实时中继发现"),
                            value: discovery.discovery.connected
                                ? lang.t("Connected", zh: "已连接")
                                : lang.t("Reconnecting", zh: "重连中")
                        )
                        Button(lang.t("Refresh Space Roster", zh: "同步 Space 主机名单"), systemImage: "arrow.triangle.2.circlepath") {
                            Task { await refreshSpaceRoster() }
                        }
                        .disabled(working)
                        .accessibilityIdentifier("refreshSpaceRoster")
                        Button(lang.t("Leave Uplink Space", zh: "退出 Uplink 空间"), role: .destructive) {
                            forgetSpace = true
                        }
                        .disabled(working)
                    }
                } header: {
                    Text(lang.t("Nodes & Linux Direct Uplink", zh: "节点切换与中继发现"))
                } footer: {
                    if let account = activeCatalog.account {
                        Text(lang.t("Space \(account.spaceID) · Roster v\(activeCatalog.rosterVersion ?? 0). New servers added to this relay Space are discovered automatically without re-pairing.",
                                    zh: "空间 \(account.spaceID) · 名单 v\(activeCatalog.rosterVersion ?? 0)。新接入同一中继空间的服务器会自动发现，无需逐台重新配对；Mac 离线时可直接经 443/WSS 连接在线节点。"))
                    }
                }
            }
            Section {
                if store.isRemote {
                    LabeledContent(lang.t("Active Route", zh: "当前连接路径"), value: activeRouteLabel)
                        .accessibilityIdentifier("macActiveRoute")
                    LabeledContent("同步通道", value: store.isEventStreamConnected ? "实时推送" : "定时轮询")
                        .accessibilityIdentifier("macEventStreamState")
                    if store.macClient?.credentials.relay != nil {
                        Button("立即探测局域网 / Tailscale 直连", systemImage: "bolt.horizontal") {
                            Task { await store.macClient?.probeDirectNow() }
                        }
                    }
                }
                Picker(lang.t("Preferred Route", zh: "首选路径偏好"), selection: Binding(
                    get: { preferredPath },
                    set: { next in
                        discovery.setConnectionPath(next.rawValue, for: discovery.activeNode(in: store), in: store)
                    }
                )) {
                    ForEach(ConnectionPath.allCases, id: \.self) { path in
                        Text(path.label(in: lang)).tag(path)
                    }
                }
                .accessibilityIdentifier("macConnectionPath")

                Button(lang.t("Copy Connection Diagnostics", zh: "复制连接诊断报告"), systemImage: "doc.on.doc", action: copyDiagnostics)
                    .accessibilityIdentifier("copyMacConnectionDiagnostics")
                if copyID != nil {
                    Label(lang.t("Copied to clipboard (no sensitive credentials)", zh: "已复制到剪贴板（不含敏感凭证）"), systemImage: "checkmark.circle")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            } footer: {
                Text(lang.t("The active route is detected automatically from your paired Mac address. The diagnostic report includes connection status, likely cause, and recent events.", zh: "当前连接路径根据已配对的 Mac 地址自动识别。诊断报告包含连接状态、故障原因和近期事件。"))
            }
            if let message = error ?? store.connectionError {
                Section {
                    if store.connectionError != nil, let diagnosis = store.localizedConnectionDiagnosis(in: lang) {
                        if let error { ErrorText(text: error) }
                        VStack(alignment: .leading, spacing: 6) {
                            ErrorText(text: diagnosis.cause)
                            Text(diagnosis.check).font(.footnote).foregroundStyle(.secondary)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("macConnectionError")
                    } else {
                        ErrorText(text: message).accessibilityIdentifier("macConnectionError")
                    }
                    Button(lang.t("Open Settings to Check Network Access", zh: "打开系统设置检查联网权限"), systemImage: "gear") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                    }.accessibilityIdentifier("macNetworkSettings")
                }
            }
            if store.isRemote {
                Section {
                    Button {
                        error = nil
                        Task { await store.refreshRemote() }
                    } label: {
                        HStack {
                            Label(refreshing
                                  ? (needsReconnect ? lang.t("Reconnecting…", zh: "正在重新连接…") : lang.t("Syncing…", zh: "正在同步…"))
                                  : (needsReconnect ? lang.t("Reconnect", zh: "重新连接") : lang.t("Sync Now", zh: "立即同步")),
                                  systemImage: "arrow.clockwise")
                            Spacer()
                            if refreshing { ProgressView() }
                        }
                    }.disabled(refreshing).accessibilityIdentifier("reconnectMac")
                } footer: {
                    Text(lang.t("This Mac pairing is saved. Once the network recovers, you can reconnect directly; scan again only if authorization is revoked.", zh: "已保存这台 Mac 的配对。网络恢复后可直接重连；只有提示授权失效时才需要重新扫码。"))
                }
                Section {
                    DisclosureGroup(lang.t("Scan Again or Pair Another Mac", zh: "重新扫码或连接其他 Mac"), isExpanded: $showPairing) {
                        pairingSteps
                        pairingFields
                    }
                }
                if store.macClient?.isUplink != true {
                    Section {
                        Button(lang.t("Unpair This iPhone", zh: "解除这台手机与 Mac 的连接"), role: .destructive) { forget = true }.disabled(working)
                    }
                }
            } else {
                Section(lang.t("Pairing Steps", zh: "配对步骤")) { pairingSteps }
                Section { pairingFields } footer: {
                    Text(lang.t("Allow network and local network access when prompted. Each installed build requires its own pairing. QR codes expire in 10 minutes and can only be used once.", zh: "首次连接时请允许此 App 使用网络及访问本地网络。每个安装版本需要单独授权、单独配对。二维码 10 分钟内有效，仅使用一次；为另一版本配对时，请在 Mac 重新生成二维码。"))
                }
            }

        }.listRowBackground(palette.card) }.scrollContentBackground(.hidden).background(palette.background).navigationTitle(lang.t("Connect Mac", zh: "连接 Mac")).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(lang.t("Done", zh: "完成")) { dismiss() }.disabled(working) } }
            .confirmationDialog(lang.t("Unpair Mac?", zh: "解除连接？"), isPresented: $forget, titleVisibility: .visible) {
                Button(lang.t("Unpair", zh: "解除连接"), role: .destructive) {
                    Task {
                        do { try await store.disconnect(); invitation = "" }
                        catch { self.error = error.localizedDescription }
                    }
                }
            } message: { Text(lang.t("Removes saved authorization on this iPhone. Hosts, tasks, and tmux sessions on your Mac are not affected.", zh: "删除本机保存的授权。Mac 上的主机、任务和 tmux 会话不受影响。")) }
            .confirmationDialog(lang.t("Leave Uplink Space?", zh: "退出 Uplink 空间？"), isPresented: $forgetSpace, titleVisibility: .visible) {
                Button(lang.t("Leave Space", zh: "退出空间"), role: .destructive) {
                    Task {
                        do {
                            let updated: NodeCatalog
                            do {
                                updated = try await NodeCatalogStore.shared.removeSpace(unregisterPushWith: UplinkPushClient())
                            } catch {
                                // Still allow local leave if relay is unreachable.
                                updated = try await NodeCatalogStore.shared.removeSpace()
                            }
                            catalog = updated
                            await discovery.reloadCatalog()
                            if let active = updated.activeNode, let client = try? updated.makeClient(for: active.id) {
                                try await store.connect(to: client)
                            } else {
                                store.detach()
                            }
                        } catch { self.error = error.localizedDescription }
                    }
                }
            } message: { Text(lang.t("Removes this iPhone's Space Uplink key and Linux node list locally. Your Linux hosts keep running.", zh: "仅清除本台 iPhone 的 Space 密钥与 Linux 节点列表，不影响远端主机运行。")) }
            .task(id: store.isRestoringCache ? nil : store.connectionGeneration) {
                guard !store.isRestoringCache else { return }
                await reloadCatalogAndCompatibility()
            }
            .task(id: copyID) {
                guard copyID != nil else { return }
                do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
                copyID = nil
            }
            .sheet(isPresented: $scanning) {
                NavigationStack {
                    PairingQRScanner { value in
                        scanning = false
                        if (try? UplinkPairingURI(value)) != nil || (try? PairingInvitation(value)) != nil {
                            invitation = value
                            error = nil
                        } else {
                            self.error = lang.t("This QR code is not a valid ELO pairing code. Generate a new one on your Mac.", zh: "二维码不是有效的 ELO 配对信息。请在 Mac 重新生成。")
                        }
                    }
                    .ignoresSafeArea(edges: .bottom)
                    .navigationTitle(lang.t("Scan Mac QR Code", zh: "扫描 Mac 二维码"))
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button(lang.t("Cancel", zh: "取消")) { scanning = false } } }
                }
            }
    }

    private func copyDiagnostics() {
        UIPasteboard.general.string = Self.diagnosticsReport(store: store, language: lang, localFailure: error != nil)
        copyID = UUID()
    }

    static func diagnosticsReport(store: WorkspaceStore, language lang: ResolvedAppLanguage, localFailure: Bool) -> String {
        let syncTime = store.lastSyncedAt?.ISO8601Format() ?? lang.t("Not synced yet", zh: "尚未同步")
        let activeRoute = store.isRemote ? store.activeRoute.shortLabel(in: lang) : lang.t("Not Paired", zh: "未配对")
        let preferredPath = ConnectionPath(rawValue: store.preferences.resolvedConnectionPath) ?? .tailscale
        let statusCategory: String = if !store.isRemote {
            lang.t("Not Paired", zh: "未配对")
        } else if store.connectionError != nil {
            lang.t("Disconnected", zh: "连接中断")
        } else if store.isRefreshing {
            lang.t("Syncing", zh: "正在同步")
        } else if store.lastSyncedAt != nil {
            lang.t("Connected", zh: "已连接")
        } else {
            lang.t("Pending Sync", zh: "待同步")
        }
        let recentError: String = if localFailure {
            lang.t("Local pairing or connection action failed", zh: "本机配对或连接操作失败")
        } else if store.connectionError != nil {
            lang.t("Remote sync failed", zh: "远端同步失败")
        } else {
            lang.t("None", zh: "无")
        }
        let info = Bundle.main.infoDictionary
        let appVersion = "\(info?["CFBundleShortVersionString"] as? String ?? "unknown") (\(info?["CFBundleVersion"] as? String ?? "0"))"
        // Copy only app-authored diagnosis text and events, never the raw error.
        var report = lang.isChinese ? """
        ELO 连接诊断
        应用版本：\(appVersion)
        连接状态：\(statusCategory)
        当前路径：\(activeRoute)
        首选偏好：\(preferredPath.rawValue)
        主机数量：\(store.snapshot.hosts.count)（在线 \(store.snapshot.hosts.count(where: \.online))）
        上次同步：\(syncTime)
        近期错误：\(recentError)
        """ : """
        ELO Connection Diagnostics
        App Version: \(appVersion)
        Status: \(statusCategory)
        Active Route: \(activeRoute)
        Preferred Route: \(preferredPath.rawValue)
        Hosts: \(store.snapshot.hosts.count) (\(store.snapshot.hosts.count(where: \.online)) online)
        Last Synced: \(syncTime)
        Recent Error: \(recentError)
        """
        if let diagnosis = store.localizedConnectionDiagnosis(in: lang) {
            report += lang.isChinese
                ? "\n故障原因：\(diagnosis.cause)\n建议检查：\(diagnosis.check)"
                : "\nLikely Cause: \(diagnosis.cause)\nSuggested Check: \(diagnosis.check)"
        }
        if !store.connectionLog.lines.isEmpty {
            report += lang.t("\n\nRecent Connection Events\n", zh: "\n\n近期连接事件\n") + store.connectionLog.lines.joined(separator: "\n")
        }
        return report
    }

    @ViewBuilder private var pairingSteps: some View {
        Text(lang.t("1. For Tailscale, sign in to the same tailnet on both iPhone and Mac. For a self-hosted relay, both devices connect directly to the relay.", zh: "1. 使用 Tailscale 时，手机和 Mac 登录同一网络。使用自建中继时，两端可直接连接中继。"))
        Text(lang.t("2. In the Mac menu bar, choose “Phone Connection → Connect iPhone…” to display the QR code.", zh: "2. Mac 菜单栏选择“手机连接 → 连接 iPhone”，显示二维码。"))
        Text(lang.t("3. Scan the QR code, then tap “Pair & Sync”.", zh: "3. 扫描二维码，再点“配对并同步”。"))
    }
    @ViewBuilder private var pairingFields: some View {
        Button(lang.t("Scan Mac QR Code", zh: "扫描 Mac 二维码"), systemImage: "qrcode.viewfinder") { Task { await openScanner() } }
            .disabled(working).accessibilityIdentifier("scanMacPairingQR")
        TextField(lang.t("Paste moshi://pair?... or elo-uplink://pair/v1?...", zh: "粘贴 moshi://pair?... 或 elo-uplink://pair/v1?..."), text: $invitation, axis: .vertical)
            .lineLimit(3...6).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("macPairingInput")
        Button { Task { await pair() } } label: {
            HStack { Text(working ? lang.t("Pairing…", zh: "正在配对…") : lang.t("Pair & Sync", zh: "配对并同步")); Spacer(); if working { ProgressView() } }
        }.disabled(working || invitation.isEmpty).accessibilityIdentifier("pairMac")
    }
    private func openScanner() async {
        error = nil
        guard DataScannerViewController.isSupported else { error = lang.t("QR scanning is not supported on this device. Paste the pairing link instead.", zh: "此设备不支持扫码，请使用手动粘贴。"); return }
        let permission = AVCaptureDevice.authorizationStatus(for: .video)
        if permission == .notDetermined {
            guard await AVCaptureDevice.requestAccess(for: .video) else { error = lang.t("Allow ELO to access the Camera in iOS Settings.", zh: "请在系统设置中允许 ELO 使用相机。"); return }
        } else if permission != .authorized { error = lang.t("Allow ELO to access the Camera in iOS Settings.", zh: "请在系统设置中允许 ELO 使用相机。"); return }
        guard DataScannerViewController.isAvailable else { error = lang.t("Camera scanning is currently unavailable. Check Screen Time camera restrictions.", zh: "相机扫码暂时不可用，请检查屏幕使用时间中的相机限制。"); return }
        scanning = true
    }
    private var displayedEndpointURL: URL? {
        guard let client = store.macClient else { return nil }
        if client.isUplink {
            return (discovery.catalog ?? catalog)?.account?.relayURL
        }
        return client.credentials.relay?.relayURL ?? client.credentials.baseURL
    }

    private func nodeDetailLabel(node: PairedNode, discovered: RelayDiscoveredHost?) -> String {
        if case .mac = node.endpoint {
            return lang.t("Mac Hub", zh: "Mac 主控中心")
        }
        guard let discovered else {
            return lang.t("Always-on Linux Uplink", zh: "常驻 Linux 直连中继")
        }
        if discovered.identityConflict {
            return lang.t("Identity conflict on relay", zh: "中继身份冲突")
        }
        if !discovered.online {
            return lang.t("Offline on relay", zh: "中继离线")
        }
        if discovered.supportsCore == false {
            return lang.t("Online · SSH only (missing --with-core)", zh: "在线 · 仅 SSH（未启用 --with-core）")
        }
        return lang.t("Online · Direct Relay Ready", zh: "在线 · 支持中继直连")
    }

    private func reloadCatalogAndCompatibility() async {
        let generation = store.connectionGeneration
        compatibilityWarning = nil
        await discovery.reloadCatalog()
        await discovery.refreshMacSpaceStatus(store: store, force: true)
        let loaded: NodeCatalog?
        if let current = discovery.catalog {
            loaded = current
        } else {
            loaded = try? await NodeCatalogStore.shared.load()
        }
        guard !Task.isCancelled, store.connectionGeneration == generation else { return }
        catalog = loaded
        guard let client = store.macClient, let gate = try? await client.protocolCompatibility(),
              !Task.isCancelled, store.connectionGeneration == generation else { return }
        compatibilityWarning = gate.message(in: lang)
    }

    private func refreshSpaceRoster() async {
        working = true; error = nil; defer { working = false }
        await discovery.refreshRosterAndPresence(store: store)
        catalog = discovery.catalog
        if let err = discovery.lastSwitchError {
            self.error = err
        }
    }

    private func switchNode(_ node: PairedNode) async {
        working = true; error = nil; defer { working = false }
        let ok = await discovery.switchToNode(node, store: store, verifyFirst: true)
        catalog = discovery.catalog
        if !ok, let err = discovery.lastSwitchError {
            self.error = err
        }
    }

    private func pair() async {
        working = true; error = nil; defer { working = false }
        do {
            let trimmed = invitation.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("elo-uplink://pair/v1") {
                let uri = try UplinkPairingURI(trimmed)
                var updated = try await NodeCatalogStore.shared.enroll(uri, deviceName: UIDevice.current.name)
                invitation = ""
                catalog = updated
                if let token = MoshiNotificationDelegate.token,
                   let bundleID = Bundle.main.bundleIdentifier, !bundleID.isEmpty {
                    #if DEBUG
                    let env: UplinkPushEnvironment = .sandbox
                    #else
                    let env: UplinkPushEnvironment = .production
                    #endif
                    try? await NodeCatalogStore.shared.syncPushToken(token, topic: bundleID, environment: env)
                }
                func firstUplinkNode(in cat: NodeCatalog) -> PairedNode? {
                    cat.nodes.first {
                        if case .uplink = $0.endpoint { return true }
                        return false
                    }
                }
                var uplinkNode = firstUplinkNode(in: updated)
                if uplinkNode == nil {
                    for _ in 0..<5 {
                        try await Task.sleep(for: .seconds(1))
                        if let refreshed = try? await NodeCatalogStore.shared.refreshRoster() {
                            updated = refreshed
                            catalog = refreshed
                            uplinkNode = firstUplinkNode(in: refreshed)
                            if uplinkNode != nil { break }
                        }
                    }
                }
                if let linuxNode = uplinkNode {
                    await discovery.reloadCatalog()
                    let switched = await discovery.switchToNode(linuxNode, store: store, verifyFirst: false)
                    catalog = discovery.catalog
                    if switched, store.connectionError == nil { dismiss() }
                } else {
                    self.error = lang.t(
                        "Enrolled into Space. Waiting for your Primary Mac to publish the updated DeviceRoster — tap “Refresh Space Roster” in a few seconds.",
                        zh: "已加入空间，等待主控 Mac 自动签发新版 DeviceRoster，请几秒后点击「同步 Space 主机名单」。"
                    )
                }
                return
            }
            let client = try await MacClient.pair(PairingInvitation(trimmed), deviceName: UIDevice.current.name)
            try await MacCredentials.shared.save(client.credentials)
            _ = try? await NodeCatalogStore.shared.activate(PairedNode(mac: client.credentials).id)
            try await store.connect(to: client)
            await discovery.reloadCatalog()
            await store.refreshRemote()
            await discovery.refreshMacSpaceStatus(store: store, force: true)
            catalog = discovery.catalog
            if store.connectionError == nil { invitation = ""; dismiss() }
        } catch {
            #if DEBUG
            var codes: [String] = []
            var current: NSError? = error as NSError
            for _ in 0..<4 {
                guard let issue = current else { break }
                codes.append("\(issue.domain):\(issue.code)")
                current = issue.userInfo[NSUnderlyingErrorKey] as? NSError
            }
            self.error = lang.isChinese
                ? "\(error.localizedDescription)（诊断 \(codes.joined(separator: " → "))）"
                : "\(error.localizedDescription) (diag \(codes.joined(separator: " → ")))"
            #else
            self.error = error.localizedDescription
            #endif
        }
    }
}

private struct PairingQRScanner: UIViewControllerRepresentable {
    let onScan: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onScan: onScan) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])],
                                                qualityLevel: .accurate, recognizesMultipleItems: false,
                                                isHighFrameRateTrackingEnabled: false, isPinchToZoomEnabled: true,
                                                isGuidanceEnabled: true, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        DispatchQueue.main.async { try? scanner.startScanning() }
        return scanner
    }
    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) { scanner.stopScanning() }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onScan: (String) -> Void
        private var finished = false
        init(onScan: @escaping (String) -> Void) { self.onScan = onScan }
        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !finished else { return }
            for item in addedItems {
                if case .barcode(let code) = item, let value = code.payloadStringValue {
                    finished = true
                    onScan(value)
                    return
                }
            }
        }
    }
}

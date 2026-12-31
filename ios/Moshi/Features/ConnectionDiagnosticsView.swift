import SwiftUI
import UIKit
import MoshiCore

struct ConnectionDiagnosticsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    var path: Binding<[SystemRoute]>? = nil

    init(path: Binding<[SystemRoute]>? = nil) { self.path = path }

    var body: some View {
        DiagnosticsList(nodeID: nil) { devices, run in
            Section {
                if devices.isEmpty {
                    Text(lang.t("No paired devices", zh: "暂无已配对设备"))
                        .font(EloTypography.settingsValue)
                        .foregroundStyle(palette.secondary)
                        .frame(maxWidth: .infinity)
                        .listRowInsets(DiagnosticsMetrics.rowInsets)
                }
                ForEach(devices) { device in
                    let node = device.node
                    let result = run.results[node.id]
                    if let path {
                        Button {
                            path.wrappedValue.append(.nodeDiagnostics(nodeID: node.id))
                        } label: {
                            HStack(spacing: 6) {
                                deviceRow(device, result: result)
                                EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                                    .foregroundStyle(palette.muted)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .listRowInsets(DiagnosticsMetrics.rowInsets)
                    } else {
                        NavigationLink {
                            SingleNodeDiagnosticsView(nodeID: node.id)
                        } label: {
                            deviceRow(device, result: result)
                        }
                        .listRowInsets(DiagnosticsMetrics.rowInsets)
                    }
                }
            } header: {
                EloSettingsSectionHeader(lang.t("All Devices", zh: "全部设备"))
            }
            .listRowBackground(palette.settingsCard)
        }
        .id(store.connectionGeneration)
    }

    private func deviceRow(_ device: DiagnosticDevice, result: ProbeResult?) -> some View {
        let subtitle = result.map { $0.timedOut ? lang.t("No response", zh: "无响应") : device.route(in: lang) }
        return HStack(spacing: 12) {
            EloLineIcon(kind: device.isUplink ? .server : .laptop, size: 17.5, lineWidth: 1.65)
                .foregroundStyle(palette.ink.opacity(0.78))
                .frame(width: 22, height: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(device.displayName)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                Text(subtitle ?? lang.t("Checking…", zh: "检测中…"))
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
            }
            .lineLimit(1)
            Spacer(minLength: 8)
            if let result {
                HStack(spacing: 6) {
                    // A reachable device keeps its quiet green dot; a timeout is carried by the red tag alone.
                    if !result.timedOut { EloStatusDot(tone: .ok, size: 6.5) }
                    ProbeOutcomeLabel(text: result.label(in: lang), failed: result.timedOut)
                }
                .fixedSize()
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
    }

    static func formatUptime(_ seconds: Int) -> String {
        if seconds < 60 { return "\(seconds) 秒" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes) 分钟" }
        return "\(minutes / 60) 小时 \(minutes % 60) 分钟"
    }
}

struct SingleNodeDiagnosticsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    let nodeID: String

    init(nodeID: String) { self.nodeID = nodeID }

    var body: some View {
        DiagnosticsList(nodeID: nodeID) { devices, run in
            if let device = devices.first {
                Section {
                    if device.active {
                        ForEach(run.runner.checks) { check in
                            activeProbe(check, device: device)
                        }
                    } else {
                        remoteProbe(device, result: run.results[nodeID])
                    }
                } header: {
                    EloSettingsSectionHeader(lang.t("Route Probes", zh: "多路探测"))
                } footer: {
                    if !device.active {
                        EloSettingsSectionFooter(lang.t("Switch to this device to run local and SSE probes.",
                                                        zh: "切换到此设备后，可检测本地连接和 SSE 事件流。"))
                    }
                }
                .listRowBackground(palette.settingsCard)

                Section {
                    info(lang.t("Transport", zh: "传输链路"),
                         device.active ? store.activeRoute.shortLabel(in: lang) : device.route(in: lang))
                    if device.active {
                        info(lang.t("Event Stream", zh: "同步事件流"), store.isEventStreamConnected
                             ? lang.t("Live Push", zh: "实时推送") : lang.t("Polling", zh: "定时轮询"))
                        if let hub = run.runner.hubDiagnostics {
                            info(lang.t("Platform", zh: "平台"), hub.platform, mono: true)
                            info(lang.t("Hub Version", zh: "Hub 版本"), hub.hubVersion, mono: true)
                            info(lang.t("Node Runtime", zh: "Node 运行时"), hub.nodeVersion, mono: true)
                            info(lang.t("Uptime", zh: "运行时长"), lang.isChinese
                                 ? ConnectionDiagnosticsView.formatUptime(hub.uptimeSeconds)
                                 : Duration.seconds(hub.uptimeSeconds).formatted(.units(width: .narrow, maximumUnitCount: 2).locale(lang.locale)))
                        }
                    }
                } header: {
                    EloSettingsSectionHeader(lang.t("Runtime Info", zh: "运行信息"))
                }
                .listRowBackground(palette.settingsCard)

                if device.active && !store.connectionLog.lines.isEmpty {
                    Section {
                        ForEach(Array(store.connectionLog.lines.suffix(6).reversed().enumerated()), id: \.offset) { _, line in
                            Text(line)
                                .font(EloTypography.settingsMono)
                                .foregroundStyle(palette.secondary)
                                .listRowInsets(DiagnosticsMetrics.textRowInsets)
                        }
                    } header: {
                        EloSettingsSectionHeader(lang.t("Recent Connection Events", zh: "最近连接事件"))
                    }
                    .listRowBackground(palette.settingsCard)
                }
            } else {
                Text(lang.t("Device not found", zh: "设备不存在"))
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity)
                    .listRowInsets(DiagnosticsMetrics.rowInsets)
                    .listRowBackground(palette.settingsCard)
            }
        }
        .id(store.connectionGeneration)
        .id(nodeID)
    }

    @ViewBuilder private func activeProbe(_ check: DiagnosticCheckItem, device: DiagnosticDevice) -> some View {
        // The runner also performs non-network checks. Only expose the three route steps.
        switch check.id {
        case "connection":
            let detail = device.isUplink
                ? lang.t("Paired Uplink client ready over relay.", zh: "已配对，Uplink 中继客户端就绪。")
                : lang.t("Paired Mac client ready · \(device.route(in: lang))", zh: check.detail)
            probeRow(lang.t("Local connection", zh: check.title), detail: check.status == .passed ? detail : check.detail,
                     status: check.status, latencyMs: check.latencyMs)
        case "snapshot":
            let detail: String = switch check.status {
            case .pending, .running: ""
            case .passed: lang.t("Snapshot refreshed.", zh: check.detail)
            case .failed: store.localizedConnectionDiagnosis(in: lang)?.cause ?? check.detail
            case .warning: lang.t(check.latencyMs == nil ? "Refresh or cache repair in progress." : "No new snapshot received.",
                                  zh: check.detail)
            }
            probeRow(lang.t("Latency and snapshot refresh", zh: check.title), detail: detail,
                     status: check.status, latencyMs: check.latencyMs)
        case "hub":
            let detail: String = switch check.status {
            case .pending, .running: ""
            case .passed: lang.t("Hub diagnostics received.", zh: check.detail)
            case .failed: lang.t("Hub diagnostics request failed.", zh: check.detail)
            case .warning: lang.t("Hub diagnostics unavailable.", zh: "此设备暂未提供 Hub 诊断接口。")
            }
            probeRow(lang.t("Hub diagnostics", zh: check.title), detail: detail,
                     status: check.status, latencyMs: check.latencyMs)
        default:
            EmptyView()
        }
    }

    private func remoteProbe(_ device: DiagnosticDevice, result: ProbeResult?) -> some View {
        let title = device.isUplink ? lang.t("Relay (443/WSS)", zh: "中继通路 (443/WSS)")
                                    : lang.t("Mac Hub Health", zh: "Mac Hub 健康检查")
        guard let result else {
            return probeRow(title, detail: lang.t("Checking…", zh: "检测中…"), status: .running)
        }
        let status: DiagnosticCheckStatus = result.timedOut ? .failed : (result.host?.supportsCore == false ? .warning : .passed)
        return probeRow(title, detail: result.detail(in: lang), status: status, latencyMs: result.latencyMs)
    }

    private func probeRow(_ title: String, detail: String, status: DiagnosticCheckStatus, latencyMs: Int? = nil) -> some View {
        let tone: EloStatusDot.Tone = switch status {
        case .passed: .ok
        case .failed: .failed
        case .warning, .running, .pending: .waiting
        }
        return HStack(spacing: 12) {
            EloStatusDot(tone: tone, size: 7)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                if !detail.isEmpty {
                    Text(detail)
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 8)
            if status == .running {
                ProgressView().controlSize(.small)
            } else if status == .pending {
                Text("…").font(EloTypography.settingsValue).foregroundStyle(palette.secondary)
            } else if status == .failed {
                ProbeOutcomeLabel(text: "Timeout", failed: true)
            } else if let latencyMs {
                ProbeOutcomeLabel(text: "\(latencyMs) ms", failed: false)
            }
        }
        // A wrapped detail keeps 8pt of air from the hairlines; the usual two-line row still lands on 48pt.
        .padding(.vertical, 6)
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
        .listRowInsets(DiagnosticsMetrics.rowInsets)
    }

    /// `mono` marks machine identifiers (platform, versions); everything else reads as a plain value.
    private func info(_ title: String, _ value: String, mono: Bool = false) -> some View {
        LabeledContent {
            Text(value)
                .font(mono ? EloTypography.settingsMono : EloTypography.settingsValue.monospacedDigit())
                .foregroundStyle(palette.secondary)
                .multilineTextAlignment(.trailing)
        } label: {
            Text(title)
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
        }
        .listRowInsets(DiagnosticsMetrics.rowInsets)
    }
}

// MARK: - Shared row pieces

/// Row geometry for both diagnostics layers: the same card cadence as Connections & Devices.
private enum DiagnosticsMetrics {
    /// 14pt side padding; two-line rows land on 48pt.
    static let rowInsets = EdgeInsets(top: 2, leading: 14, bottom: 2, trailing: 14)
    /// Free-running text (log lines) that may wrap needs its own vertical air.
    static let textRowInsets = EdgeInsets(top: 8, leading: 14, bottom: 8, trailing: 14)
}

/// Trailing probe outcome shared by both layers: a quiet tabular value, or a compact red `Timeout` tag.
private struct ProbeOutcomeLabel: View {
    let text: String
    let failed: Bool
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        if failed {
            Text(text)
                .font(EloTypography.settingsBadge)
                .foregroundStyle(palette.bad)
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(palette.bad.opacity(0.12), in: Capsule())
                .fixedSize()
        } else {
            Text(text)
                .font(EloTypography.settingsValue.monospacedDigit())
                .foregroundStyle(palette.ink)
                .fixedSize()
        }
    }
}

// MARK: - Shared list lifecycle

private struct DiagnosticsList<Rows: View>: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var injectedDiscovery: NodeDiscoveryCoordinator?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @State private var run = DiagnosticsRun()
    @State private var retry = 0
    @State private var completed: Request?
    @State private var copyID: UUID?

    let nodeID: String?
    @ViewBuilder let rows: ([DiagnosticDevice], DiagnosticsRun) -> Rows

    private var discovery: NodeDiscoveryCoordinator { injectedDiscovery ?? .shared }

    private var devices: [DiagnosticDevice] {
        var nodes = discovery.catalog?.nodes ?? []
        if nodes.isEmpty, store.isRemote, let mac = store.macClient?.credentials {
            nodes = [PairedNode(mac: mac)]
        }
        if let nodeID {
            guard let node = nodes.first(where: { $0.id == nodeID }) else { return [] }
            nodes = [node]
        }
        return nodes.map { DiagnosticDevice(node: $0, store: store, discovery: discovery) }
    }

    private struct Request: Equatable {
        let ids: [String]
        let retry: Int
    }

    var body: some View {
        let targets = devices
        let request = Request(ids: targets.map(\.id), retry: retry)
        let probing = targets.contains { run.results[$0.id] == nil }
        let all = nodeID == nil
        let name = targets.first?.displayName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let title = name.isEmpty ? lang.t("Link Diagnostics", zh: "链路详情") : name
        let retest = all ? lang.t("Retest All", zh: "全部重测") : lang.t("Retest", zh: "重测")
        let copy = all ? lang.t("Copy All Diagnostics", zh: "复制全部诊断报告")
                       : lang.t("Copy This Device’s Report", zh: "复制此设备诊断报告")
        List {
            rows(targets, run)
            if !targets.isEmpty {
                Section {
                    Button {
                        UIPasteboard.general.string = run.report(for: targets, lang: lang)
                        MoshiHaptics.play(.buildSucceeded)
                        copyID = UUID()
                    } label: {
                        // No explicit colour: the label follows the list tint and dims while probing disables it.
                        Text(copyID == nil ? copy : lang.t("Copied Redacted Report", zh: "已复制脱敏诊断报告"))
                            .font(EloTypography.settingsButton)
                            .tracking(EloTypography.settingsRowTracking)
                            .frame(maxWidth: .infinity)
                            .contentShape(Rectangle())
                    }
                    .disabled(probing)
                    .listRowInsets(DiagnosticsMetrics.rowInsets)
                }
                .listRowBackground(palette.settingsCard)
            }
        }
        .eloSettingsListChrome()
        .listSectionSpacing(14)
        .navigationTitle(all ? lang.t("Connection Diagnostics", zh: "连接诊断") : title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    retry += 1
                } label: {
                    if probing {
                        ProgressView().controlSize(.small)
                    } else {
                        Text(retest)
                            .font(EloTypography.settingsButton)
                    }
                }
                .accessibilityLabel(retest)
                .disabled(probing || targets.isEmpty)
            }
        }
        .task(id: request) {
            // Returning from a single-device retest must not launch another scan of every device.
            guard !Task.isCancelled, completed != request else { return }
            completed = nil
            copyID = nil
            let next = DiagnosticsRun()
            run = next
            if discovery.catalog == nil {
                await discovery.reloadCatalog()
                guard !Task.isCancelled, request.ids == devices.map(\.id) else { return }
            }
            await next.probe(targets, store: store, discovery: discovery)
            if !Task.isCancelled { completed = request }
        }
        .task(id: copyID) {
            guard copyID != nil else { return }
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            copyID = nil
        }
    }
}

private struct DiagnosticDevice: Identifiable, Sendable {
    let node: PairedNode
    let displayName: String
    let active: Bool
    let isUplink: Bool
    let routeKind: TransportRouteStatus.Kind
    var id: String { node.id }

    @MainActor init(node: PairedNode, store: WorkspaceStore, discovery: NodeDiscoveryCoordinator) {
        self.node = node
        displayName = discovery.friendlyName(node, store: store)
        switch node.endpoint {
        case .mac(let mac):
            // A stale catalog can still refer to the previous Mac during re-pairing.
            active = store.isRemote && !store.isFederated && store.macClient?.credentials.deviceID == mac.deviceID
                && store.macClient?.credentials.fingerprint == mac.fingerprint
            isUplink = active && store.isUplink
            if active && store.activeRoute.kind != .direct {
                routeKind = store.activeRoute.kind
            } else if mac.relay != nil {
                routeKind = .relay
            } else {
                routeKind = switch MacConnectionRoute.activeRouteLabel(for: mac.baseURL) {
                case "Tailscale": .tailscale
                case "LAN": .lan
                default: .direct
                }
            }
        case .uplink:
            active = false // Use the isolated per-host probe, never the Hub diagnostics runner.
            isUplink = true
            routeKind = .relay
        }
    }

    func route(in lang: ResolvedAppLanguage) -> String {
        switch routeKind {
        case .lan: lang.t("LAN", zh: "局域网")
        case .direct: lang.t("Direct", zh: "直连")
        case .tailscale: "Tailscale"
        case .relay: lang.t("Relay", zh: "中继")
        }
    }
}

private struct ProbeResult {
    let latencyMs: Int?
    let timedOut: Bool
    var host: RelayDiscoveredHost?

    func label(in lang: ResolvedAppLanguage) -> String {
        if timedOut { return "Timeout" }
        return latencyMs.map { "\($0) ms" } ?? lang.t("Online", zh: "在线")
    }

    func detail(in lang: ResolvedAppLanguage) -> String {
        guard let host else {
            return timedOut ? lang.t("No response", zh: "无响应") : lang.t("Online", zh: "在线")
        }
        if host.identityConflict { return lang.t("Relay identity conflict", zh: "中继身份冲突") }
        if host.status == "revoked" { return lang.t("Access revoked", zh: "授权已撤销") }
        if host.online && timedOut { return lang.t("Relay online · No Core response", zh: "中继在线 · Core 无响应") }
        let presence = host.online ? lang.t("Online", zh: "在线") : lang.t("Offline", zh: "离线")
        let core = switch host.supportsCore {
        case true: lang.t("Core enabled", zh: "Core 已启用")
        case false: lang.t("Core disabled", zh: "Core 未启用")
        case nil: lang.t("Core status unknown", zh: "Core 状态未知")
        }
        return "\(presence) · \(core)"
    }
}

// MARK: - One run per connection and selection

@MainActor @Observable private final class DiagnosticsRun {
    let runner = ConnectionDiagnosticsRunner()
    private(set) var results: [String: ProbeResult] = [:]
    private var activeReport: [String] = []

    func probe(_ devices: [DiagnosticDevice], store: WorkspaceStore, discovery: NodeDiscoveryCoordinator) async {
        let generation = store.connectionGeneration
        await withTaskGroup(of: Void.self) { group in
            for device in devices where device.active || !device.isUplink {
                group.addTask {
                    await self.probe(device, store: store, discovery: discovery, generation: generation)
                }
            }

            // All Space nodes share one roster read. Its duration is not a device latency.
            let uplinks = devices.filter { !$0.active && $0.isUplink }
            guard !Task.isCancelled, !uplinks.isEmpty else { return }
            await discovery.refreshRosterAndPresence(store: store)
            guard !Task.isCancelled, generation == store.connectionGeneration else { return }
            for device in uplinks {
                group.addTask {
                    await self.probe(device, store: store, discovery: discovery, generation: generation)
                }
            }
        }
    }

    private func probe(_ device: DiagnosticDevice, store: WorkspaceStore, discovery: NodeDiscoveryCoordinator,
                       generation: UUID) async {
        guard !Task.isCancelled, generation == store.connectionGeneration else { return }
        let result: ProbeResult
        if device.active, let client = store.macClient {
            async let direct: Void = client.probeDirectNow()
            await runner.run(store: store)
            await direct
            guard !Task.isCancelled, generation == store.connectionGeneration else { return }
            let snapshot = runner.checks.first { $0.id == "snapshot" }
            let synced = snapshot?.status == .passed
            let reachable = synced || runner.hubDiagnostics != nil ||
                (snapshot?.status == .warning && store.connectionError == nil &&
                 (store.lastSyncedAt != nil || store.isEventStreamConnected))
            result = ProbeResult(latencyMs: synced ? snapshot?.latencyMs : nil, timedOut: !reachable)

            // Freeze the redacted events with this pairing. Omit the runner's header and Wave command lists.
            let report = runner.formattedRedactedReport(connectionLogLines: store.connectionLog.lines)
            activeReport = report.components(separatedBy: "\n").dropFirst().filter { !$0.hasPrefix("Wave ") }
        } else {
            let host = discovery.discoveredHost(for: device.node)
            result = await healthProbe(device, catalog: discovery.catalog, host: host)
        }
        guard !Task.isCancelled, generation == store.connectionGeneration else { return }
        results[device.id] = result
    }

    private func healthProbe(_ device: DiagnosticDevice, catalog: NodeCatalog?, host: RelayDiscoveredHost?) async -> ProbeResult {
        if device.isUplink && host?.isCoreReadyOnline != true {
            let online = host?.online == true && host?.identityConflict == false && host?.status != "revoked"
            return ProbeResult(latencyMs: nil, timedOut: !online, host: host)
        }
        // A temporary client checks /v1/health without activating the device or syncing its workspace.
        do {
            guard let catalog else { throw UplinkSpaceError.unknownNode }
            let client = try catalog.makeClient(for: device.id, requestTimeout: 5)
            let start = ContinuousClock.now
            _ = try await client.protocolCompatibility()
            let elapsed = start.duration(to: .now).components
            let ms = Int(elapsed.seconds * 1_000 + elapsed.attoseconds / 1_000_000_000_000_000)
            return ProbeResult(latencyMs: ms, timedOut: false, host: host)
        } catch {
            return ProbeResult(latencyMs: nil, timedOut: true, host: host)
        }
    }

    func report(for devices: [DiagnosticDevice], lang: ResolvedAppLanguage) -> String {
        // Use ordinal labels only. Device names, IDs, addresses and raw probe errors are private.
        var lines = [lang.t("ELO Connection Diagnostics (redacted)", zh: "ELO 连接诊断（已脱敏）")]
        for (index, device) in devices.enumerated() {
            guard let result = results[device.id] else { continue }
            let kind = device.isUplink ? "Uplink" : "Mac"
            let active = device.active ? lang.t(" (active)", zh: "（当前）") : ""
            lines.append("#\(index + 1) \(kind)\(active) · \(device.route(in: lang)) · \(result.label(in: lang))")
            if result.host != nil { lines.append(result.detail(in: lang)) }
        }
        if devices.contains(where: \.active), !activeReport.isEmpty {
            lines.append("")
            lines.append(contentsOf: activeReport)
        }
        return lines.joined(separator: "\n")
    }
}

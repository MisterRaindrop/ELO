import SwiftUI
import MoshiCore
import struct MoshiCore.Host

struct SettingsCloudView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var page = SettingsPageState()
    @State private var source: SettingsConnection?
    @State private var snapshot: MobileRuntimeControlsSnapshot?
    @State private var busyActions: [String: CloudVmAction] = [:]
    @State private var statusOverrides: [String: String] = [:]

    /// Compact capsule action (Start / Wake / Stop) inside a VM row: 12pt Medium.
    private static let compactAction = Font.system(size: 12, weight: .medium)

    init() {}

    private var connection: SettingsConnection {
        SettingsConnection(store, capability: "mobile:runtime-controls-get")
    }

    private var canManageVMs: Bool {
        source == connection && store.capabilities.contains("mobile:cloud-vm-action")
    }

    var body: some View {
        let hosts = store.snapshot.hosts.filter { $0.environmentKind == "cloud" }
        List {
            Section {
                if hosts.isEmpty {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(lang.t("No cloud environments connected", zh: "暂未接入云端编码环境"))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                        Text(lang.t(
                            "Connect Codex Cloud or another cloud environment on your host to see it here automatically.",
                            zh: "在宿主端接入 Codex Cloud 或其他云端环境后将自动同步到这里"
                        ))
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.secondary)
                        .lineSpacing(1)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 3)
                    .accessibilityElement(children: .combine)
                } else {
                    ForEach(hosts) { host in
                        environmentRow(host)
                    }
                }
            } header: {
                EloSettingsSectionHeader(lang.t("Cloud Environments", zh: "云端编码环境"))
            }
            .listRowBackground(palette.settingsCard)

            Section {
                sandboxRows
            } header: {
                EloSettingsSectionHeader(lang.t("Cloud VM Sandboxes", zh: "Cloud VM 远程沙箱"))
            }
            .listRowBackground(palette.settingsCard)
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("Cloud", zh: "云端"))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: store.connectionGeneration) { await loadControls() }
        .onChange(of: connection.canRead) { _, _ in
            // Capabilities can arrive with the first sync after pairing.
            Task { await loadControls() }
        }
        .refreshable {
            page.actionError = nil
            await store.refreshRemote()
            await loadControls()
        }
        .task(id: page.noticeID) {
            guard let id = page.noticeID else { return }
            do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
            if page.noticeID == id { page.notice = nil }
        }
    }

    private func environmentRow(_ host: Host) -> some View {
        let provider = (host.provider ?? "Cloud").trimmingCharacters(in: .whitespacesAndNewlines)
        let state = host.online ? lang.t("Online", zh: "在线") : lang.t("Offline", zh: "离线")
        return HStack(spacing: 12) {
            switch provider.lowercased() {
            case "codex", "claude", "gemini", "antigravity":
                MoshiAgentBrandIcon(agentType: provider, size: 18)
                    .frame(width: 22, height: 22)
            default:
                EloSettingsLineIcon(kind: .cloud)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(host.name)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                HStack(spacing: 5) {
                    Circle()
                        .fill(host.online ? palette.dotOk : palette.dotOff)
                        .frame(width: 6, height: 6)
                        .accessibilityHidden(true)
                    Text("\(state) · \(provider.isEmpty ? "Cloud" : provider)")
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var sandboxRows: some View {
        if !store.isRemote || (!connection.canRead && !store.hasCompletedInitialSync) {
            Text(lang.t("Connect to a host to manage Cloud VM sandboxes", zh: "连接主机后可管理 Cloud VM 远程沙箱"))
                .font(EloTypography.settingsValue)
                .foregroundStyle(palette.secondary)
        } else if !connection.canRead {
            Text(lang.t("Cloud VM is unavailable on this host", zh: "当前主机暂不支持 Cloud VM"))
                .font(EloTypography.settingsValue)
                .foregroundStyle(palette.secondary)
        } else if source == connection, let snapshot {
            if let error = page.actionError {
                Label(error, systemImage: "exclamationmark.circle")
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.bad)
            }
            if let notice = page.notice {
                Label(notice, systemImage: "checkmark.circle")
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.ok)
            }
            if snapshot.cloudVms.isEmpty {
                Text(lang.t("No Cloud VM instances", zh: "暂无 Cloud VM 实例"))
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.secondary)
            } else {
                ForEach(snapshot.cloudVms) { vm in
                    vmRow(vm)
                }
            }
        } else if source == connection, let error = page.loadError {
            HStack(spacing: 10) {
                Text(error)
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.bad)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Button(lang.t("Retry", zh: "重试")) {
                    Task { await loadControls() }
                }
                .font(EloTypography.settingsButton)
                .buttonStyle(.borderless)
                .tint(palette.ink)
            }
        } else {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small).tint(palette.secondary)
                Text(lang.t("Loading Cloud VMs…", zh: "正在读取 Cloud VM…"))
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.secondary)
            }
        }
    }

    private func vmRow(_ vm: MobileCloudVmSummary) -> some View {
        let scope = connection
        let status = vmStatus(statusOverrides[vm.id] ?? vm.status)
        let name = vm.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? vm.id : vm.name
        let provider = vm.provider.trimmingCharacters(in: .whitespacesAndNewlines)
        let details = VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 7) {
                EloStatusDot(tone: status.tone)
                Text(name)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                if !provider.isEmpty {
                    Text(provider)
                        .font(EloTypography.settingsBadge)
                        .foregroundStyle(palette.ink2)
                        .lineLimit(1)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(palette.fill, in: Capsule())
                }
            }
            HStack(spacing: 6) {
                Text(status.label).font(EloTypography.settingsSubtitle)
                if let path = shortPath(vm.worktreePath) {
                    Text(path)
                        .font(EloTypography.settingsMono)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .foregroundStyle(palette.secondary)
            // Sits under the name: status dot (7.5) + spacing (7).
            .padding(.leading, 14.5)
        }
        .accessibilityElement(children: .combine)

        let controls = HStack(spacing: 8) {
            ForEach(status.actions, id: \.self) { action in
                Button {
                    Haptics.tap()
                    Task {
                        guard scope == connection else { return }
                        await perform(action, on: vm, name: name)
                    }
                } label: {
                    HStack(spacing: 5) {
                        if busyActions[vm.id] == action {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(action == .stop ? palette.ink : palette.onAccent)
                        }
                        Text(action.title(in: lang))
                            .font(Self.compactAction)
                    }
                    .foregroundStyle(action == .stop ? palette.ink : palette.onAccent)
                    .padding(.horizontal, 12)
                    .frame(minWidth: 44, minHeight: 28)
                    .background(action == .stop ? palette.fill : palette.accent, in: Capsule())
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(action.title(in: lang)) \(name)")
                .accessibilityIdentifier("settings.cloud.vm.\(vm.id).\(action.rawValue)")
            }
        }
        .disabled(!canManageVMs || page.isLoading || busyActions[vm.id] != nil)
        .opacity(canManageVMs ? 1 : 0.5)

        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                details
                Spacer(minLength: 0)
                controls
            }
            VStack(alignment: .leading, spacing: 4) {
                details
                controls
            }
        }
    }

    private enum CloudVmAction: String, Hashable {
        case start, wake, stop

        func title(in lang: ResolvedAppLanguage) -> String {
            switch self {
            case .start: lang.t("Start", zh: "启动")
            case .wake: lang.t("Wake", zh: "唤醒")
            case .stop: lang.t("Stop", zh: "停止")
            }
        }
    }

    private func vmStatus(_ raw: String) -> (label: String, tone: EloStatusDot.Tone, actions: [CloudVmAction]) {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        switch value.lowercased() {
        case "running", "online", "active", "ready":
            return (lang.t("Running", zh: "运行中"), .ok, [.stop])
        case "hibernated", "sleeping", "suspended":
            return (lang.t("Hibernated", zh: "已休眠"), .waiting, [.wake, .stop])
        case "stopped", "paused", "idle", "exited":
            return (lang.t("Stopped", zh: "已停止"), .off, [.start])
        case "error", "failed", "crashed", "unhealthy":
            return (lang.t("Error", zh: "异常"), .failed, [.start, .stop])
        case "starting", "waking", "provisioning", "creating":
            return (lang.t("Starting", zh: "启动中"), .running, [.stop])
        case "stopping", "hibernating", "suspending":
            return (lang.t("Stopping", zh: "停止中"), .running, [.start])
        default:
            return (value.isEmpty ? lang.t("Unknown", zh: "未知") : value, .off, [.start, .stop])
        }
    }

    private func shortPath(_ raw: String?) -> String? {
        guard let path = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !path.isEmpty else { return nil }
        let parts = path.split(separator: "/")
        return parts.count > 2 ? "…/" + parts.suffix(2).joined(separator: "/") : path
    }

    private func loadControls() async {
        if source != connection {
            source = connection
            page.reset()
            snapshot = nil
            busyActions.removeAll()
            statusOverrides.removeAll()
        }
        guard connection.canRead, busyActions.isEmpty else { return }
        if let loaded = await page.load(
            hasSnapshot: snapshot != nil, connection: { connection }, fetch: store.fetchMobileRuntimeControls
        ) {
            snapshot = loaded
            statusOverrides.removeAll()
        }
    }

    private func perform(_ action: CloudVmAction, on vm: MobileCloudVmSummary, name: String) async {
        guard !Task.isCancelled, canManageVMs, !page.isLoading, busyActions[vm.id] == nil else { return }
        let scope = connection
        busyActions[vm.id] = action
        page.actionError = nil
        page.notice = nil
        do {
            let result = try await store.performMobileCloudVmAction(vmID: vm.id, action: action.rawValue)
            guard scope == connection else { return }
            let message = result.message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if result.ok {
                let status = result.status.trimmingCharacters(in: .whitespacesAndNewlines)
                statusOverrides[result.vmId] = status.isEmpty ? vm.status : status
                Haptics.success()
                page.showNotice(message.isEmpty
                    ? lang.t("Sent \(action.rawValue) request for \(name)", zh: "已请求\(action.title(in: lang)) \(name)")
                    : message)
            } else {
                Haptics.warning()
                page.actionError = message.isEmpty
                    ? lang.t("Failed to \(action.rawValue) \(name)", zh: "\(action.title(in: lang)) \(name) 失败")
                    : message
            }
        } catch {
            guard scope == connection else { return }
            Haptics.warning()
            page.actionError = error.localizedDescription
        }
        busyActions[vm.id] = nil
        // Reconcile concurrent actions in one fetch, retaining reported statuses if it fails.
        if busyActions.isEmpty, !statusOverrides.isEmpty {
            await loadControls()
        }
    }
}

struct SettingsAboutHubView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    init() {}

    private var appVersion: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        return build.map { "\(version) (\($0))" } ?? version
    }

    var body: some View {
        let warning = store.persistenceError != nil
        List {
            Section {
                NavigationLink {
                    CacheRecoveryView()
                        .toolbar(.visible, for: .navigationBar)
                } label: {
                    HStack(spacing: 12) {
                        EloSettingsLineIcon(kind: .drive)
                        rowTitle(lang.t("Storage & Cache", zh: "本机存储与缓存"))
                        Spacer(minLength: 8)
                        Text(warning ? lang.t("Needs Attention", zh: "需要检查") : lang.t("Healthy", zh: "正常"))
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(warning ? palette.need : palette.secondary)
                            .lineLimit(1)
                    }
                }
                .accessibilityIdentifier("settings.storage")

                NavigationLink {
                    GhosttyLicenseView()
                        .toolbar(.visible, for: .navigationBar)
                } label: {
                    HStack(spacing: 12) {
                        rowTitle(lang.t("Open Source Licenses", zh: "开源许可"))
                        Spacer(minLength: 8)
                        Text("Ghostty · MIT")
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }

                LabeledContent {
                    Text(appVersion)
                        .font(EloTypography.settingsMono)
                        .foregroundStyle(palette.secondary)
                } label: {
                    rowTitle(lang.t("Version", zh: "版本号"))
                }
            } header: {
                EloSettingsSectionHeader(lang.t("Device & App", zh: "本机与应用"))
            }
            .listRowBackground(palette.settingsCard)
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("About", zh: "关于"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func rowTitle(_ title: String) -> some View {
        Text(title)
            .font(EloTypography.settingsRow)
            .tracking(EloTypography.settingsRowTracking)
            .foregroundStyle(palette.ink)
    }
}

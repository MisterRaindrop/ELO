import SwiftUI
import MoshiCore

/// Native iOS settings for Runtime Controls:
/// Account Auto-Failover on usage limits, Agent Auto-Hibernation policy,
/// and Cloud VM / remote sandbox lifecycle management synced with the paired Mac.
struct RuntimeControlsSettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var snapshot: MobileRuntimeControlsSnapshot?
    @State private var page = SettingsPageState()

    private var isSavingFailover: Bool { pendingFailoverValue != nil }
    @State private var pendingFailoverValue: Bool?
    @State private var isSavingHibernation = false
    @State private var busyVmActions: [String: CloudVmAction] = [:]
    @State private var vmStatusOverrides: [String: String] = [:]

    @State private var draftHibernationEnabled = false
    @State private var draftHibernationIdleMinutes = 30
    @State private var syncedHibernationEnabled = false
    @State private var syncedHibernationIdleMinutes = 30

    init() {}

    private var connectionKey: SettingsConnection {
        SettingsConnection(store, capability: "mobile:runtime-controls-get")
    }

    private var isMutating: Bool {
        isSavingFailover || isSavingHibernation || !busyVmActions.isEmpty
    }

    private var hasHibernationChanges: Bool {
        draftHibernationEnabled != syncedHibernationEnabled
            || draftHibernationIdleMinutes != syncedHibernationIdleMinutes
    }

    var body: some View {
        SyncedSettingsList(
            page: page, snapshot: snapshot,
            title: lang.t("Runtime Controls", zh: "运行与沙箱控制"),
            pairingHint: lang.t(
                "Connect to ELO on your Mac to manage account auto-failover, agent hibernation policies, and Cloud VM sandboxes.",
                zh: "配对并连接 Mac 端 ELO 后，即可管理账号额度自动故障转移、Agent 自动休眠策略及 Cloud VM 远程沙箱。"
            ),
            loadingTitle: lang.t("Loading runtime controls from Mac…", zh: "正在从 Mac 读取运行与沙箱控制…"),
            failureTitle: lang.t("Unable to Load Runtime Controls", zh: "无法读取运行控制设置"),
            saving: isMutating, refresh: loadControls,
            icon: { Image(systemName: "slider.horizontal.below.square.filled.and.square").font(.system(size: 32)) }
        ) { snapshot in
            accountFailoverSection(snapshot)
            if store.capabilities.contains("mobile:hibernation-policy-save") {
                agentHibernationSection
            } else {
                Section {
                    Text(lang.t("Agent hibernation controls are unavailable on this connection.", zh: "当前连接暂不支持配置 Agent 休眠。"))
                        .foregroundStyle(palette.secondary)
                        .listRowBackground(palette.card)
                }
            }
            cloudVmSection(snapshot)
        }
        .task(id: connectionKey) {
            page.reset()
            pendingFailoverValue = nil
            isSavingHibernation = false
            busyVmActions.removeAll()
            snapshot = nil
            vmStatusOverrides = [:]
            await loadControls()
        }
    }

    // MARK: - Section 1: Account Auto-Failover

    private func accountFailoverSection(_ snapshot: MobileRuntimeControlsSnapshot) -> some View {
        let currentValue = pendingFailoverValue ?? snapshot.autoFailoverOnUsageLimit

        return Section {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(lang.t("Auto-Failover on Usage Limit", zh: "额度触顶自动切换备用账号"))
                        .font(.body)
                        .foregroundStyle(palette.ink)
                    Text(lang.t(
                        "Switch seamlessly when the active account hits quota limits.",
                        zh: "当前账号触发额度上限时自动接续至健康备用账号。"
                    ))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 8)

                Toggle(
                    "",
                    isOn: Binding(
                        get: { currentValue },
                        set: { next in
                            guard next != currentValue else { return }
                            Haptics.select()
                            Task { await updateAccountFailover(next) }
                        }
                    )
                )
                .labelsHidden()
                .tint(palette.ok)
                .disabled(isSavingFailover || isSavingHibernation || page.isLoading || !store.capabilities.contains("mobile:account-failover-set"))
                .accessibilityLabel(lang.t("Auto-Failover on Usage Limit", zh: "额度触顶自动切换备用账号"))
                .accessibilityIdentifier("runtimeControls.autoFailoverToggle")
            }
            .padding(.vertical, 2)
            .listRowBackground(palette.card)
        } header: {
            ListHeader(
                title: lang.t("Account Auto-Failover", zh: "账号额度故障转移"),
                detail: isSavingFailover ? lang.t("Saving…", zh: "保存中…") : nil
            )
        } footer: {
            Text(lang.t(
                "When your active account reaches its 5-hour or weekly usage limit, ELO automatically switches to the next healthy backup account so running agents keep working.",
                zh: "当当前账号触及 5 小时或周额度上限时，ELO 会自动切换到下一个健康的备用账号，保障长时间运行的任务不被中断。"
            ))
            .font(.caption)
            .foregroundStyle(palette.secondary)
        }
    }

    // MARK: - Section 2: Agent Auto-Hibernation

    private var agentHibernationSection: some View {
        Section {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(lang.t("Auto-Hibernate Idle Agents", zh: "空闲自动休眠 Agent"))
                        .font(.body)
                        .foregroundStyle(palette.ink)
                    Text(lang.t(
                        "Suspend idle sessions to save Mac memory and sandbox resources.",
                        zh: "空闲一段时间后挂起会话，节省 Mac 内存与沙箱资源。"
                    ))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 8)

                Toggle(
                    "",
                    isOn: Binding(
                        get: { draftHibernationEnabled },
                        set: { next in
                            if next != draftHibernationEnabled {
                                Haptics.select()
                                draftHibernationEnabled = next
                            }
                        }
                    )
                )
                .labelsHidden()
                .tint(palette.ok)
                .disabled(isSavingHibernation || page.isLoading)
                .accessibilityLabel(lang.t("Auto-Hibernate Idle Agents", zh: "空闲自动休眠 Agent"))
                .accessibilityIdentifier("runtimeControls.hibernationToggle")
            }
            .padding(.vertical, 2)
            .listRowBackground(palette.card)

            hibernationStepperRow

            if hasHibernationChanges || isSavingHibernation {
                VStack(spacing: 8) {
                    Button {
                        Haptics.tap()
                        Task { await saveHibernationPolicy() }
                    } label: {
                        HStack(spacing: 8) {
                            if isSavingHibernation {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(palette.onAccent)
                            }
                            Text(isSavingHibernation
                                 ? lang.t("Saving Policy…", zh: "正在保存策略…")
                                 : lang.t("Save Hibernation Policy", zh: "保存休眠策略"))
                        }
                    }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .disabled(!hasHibernationChanges || isSavingHibernation || page.isLoading)
                    .accessibilityIdentifier("runtimeControls.saveHibernationButton")
                }
                .padding(.vertical, 4)
                .listRowBackground(palette.card)
            }
        } header: {
            ListHeader(
                title: lang.t("Agent Auto-Hibernation", zh: "Agent 自动休眠"),
                detail: hasHibernationChanges
                    ? lang.t("Unsaved", zh: "未保存")
                    : (isSavingHibernation ? lang.t("Saving…", zh: "保存中…") : nil)
            )
        } footer: {
            Text(lang.t(
                "Idle agent sessions hibernate automatically after the timeout above (5 min – 24h) and resume transparently when you send a new message.",
                zh: "Agent 空闲超过设定时长（5 分钟至 24 小时）后将自动休眠；下次发送消息或手动唤醒时会自动恢复。"
            ))
            .font(.caption)
            .foregroundStyle(palette.secondary)
        }
    }

    private var hibernationStepperRow: some View {
        let primaryText = formattedIdleDuration(draftHibernationIdleMinutes)
        let secondaryMinutes = draftHibernationIdleMinutes >= 60
            ? lang.t("\(draftHibernationIdleMinutes) min", zh: "\(draftHibernationIdleMinutes) 分钟")
            : nil

        return HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(lang.t("Idle Timeout", zh: "空闲超时阈值"))
                    .font(.body)
                    .foregroundStyle(draftHibernationEnabled ? palette.ink : palette.secondary)
                HStack(spacing: 6) {
                    Text(primaryText)
                        .font(.subheadline.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(draftHibernationEnabled ? palette.ink2 : palette.secondary)
                    if let secondaryMinutes {
                        Text("· \(secondaryMinutes)")
                            .font(.caption)
                            .monospacedDigit()
                            .foregroundStyle(palette.secondary)
                    }
                }
            }

            Spacer(minLength: 8)

            Stepper(
                "",
                value: Binding(
                    get: { draftHibernationIdleMinutes },
                    set: { next in
                        let clamped = min(max(next, 5), 1440)
                        if clamped != draftHibernationIdleMinutes {
                            Haptics.select()
                            draftHibernationIdleMinutes = clamped
                        }
                    }
                ),
                in: 5...1440,
                step: 5
            )
            .labelsHidden()
            .tint(palette.ink)
            .disabled(isSavingHibernation || page.isLoading)
            .accessibilityLabel(lang.t("Idle Timeout", zh: "空闲超时阈值"))
            .accessibilityValue(primaryText)
            .accessibilityIdentifier("runtimeControls.hibernationStepper")
        }
        .padding(.vertical, 2)
        .listRowBackground(palette.card)
    }

    // MARK: - Section 3: Cloud VM & Sandboxes

    private func cloudVmSection(_ snapshot: MobileRuntimeControlsSnapshot) -> some View {
        Section {
            if snapshot.cloudVms.isEmpty {
                cloudVmEmptyStateRow(available: snapshot.cloudVmAvailable)
            } else {
                ForEach(snapshot.cloudVms, id: \.id) { vm in
                    cloudVmRow(vm)
                }
            }
        } header: {
            ListHeader(
                title: lang.t("Cloud VM & Sandboxes", zh: "Cloud VM 与远程沙箱"),
                detail: snapshot.cloudVms.isEmpty ? nil : "\(snapshot.cloudVms.count)"
            )
        } footer: {
            if !snapshot.cloudVms.isEmpty {
                Text(lang.t(
                    "Start, wake, or stop remote Cloud VM sandboxes managed by your paired Mac.",
                    zh: "可直接远程启动、唤醒或停止由 Mac 端 ELO 托管的 Cloud VM 沙箱实例。"
                ))
                .font(.caption)
                .foregroundStyle(palette.secondary)
            }
        }
    }

    private func cloudVmEmptyStateRow(available: Bool) -> some View {
        VStack(spacing: 10) {
            Image(systemName: available ? "cloud" : "server.rack")
                .font(.system(size: 28, weight: .regular))
                .foregroundStyle(palette.secondary)
                .accessibilityHidden(true)
            Text(available
                 ? lang.t("No Cloud VMs Active", zh: "暂无 Cloud VM 实例")
                 : lang.t("Cloud VM Not Configured", zh: "尚未配置 Cloud VM"))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ink)
            Text(available
                ? lang.t("Provision a VM on your Mac to see it here.", zh: "在 Mac 上创建云虚拟机后即可在此查看。")
                : lang.t("Cloud VM lifecycle controls are unavailable on this Mac.", zh: "此 Mac 暂未提供云虚拟机生命周期控制。"))
            .font(.footnote)
            .foregroundStyle(palette.secondary)
            .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 18)
        .listRowBackground(palette.card)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("runtimeControls.cloudVmEmptyState")
    }

    private func cloudVmRow(_ vm: MobileCloudVmSummary) -> some View {
        let effectiveStatus = vmStatusOverrides[vm.id] ?? vm.status
        let statusInfo = resolvedVmStatus(effectiveStatus)
        let activeAction = busyVmActions[vm.id]
        let isBusy = activeAction != nil
        let providerLabel = vm.provider.trimmingCharacters(in: .whitespacesAndNewlines)
        let shortPath = vm.worktreePath
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : shortenedWorktreePath($0) }
        let actions = contextualActions(for: statusInfo.kind)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                Circle()
                    .fill(statusInfo.dotColor)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)

                Text(vm.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? vm.id : vm.name)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                Spacer(minLength: 8)

                if !providerLabel.isEmpty {
                    Text(providerLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.ink2)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(palette.fill, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
                        .lineLimit(1)
                }
            }

            HStack(spacing: 8) {
                Text(statusInfo.label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.secondary)

                if let shortPath {
                    Text("·")
                        .font(.caption)
                        .foregroundStyle(palette.faint)
                        .accessibilityHidden(true)
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                            .accessibilityHidden(true)
                        Text(shortPath)
                            .font(.caption.monospaced())
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
            }

            if !actions.isEmpty {
                HStack(spacing: 8) {
                    ForEach(actions, id: \.self) { action in
                        cloudVmActionButton(
                            vm: vm,
                            action: action,
                            isPrimary: action == actions.first && action != .stop,
                            isRunningThisAction: activeAction == action,
                            isDisabled: isBusy || page.isLoading || !store.capabilities.contains("mobile:cloud-vm-action")
                        )
                    }
                }
            }
        }
        .padding(.vertical, 6)
        .listRowBackground(palette.card)
        .accessibilityIdentifier("runtimeControls.cloudVm.\(vm.id)")
    }

    private func cloudVmActionButton(
        vm: MobileCloudVmSummary,
        action: CloudVmAction,
        isPrimary: Bool,
        isRunningThisAction: Bool,
        isDisabled: Bool
    ) -> some View {
        let foreground: Color = {
            if isPrimary {
                return isDisabled && !isRunningThisAction ? palette.secondary : palette.onAccent
            }
            return isDisabled && !isRunningThisAction ? palette.secondary : palette.ink
        }()
        let background: Color = {
            if isPrimary {
                return isDisabled && !isRunningThisAction ? palette.fill : palette.accent
            }
            return palette.fill
        }()

        return Button {
            Haptics.tap()
            Task { await performVmAction(vm: vm, action: action) }
        } label: {
            HStack(spacing: 6) {
                if isRunningThisAction {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(foreground)
                } else {
                    Image(systemName: action.symbolName)
                        .font(.caption.weight(.semibold))
                }
                Text(isRunningThisAction ? action.busyTitle(in: lang) : action.title(in: lang))
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, 12)
            .frame(minHeight: 32)
            .background(background, in: Capsule())
            .overlay {
                if !isPrimary {
                    Capsule().strokeBorder(palette.line, lineWidth: 0.75)
                }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel("\(action.title(in: lang)) \(vm.name)")
        .accessibilityIdentifier("runtimeControls.cloudVm.\(vm.id).\(action.rawValue)")
    }

    // MARK: - Formatting & Status Helpers

    private enum CloudVmAction: String, Hashable {
        case wake
        case start
        case stop

        var symbolName: String {
            switch self {
            case .wake: "bolt.fill"
            case .start: "play.fill"
            case .stop: "stop.fill"
            }
        }

        func title(in lang: ResolvedAppLanguage) -> String {
            switch self {
            case .wake: lang.t("Wake", zh: "唤醒")
            case .start: lang.t("Start", zh: "启动")
            case .stop: lang.t("Stop", zh: "停止")
            }
        }

        func busyTitle(in lang: ResolvedAppLanguage) -> String {
            switch self {
            case .wake: lang.t("Waking…", zh: "唤醒中…")
            case .start: lang.t("Starting…", zh: "启动中…")
            case .stop: lang.t("Stopping…", zh: "停止中…")
            }
        }

        func defaultSuccessNotice(vmName: String, in lang: ResolvedAppLanguage) -> String {
            switch self {
            case .wake: lang.t("Woke \(vmName)", zh: "已唤醒 \(vmName)")
            case .start: lang.t("Started \(vmName)", zh: "已启动 \(vmName)")
            case .stop: lang.t("Stopped \(vmName)", zh: "已停止 \(vmName)")
            }
        }

        func defaultFailureMessage(vmName: String, in lang: ResolvedAppLanguage) -> String {
            switch self {
            case .wake: lang.t("Failed to wake \(vmName)", zh: "唤醒 \(vmName) 失败")
            case .start: lang.t("Failed to start \(vmName)", zh: "启动 \(vmName) 失败")
            case .stop: lang.t("Failed to stop \(vmName)", zh: "停止 \(vmName) 失败")
            }
        }
    }

    private enum NormalizedVmStatus {
        case running
        case hibernated
        case stopped
        case error
        case starting
        case stopping
        case other
    }

    private struct CloudVmStatusDisplay {
        let kind: NormalizedVmStatus
        let dotColor: Color
        let label: String
    }

    private func resolvedVmStatus(_ raw: String) -> CloudVmStatusDisplay {
        let lowered = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch lowered {
        case "running", "online", "active", "ready":
            return CloudVmStatusDisplay(
                kind: .running,
                dotColor: palette.okDot,
                label: lang.t("Running", zh: "运行中")
            )
        case "hibernated", "sleeping", "suspended":
            return CloudVmStatusDisplay(
                kind: .hibernated,
                dotColor: palette.needDot,
                label: lang.t("Hibernated", zh: "已休眠")
            )
        case "stopped", "paused", "idle", "exited":
            return CloudVmStatusDisplay(
                kind: .stopped,
                dotColor: palette.needDot,
                label: lang.t("Stopped", zh: "已停止")
            )
        case "error", "failed", "crashed", "unhealthy":
            return CloudVmStatusDisplay(
                kind: .error,
                dotColor: palette.bad,
                label: lang.t("Error", zh: "异常")
            )
        case "starting", "waking", "provisioning", "creating":
            return CloudVmStatusDisplay(
                kind: .starting,
                dotColor: palette.runDot,
                label: lang.t("Starting", zh: "启动中")
            )
        case "stopping", "hibernating", "suspending":
            return CloudVmStatusDisplay(
                kind: .stopping,
                dotColor: palette.runDot,
                label: lang.t("Stopping", zh: "停止中")
            )
        default:
            let fallback = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return CloudVmStatusDisplay(
                kind: .other,
                dotColor: palette.runDot,
                label: fallback.isEmpty ? lang.t("Unknown", zh: "未知") : fallback.capitalized
            )
        }
    }

    private func contextualActions(for status: NormalizedVmStatus) -> [CloudVmAction] {
        switch status {
        case .running:
            return [.stop]
        case .hibernated:
            return [.wake, .stop]
        case .stopped:
            return [.start]
        case .error:
            return [.start, .stop]
        case .starting:
            return [.stop]
        case .stopping:
            return [.start]
        case .other:
            return [.start, .stop]
        }
    }

    private func formattedIdleDuration(_ minutes: Int) -> String {
        if minutes < 60 {
            return lang.t("\(minutes) min", zh: "\(minutes) 分钟")
        }
        let hours = minutes / 60
        let remainder = minutes % 60
        if remainder == 0 {
            return lang.t("\(hours)h", zh: "\(hours) 小时")
        }
        return lang.t("\(hours)h \(remainder)m", zh: "\(hours) 小时 \(remainder) 分钟")
    }

    private func shortenedWorktreePath(_ path: String) -> String {
        let components = path.split(separator: "/").map(String.init)
        guard components.count > 2 else { return path }
        return "…/\(components.suffix(2).joined(separator: "/"))"
    }

    // MARK: - Actions & Sync

    private func applySnapshot(_ loaded: MobileRuntimeControlsSnapshot, syncHibernationDrafts: Bool) {
        snapshot = loaded
        let clampedMinutes = min(max(loaded.hibernationIdleMinutes, 5), 1440)
        if syncHibernationDrafts || draftHibernationEnabled == syncedHibernationEnabled {
            draftHibernationEnabled = loaded.hibernationEnabled
        }
        if syncHibernationDrafts || draftHibernationIdleMinutes == syncedHibernationIdleMinutes {
            draftHibernationIdleMinutes = clampedMinutes
        }
        syncedHibernationEnabled = loaded.hibernationEnabled
        syncedHibernationIdleMinutes = clampedMinutes
    }

    private func loadControls() async {
        guard !isMutating, let loaded = await page.load(
            hasSnapshot: snapshot != nil, connection: { connectionKey }, fetch: store.fetchMobileRuntimeControls
        ) else { return }
        vmStatusOverrides = vmStatusOverrides.filter { busyVmActions[$0.key] != nil }
        applySnapshot(loaded, syncHibernationDrafts: !hasHibernationChanges || snapshot == nil)
    }

    private func updateAccountFailover(_ enabled: Bool) async {
        guard !isSavingFailover, !isSavingHibernation, !page.isLoading else { return }
        let scope = connectionKey
        pendingFailoverValue = enabled
        page.actionError = nil
        defer { if scope == connectionKey { pendingFailoverValue = nil } }
        do {
            let updated = try await store.setMobileAccountFailover(enabled)
            guard !Task.isCancelled, scope == connectionKey else { return }
            applySnapshot(updated, syncHibernationDrafts: !hasHibernationChanges)
            Haptics.success()
            page.showNotice(
                enabled
                    ? lang.t("Account auto-failover enabled", zh: "已开启账号额度自动故障转移")
                    : lang.t("Account auto-failover disabled", zh: "已关闭账号额度自动故障转移")
            )
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            Haptics.warning()
            page.actionError = error.localizedDescription
        }
    }

    private func saveHibernationPolicy() async {
        guard !isSavingFailover, !isSavingHibernation, !page.isLoading, hasHibernationChanges else { return }
        let scope = connectionKey
        isSavingHibernation = true
        page.actionError = nil
        defer { if scope == connectionKey { isSavingHibernation = false } }
        let enabledParam: Bool? = draftHibernationEnabled != syncedHibernationEnabled ? draftHibernationEnabled : nil
        let minutesParam: Int? = draftHibernationIdleMinutes != syncedHibernationIdleMinutes ? draftHibernationIdleMinutes : nil
        do {
            let updated = try await store.saveMobileHibernationPolicy(
                enabled: enabledParam,
                idleMinutes: minutesParam
            )
            guard !Task.isCancelled, scope == connectionKey else { return }
            applySnapshot(updated, syncHibernationDrafts: true)
            Haptics.success()
            page.showNotice(lang.t("Hibernation policy saved to Mac", zh: "Agent 自动休眠策略已同步至 Mac"))
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            Haptics.warning()
            page.actionError = error.localizedDescription
        }
    }

    private func performVmAction(vm: MobileCloudVmSummary, action: CloudVmAction) async {
        guard busyVmActions[vm.id] == nil, !page.isLoading else { return }
        let scope = connectionKey
        let displayName = vm.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? vm.id : vm.name
        busyVmActions[vm.id] = action
        page.actionError = nil
        defer { if scope == connectionKey { busyVmActions.removeValue(forKey: vm.id) } }
        do {
            let result = try await store.performMobileCloudVmAction(vmID: vm.id, action: action.rawValue)
            guard !Task.isCancelled, scope == connectionKey else { return }
            let trimmedMessage = result.message?.trimmingCharacters(in: .whitespacesAndNewlines)
            if result.ok {
                let updatedStatus = result.status.trimmingCharacters(in: .whitespacesAndNewlines)
                if !updatedStatus.isEmpty {
                    vmStatusOverrides[result.vmId] = updatedStatus
                }
                Haptics.success()
                if let trimmedMessage, !trimmedMessage.isEmpty {
                    page.showNotice(trimmedMessage)
                } else {
                    page.showNotice(action.defaultSuccessNotice(vmName: displayName, in: lang))
                }
                await refreshAfterVmAction(expectedScope: scope, vmIDs: [vm.id, result.vmId])
            } else {
                Haptics.warning()
                if let trimmedMessage, !trimmedMessage.isEmpty {
                    page.actionError = trimmedMessage
                } else {
                    page.actionError = action.defaultFailureMessage(vmName: displayName, in: lang)
                }
            }
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            Haptics.warning()
            page.actionError = error.localizedDescription
        }
    }

    private func refreshAfterVmAction(expectedScope: SettingsConnection, vmIDs: [String]) async {
        do {
            let loaded = try await store.fetchMobileRuntimeControls()
            guard !Task.isCancelled, expectedScope == connectionKey else { return }
            for id in vmIDs {
                vmStatusOverrides.removeValue(forKey: id)
            }
            applySnapshot(loaded, syncHibernationDrafts: !hasHibernationChanges)
        } catch {
            // Keep optimistic status override if background refresh fails; user can pull-to-refresh.
        }
    }
}

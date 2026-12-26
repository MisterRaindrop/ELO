import SwiftUI
import MoshiCore

/// Native iOS settings for #5 Bot Remote Control:
/// Emergency pause/resume all bots, Mac wake-lock & auto-resume flags,
/// and runaway execution budget limits synced with the paired Mac.
struct BotControlSettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var snapshot: MobileBotControlSnapshot?
    @State private var page = SettingsPageState()

    @State private var isTogglingPause = false
    @State private var isSavingRuntime = false
    @State private var isSavingBudget = false

    @State private var draftMaxRounds = 50
    @State private var draftMaxMinutes = 60
    @State private var draftMaxConcurrent = 3

    @State private var syncedMaxRounds = 50
    @State private var syncedMaxMinutes = 60
    @State private var syncedMaxConcurrent = 3

    init() {}

    private var connectionKey: SettingsConnection {
        SettingsConnection(store, capability: "mobile:bot-control-get")
    }

    private var isMutating: Bool {
        isTogglingPause || isSavingRuntime || isSavingBudget
    }

    private var canSave: Bool { store.capabilities.contains("mobile:bot-control-save") }
    private var canPause: Bool { store.capabilities.contains("mobile:bot-pause-all") }

    private var hasBudgetChanges: Bool {
        draftMaxRounds != syncedMaxRounds
            || draftMaxMinutes != syncedMaxMinutes
            || draftMaxConcurrent != syncedMaxConcurrent
    }

    var body: some View {
        // `SyncedSettingsList` pins the legacy backdrop and card colors, so this page lays out the
        // same pairing / loading / failure / feedback states on the unified Settings chrome itself.
        List {
            if !store.isRemote {
                pairingSection
            } else if let snapshot {
                feedbackSections
                statusBannerSection(snapshot)
                runtimeAndWakeSection(snapshot)
                budgetLimitsSection()
            } else if let message = page.loadError {
                loadFailureSection(message)
            } else if page.isLoading {
                loadingSection
            }
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("Bot Remote Control", zh: "Bot 远程控制"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                SettingsRefreshButton(
                    loading: page.isLoading, disabled: !store.isRemote || isMutating, refresh: loadControl
                )
            }
        }
        .refreshable { await loadControl() }
        .task(id: page.noticeID) {
            guard let id = page.noticeID else { return }
            do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
            guard page.noticeID == id else { return }
            withAnimation(.easeOut(duration: 0.2)) { page.notice = nil }
        }
        .task(id: connectionKey) {
            page.reset()
            isTogglingPause = false
            isSavingRuntime = false
            isSavingBudget = false
            snapshot = nil
            await loadControl()
        }
    }

    // MARK: - Pairing, Loading & Feedback States

    private var pairingSection: some View {
        Section {
            VStack(spacing: 10) {
                Image(systemName: "cpu")
                    .font(.system(size: 26, weight: .light))
                    .foregroundStyle(palette.secondary)
                    .accessibilityHidden(true)
                Text(lang.t("Pair Your Mac First", zh: "请先配对 Mac"))
                    .font(EloTypography.settingsTitle)
                    .tracking(EloTypography.settingsTitleTracking)
                    .foregroundStyle(palette.ink)
                Text(lang.t(
                    "Connect to ELO on your Mac to pause bots remotely, keep your Mac awake, and enforce execution budget limits.",
                    zh: "配对并连接 Mac 端 ELO 后，即可远程急停 Bot、保持 Mac 唤醒并调整防烧预算上限。"
                ))
                .font(EloTypography.settingsValue)
                .foregroundStyle(palette.secondary)
                .lineSpacing(2)
                .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
            .listRowBackground(palette.settingsCard)
        }
    }

    private func loadFailureSection(_ message: String) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(EloTypography.settingsRow)
                        .foregroundStyle(palette.need)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(lang.t("Unable to Load Bot Controls", zh: "无法读取 Bot 控制设置"))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                        Text(message)
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(palette.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Button(lang.t("Retry", zh: "重试")) {
                    Haptics.tap()
                    Task { await loadControl() }
                }
                .buttonStyle(PrimaryCapsuleStyle())
            }
            .padding(.vertical, 6)
            .listRowBackground(palette.settingsCard)
        }
    }

    private var loadingSection: some View {
        Section {
            HStack(spacing: 10) {
                ProgressView().controlSize(.small).tint(palette.secondary)
                Text(lang.t("Loading Bot controls from Mac…", zh: "正在从 Mac 读取 Bot 控制状态…"))
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(palette.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 6)
            .listRowBackground(palette.settingsCard)
        }
    }

    @ViewBuilder private var feedbackSections: some View {
        if let notice = page.notice {
            Section {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill").accessibilityHidden(true)
                    Text(notice)
                    Spacer(minLength: 8)
                }
                .font(EloTypography.settingsValue.weight(.medium))
                .foregroundStyle(palette.ok)
                .listRowBackground(palette.okBackground)
            }
        }
        if let error = page.actionError {
            Section {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .foregroundStyle(palette.bad)
                        .accessibilityHidden(true)
                    Text(error)
                        .foregroundStyle(palette.bad)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    Button { page.actionError = nil } label: {
                        Image(systemName: "xmark")
                            .font(EloTypography.settingsSubtitle.weight(.semibold))
                            .foregroundStyle(palette.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
                }
                .font(EloTypography.settingsValue)
                .listRowBackground(palette.badBackground)
            }
        }
    }

    // MARK: - Status Header & Emergency Pause

    private func statusBannerSection(_ snapshot: MobileBotControlSnapshot) -> some View {
        let isPaused = snapshot.pausedAll
        let activeCount = max(0, snapshot.activeExecutionCount)

        return Section {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(lang.t("Active Bot Executions", zh: "当前活跃执行"))
                            .font(EloTypography.settingsSubtitle.weight(.medium))
                            .foregroundStyle(palette.secondary)
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            Text("\(activeCount)")
                                .font(EloTypography.settingsMetric)
                                .foregroundStyle(palette.ink)
                            Text(activeCount == 1
                                 ? lang.t("unfinished task", zh: "个未完成任务")
                                 : lang.t("unfinished tasks", zh: "个未完成任务"))
                                .font(EloTypography.settingsSubtitle)
                                .foregroundStyle(palette.secondary)
                        }
                    }

                    Spacer(minLength: 8)

                    statusPill(paused: isPaused)
                }

                if !snapshot.botsEnabled {
                    HStack(alignment: .firstTextBaseline, spacing: 5) {
                        Image(systemName: "info.circle")
                            .accessibilityHidden(true)
                        Text(lang.t(
                            "Background bot automation is currently off on your Mac.",
                            zh: "Mac 端当前未开启 Bot 自动调度。"
                        ))
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
                }

                emergencyPauseButton(paused: isPaused)
            }
            .padding(.vertical, 4)
            .listRowBackground(palette.settingsCard)
        }
    }

    private func statusPill(paused: Bool) -> some View {
        let dotColor = paused ? palette.needDot : palette.okDot
        let textColor = paused ? palette.need : palette.ok
        let bgColor = paused ? palette.needBackground : palette.okBackground
        let label = paused
            ? lang.t("Paused", zh: "已暂停")
            : lang.t("Running", zh: "运行中")

        return HStack(spacing: 5) {
            Circle()
                .fill(dotColor)
                .frame(width: 6, height: 6)
                .accessibilityHidden(true)
            Text(label)
                .font(EloTypography.settingsBadge)
                .foregroundStyle(textColor)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(bgColor, in: Capsule())
        .overlay {
            if paused {
                Capsule().strokeBorder(palette.needLine, lineWidth: 0.75)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(lang.t("Bot status: \(label)", zh: "Bot 状态：\(label)"))
    }

    @ViewBuilder
    private func emergencyPauseButton(paused: Bool) -> some View {
        if paused {
            Button {
                Haptics.tap()
                Task { await togglePauseAll(nextPaused: false) }
            } label: {
                HStack(spacing: 7) {
                    if isTogglingPause {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.onAccent)
                    } else {
                        Image(systemName: "play.fill")
                    }
                    Text(isTogglingPause
                         ? lang.t("Resuming…", zh: "正在恢复…")
                         : lang.t("Resume All Bots", zh: "恢复全部 Bot 运行"))
                }
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(isMutating || !canPause)
        } else {
            Button {
                Haptics.warning()
                Task { await togglePauseAll(nextPaused: true) }
            } label: {
                HStack(spacing: 7) {
                    if isTogglingPause {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.bad)
                    } else {
                        Image(systemName: "pause.circle.fill")
                    }
                    Text(isTogglingPause
                         ? lang.t("Pausing…", zh: "正在暂停…")
                         : lang.t("Emergency Pause All Bots", zh: "紧急暂停全部 Bot"))
                }
                .font(EloTypography.settingsButton)
                .frame(maxWidth: .infinity, minHeight: 42)
                .foregroundStyle(palette.bad)
                .background(palette.needBackground, in: Capsule())
                .overlay(Capsule().strokeBorder(palette.needLine, lineWidth: 0.75))
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .opacity(isMutating ? 0.6 : 1)
            .disabled(isMutating || !canPause)
        }
    }

    // MARK: - Section 1: Runtime & Wake Lock

    private func runtimeAndWakeSection(_ snapshot: MobileBotControlSnapshot) -> some View {
        Section {
            runtimeToggleRow(
                title: lang.t("Keep Mac Awake", zh: "保持 Mac 唤醒"),
                caption: lang.t(
                    "Prevents your Mac from sleeping while you're away on iPhone so remote tasks stay alive.",
                    zh: "外出用 iPhone 远程协作时阻止 Mac 自动休眠，避免长任务中断。"
                ),
                isOn: Binding(
                    get: { snapshot.keepMacAwake },
                    set: { next in
                        Task {
                            await saveRuntimeFlags(
                                keepMacAwake: next,
                                notice: next
                                    ? lang.t("Mac wake lock enabled", zh: "已开启保持 Mac 唤醒")
                                    : lang.t("Mac wake lock disabled", zh: "已关闭保持 Mac 唤醒")
                            )
                        }
                    }
                )
            )

            runtimeToggleRow(
                title: lang.t("Resume Work After Restart", zh: "重启后自动继续工作"),
                caption: lang.t(
                    "Automatically resumes interrupted background tasks after ELO or Mac restarts.",
                    zh: "Mac 或 ELO 重启后，自动接续此前未完成的后台任务。"
                ),
                isOn: Binding(
                    get: { snapshot.resumeAfterRestart },
                    set: { next in
                        Task {
                            await saveRuntimeFlags(
                                resumeAfterRestart: next,
                                notice: next
                                    ? lang.t("Auto-resume after restart enabled", zh: "已开启重启后自动继续")
                                    : lang.t("Auto-resume after restart disabled", zh: "已关闭重启后自动继续")
                            )
                        }
                    }
                )
            )

            runtimeToggleRow(
                title: lang.t("Continue After Usage Reset", zh: "额度重置后自动继续"),
                caption: lang.t(
                    "Resumes quota-paused runs automatically once your usage window resets.",
                    zh: "触及额度上限暂停后，待配额窗口重置自动恢复执行。"
                ),
                isOn: Binding(
                    get: { snapshot.continueAfterUsageReset },
                    set: { next in
                        Task {
                            await saveRuntimeFlags(
                                continueAfterUsageReset: next,
                                notice: next
                                    ? lang.t("Auto-continue after usage reset enabled", zh: "已开启额度重置后自动继续")
                                    : lang.t("Auto-continue after usage reset disabled", zh: "已关闭额度重置后自动继续")
                            )
                        }
                    }
                )
            )
        } header: {
            EloSettingsSectionHeader(
                lang.t("Runtime & Wake Lock", zh: "运行与防休眠"),
                detail: isSavingRuntime ? lang.t("Saving…", zh: "保存中…") : nil
            )
        }
    }

    /// Row title + caption on the left, a label-less switch on the right; only the switch is disabled.
    private func runtimeToggleRow(title: String, caption: String, isOn: Binding<Bool>) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                Text(caption)
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineSpacing(1)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            Toggle("", isOn: isOn)
                .labelsHidden()
                .tint(palette.switchOn)
                .disabled(isMutating || page.isLoading || !canSave)
                .accessibilityLabel(title)
        }
        .padding(.vertical, 2)
        .listRowBackground(palette.settingsCard)
    }

    // MARK: - Section 2: Runaway Budget Limits

    private func budgetLimitsSection() -> some View {
        Section {
            budgetStepperRow(
                title: lang.t("Max Rounds per Task", zh: "单任务最大轮数"),
                valueText: lang.t("\(draftMaxRounds) rounds", zh: "\(draftMaxRounds) 轮"),
                subtitle: nil,
                value: $draftMaxRounds,
                range: 1...500,
                step: 1
            )

            budgetStepperRow(
                title: lang.t("Max Duration per Task", zh: "单任务最长时间"),
                valueText: lang.t("\(draftMaxMinutes) min", zh: "\(draftMaxMinutes) 分钟"),
                subtitle: formattedDurationHint(minutes: draftMaxMinutes),
                value: $draftMaxMinutes,
                range: 1...4320,
                step: 5
            )

            budgetStepperRow(
                title: lang.t("Max Concurrent Tasks", zh: "最大并发任务数"),
                valueText: lang.t("\(draftMaxConcurrent)", zh: "\(draftMaxConcurrent) 个"),
                subtitle: nil,
                value: $draftMaxConcurrent,
                range: 1...20,
                step: 1
            )

            VStack(spacing: 8) {
                Button {
                    Haptics.tap()
                    Task { await saveBudget() }
                } label: {
                    HStack(spacing: 8) {
                        if isSavingBudget {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.onAccent)
                        }
                        Text(isSavingBudget
                             ? lang.t("Saving Budget…", zh: "正在保存预算…")
                             : lang.t("Save Budget", zh: "保存预算上限"))
                    }
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(!hasBudgetChanges || isMutating || !canSave)
            }
            .padding(.vertical, 4)
            .listRowBackground(palette.settingsCard)
        } header: {
            EloSettingsSectionHeader(
                lang.t("Runaway Budget Limits", zh: "防烧预算上限"),
                detail: hasBudgetChanges ? lang.t("Unsaved", zh: "未保存") : nil
            )
        } footer: {
            EloSettingsSectionFooter(lang.t(
                "Caps rounds, runtime, and concurrency on your Mac to guard against runaway token spend.",
                zh: "限制 Mac 端单任务的轮数、耗时与并发上限，防止无人值守时失控消耗额度。"
            ))
        }
    }

    private func budgetStepperRow(
        title: String,
        valueText: String,
        subtitle: String?,
        value: Binding<Int>,
        range: ClosedRange<Int>,
        step: Int
    ) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                if let subtitle {
                    Text(subtitle)
                        .font(EloTypography.settingsSubtitle)
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                }
            }

            Spacer(minLength: 4)

            Text(valueText)
                .font(EloTypography.settingsValue)
                .monospacedDigit()
                .foregroundStyle(palette.secondary)
                .fixedSize()

            Stepper(
                "",
                value: Binding(
                    get: { value.wrappedValue },
                    set: { next in
                        let clamped = min(max(next, range.lowerBound), range.upperBound)
                        if clamped != value.wrappedValue {
                            Haptics.select()
                            value.wrappedValue = clamped
                        }
                    }
                ),
                in: range,
                step: step
            )
            .labelsHidden()
            .tint(palette.ink)
            .disabled(isMutating || !canSave)
            .accessibilityLabel(title)
            .accessibilityValue(valueText)
        }
        .padding(.vertical, 2)
        .listRowBackground(palette.settingsCard)
    }

    private func formattedDurationHint(minutes: Int) -> String? {
        guard minutes >= 60 else { return nil }
        let hours = minutes / 60
        let remainder = minutes % 60
        if remainder == 0 {
            return lang.t("\(hours)h", zh: "\(hours) 小时")
        }
        return lang.t("\(hours)h \(remainder)m", zh: "\(hours) 小时 \(remainder) 分钟")
    }

    // MARK: - Actions & Sync

    private func applySnapshot(_ loaded: MobileBotControlSnapshot, syncBudgetDrafts: Bool) {
        snapshot = loaded
        let rounds = min(max(loaded.maxRounds, 1), 500)
        let minutes = min(max(loaded.maxMinutes, 1), 4320)
        let concurrent = min(max(loaded.maxConcurrent, 1), 20)
        if syncBudgetDrafts || draftMaxRounds == syncedMaxRounds { draftMaxRounds = rounds }
        if syncBudgetDrafts || draftMaxMinutes == syncedMaxMinutes { draftMaxMinutes = minutes }
        if syncBudgetDrafts || draftMaxConcurrent == syncedMaxConcurrent { draftMaxConcurrent = concurrent }
        syncedMaxRounds = rounds
        syncedMaxMinutes = minutes
        syncedMaxConcurrent = concurrent
    }

    private func loadControl() async {
        guard !isMutating, let loaded = await page.load(
            hasSnapshot: snapshot != nil, connection: { connectionKey }, fetch: store.fetchMobileBotControl
        ) else { return }
        applySnapshot(loaded, syncBudgetDrafts: !hasBudgetChanges || snapshot == nil)
    }

    private func togglePauseAll(nextPaused: Bool) async {
        guard canPause, !isMutating, !page.isLoading else { return }
        let scope = connectionKey
        isTogglingPause = true
        page.actionError = nil
        defer { if scope == connectionKey { isTogglingPause = false } }
        do {
            let updated = try await store.setMobileBotsPaused(nextPaused)
            guard !Task.isCancelled, scope == connectionKey else { return }
            applySnapshot(updated, syncBudgetDrafts: !hasBudgetChanges)
            Haptics.success()
            page.showNotice(
                nextPaused
                    ? lang.t("All bots paused on Mac", zh: "已紧急暂停 Mac 端全部 Bot")
                    : lang.t("All bots resumed on Mac", zh: "已恢复 Mac 端全部 Bot 运行")
            )
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            Haptics.warning()
            page.actionError = error.localizedDescription
        }
    }

    private func saveRuntimeFlags(
        keepMacAwake: Bool? = nil,
        resumeAfterRestart: Bool? = nil,
        continueAfterUsageReset: Bool? = nil,
        notice: String
    ) async {
        guard canSave, !isMutating, !page.isLoading else { return }
        let scope = connectionKey
        isSavingRuntime = true
        page.actionError = nil
        defer { if scope == connectionKey { isSavingRuntime = false } }
        do {
            let updated = try await store.saveMobileBotControl(
                keepMacAwake: keepMacAwake,
                resumeAfterRestart: resumeAfterRestart,
                continueAfterUsageReset: continueAfterUsageReset
            )
            guard !Task.isCancelled, scope == connectionKey else { return }
            applySnapshot(updated, syncBudgetDrafts: !hasBudgetChanges)
            Haptics.success()
            page.showNotice(notice)
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            Haptics.warning()
            page.actionError = error.localizedDescription
        }
    }

    private func saveBudget() async {
        guard canSave, !isMutating, !page.isLoading, hasBudgetChanges else { return }
        let scope = connectionKey
        isSavingBudget = true
        page.actionError = nil
        defer { if scope == connectionKey { isSavingBudget = false } }
        let rounds = draftMaxRounds == syncedMaxRounds ? nil : draftMaxRounds
        let minutes = draftMaxMinutes == syncedMaxMinutes ? nil : draftMaxMinutes
        let concurrent = draftMaxConcurrent == syncedMaxConcurrent ? nil : draftMaxConcurrent
        do {
            let updated = try await store.saveMobileBotControl(
                maxRounds: rounds,
                maxMinutes: minutes,
                maxConcurrent: concurrent
            )
            guard !Task.isCancelled, scope == connectionKey else { return }
            applySnapshot(updated, syncBudgetDrafts: true)
            Haptics.success()
            page.showNotice(lang.t("Budget limits saved to Mac", zh: "防烧预算上限已同步至 Mac"))
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            Haptics.warning()
            page.actionError = error.localizedDescription
        }
    }
}

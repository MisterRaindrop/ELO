import Foundation
import MoshiCore
import SwiftUI

/// Synchronous `UserDefaults`-backed cache of `MobileNotificationPrefs` so local
/// notification schedulers (`SessionActivity`, `BotMonitor`, foreground delegates)
/// can evaluate `shouldDeliver(...)` immediately without waiting on network I/O.
enum NotificationPrefsLocalCache {
    static let storageKey = "moshi.mobileNotificationPrefs.v1"

    static var defaultPrefs: MobileNotificationPrefs {
        MobileNotificationPrefs()
    }

    static func load(defaults: UserDefaults = .standard) -> MobileNotificationPrefs {
        guard let data = defaults.data(forKey: storageKey),
              let record = try? JSONDecoder().decode(MobileNotificationPrefs.self, from: data) else {
            return defaultPrefs
        }
        return normalized(record)
    }

    static func save(_ prefs: MobileNotificationPrefs, defaults: UserDefaults = .standard) {
        let record = normalized(prefs)
        guard let data = try? JSONEncoder().encode(record) else { return }
        defaults.set(data, forKey: storageKey)
    }

    static func shouldDeliver(
        kind: MobileNotificationKind?,
        at date: Date = .now,
        calendar: Calendar = .current,
        defaults: UserDefaults = .standard
    ) -> Bool {
        load(defaults: defaults).shouldDeliver(
            kind: kind,
            at: date,
            calendar: calendar
        )
    }

    static func isWithinQuietHours(
        at date: Date = .now,
        calendar: Calendar = .current,
        defaults: UserDefaults = .standard
    ) -> Bool {
        load(defaults: defaults).isWithinQuietHours(at: date, calendar: calendar)
    }

    private static func normalized(_ prefs: MobileNotificationPrefs) -> MobileNotificationPrefs {
        var result = prefs
        result.quietStartMinutes = normalizeMinutes(prefs.quietStartMinutes)
        result.quietEndMinutes = normalizeMinutes(prefs.quietEndMinutes)
        return result
    }
}

private func normalizeMinutes(_ value: Int) -> Int {
    let mod = value % 1440
    return mod >= 0 ? mod : mod + 1440
}

/// Fine-grained notification type filters and quiet-hours schedule sections.
/// Designed to be dropped directly inside a SwiftUI `Form` or `List` (e.g.
/// `SessionNotificationSettings`) using ELO's monochrome OLED palette.
struct NotificationRulesSections: View {
    private enum SyncState: Equatable {
        case idle
        case loading
        case saving
        case saved
        case localOnly
        case loadFailed(String)
        case saveFailed(String)
    }

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.scenePhase) private var scenePhase

    @State private var prefs: MobileNotificationPrefs
    @State private var isCurrentlyQuiet: Bool
    @State private var syncState: SyncState = .idle
    @State private var saves = DebouncedSettingsSave()
    @State private var lastConnection: SettingsConnection?

    init() {
        let initial = NotificationPrefsLocalCache.load()
        _prefs = State(initialValue: initial)
        _isCurrentlyQuiet = State(initialValue: initial.isWithinQuietHours(at: .now, calendar: .current))
    }

    var body: some View {
        alertTypesSection
            .task(id: syncTrigger) {
                if lastConnection != syncTrigger {
                    saves.invalidate()
                    lastConnection = syncTrigger
                }
                await loadFromMac()
            }
            .task(id: syncState) {
                guard syncState == .saved else { return }
                do { try await Task.sleep(for: .seconds(1.8)) } catch { return }
                if syncState == .saved { syncState = .idle }
            }
        quietHoursSection
            .task(id: prefs.quietHoursEnabled && scenePhase == .active) {
                refreshQuietStatus(animated: false)
                guard prefs.quietHoursEnabled, scenePhase == .active else { return }
                // Quiet hours have minute precision. Align with the next minute
                // so a change of state isn't delayed by a fixed polling offset.
                while !Task.isCancelled {
                    let seconds = 60 - Date.now.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 60)
                    do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
                    refreshQuietStatus(animated: true)
                }
            }
    }

    // MARK: - Section A: Alert Types

    private var alertTypesSection: some View {
        Section {
            ruleToggleRow(
                title: lang.t("Approvals & Waiting for You", zh: "高危审批与等待确认"),
                caption: lang.t(
                    "Notify immediately when a command, tool call, or agent awaits approval",
                    zh: "需要批准命令、工具授权或等待人工确认时立即提醒"
                ),
                symbol: "exclamationmark.shield",
                symbolColor: palette.need,
                accessibilityID: "notifications.rule.approval",
                isOn: preference(\.notifyApproval)
            )

            ruleToggleRow(
                title: lang.t("Task & Turn Completed", zh: "任务与回合完成"),
                caption: lang.t(
                    "Notify when an agent finishes a turn or task",
                    zh: "Agent 结束当前回合或任务完成时提醒"
                ),
                symbol: "checkmark.circle",
                symbolColor: palette.ink,
                accessibilityID: "notifications.rule.completed",
                isOn: preference(\.notifyCompleted)
            )

            ruleToggleRow(
                title: lang.t("Long Command Finished", zh: "长命令执行结束"),
                caption: lang.t(
                    "Notify when a long-running build, test, or script exits",
                    zh: "耗时构建、测试或脚本执行结束时提醒"
                ),
                symbol: "terminal",
                symbolColor: palette.ink,
                accessibilityID: "notifications.rule.longCommand",
                isOn: preference(\.notifyLongCommand)
            )

            ruleToggleRow(
                title: lang.t("Terminal Bell", zh: "终端响铃提醒"),
                caption: lang.t(
                    "Notify when a terminal emits a bell (BEL) signal",
                    zh: "终端触发 BEL 响铃信号时提醒"
                ),
                symbol: "bell.badge",
                symbolColor: palette.ink,
                accessibilityID: "notifications.rule.bell",
                isOn: preference(\.notifyBell)
            )

            if let errorMessage = syncErrorMessage {
                syncErrorRow(message: errorMessage)
            }
        } header: {
            HStack(spacing: 8) {
                Text(lang.t("Alert Types (Mac & iPhone Sync)", zh: "提醒类型（Mac & iPhone 同步）"))
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 8)
                syncStatusBadge
            }
            .textCase(nil)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
        } footer: {
            Text(
                store.isRemote
                    ? lang.t(
                        "Changes sync with your paired Mac and apply to both local alerts and push notifications.",
                        zh: "更改会同步到已配对的 Mac，并同时作用于本机本地提醒与推送通知。"
                    )
                    : lang.t(
                        "Mac not connected; preferences are saved locally on this iPhone and will sync once connected.",
                        zh: "尚未连接 Mac；当前偏好已保存在本机，连接后可与 Mac 同步。"
                    )
            )
            .font(.caption)
            .foregroundStyle(palette.secondary)
        }
    }

    // MARK: - Section B: Quiet Hours

    private var quietHoursSection: some View {
        Section {
            Toggle(
                isOn: preference(\.quietHoursEnabled).animation(.snappy(duration: 0.22))
            ) {
                HStack(spacing: 10) {
                    Image(systemName: "moon")
                        .font(.system(size: 16, weight: .regular))
                        .foregroundStyle(prefs.quietHoursEnabled ? palette.need : palette.secondary)
                        .frame(width: 22)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(lang.t("Enable Quiet Hours", zh: "启用免打扰时段"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(palette.ink)
                        if prefs.quietHoursEnabled {
                            Text(quietWindowSummary)
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(palette.secondary)
                        }
                    }
                }
            }
            .tint(palette.ok)
            .listRowBackground(palette.card)
            .listRowSeparatorTint(palette.line)
            .accessibilityIdentifier("notifications.quiet.enabled")

            if prefs.quietHoursEnabled {
                if isCurrentlyQuiet {
                    quietHoursActiveStatusRow
                }

                HStack(spacing: 12) {
                    Text(lang.t("Start Time", zh: "开始时间"))
                        .font(.subheadline)
                        .foregroundStyle(palette.ink)
                    Spacer()
                    DatePicker(
                        lang.t("Start Time", zh: "开始时间"),
                        selection: timeBinding(\.quietStartMinutes),
                        displayedComponents: .hourAndMinute
                    )
                    .labelsHidden()
                    .datePickerStyle(.compact)
                    .tint(palette.ink)
                    .foregroundStyle(palette.ink)
                    .accessibilityIdentifier("notifications.quiet.start")
                }
                .listRowBackground(palette.card)
                .listRowSeparatorTint(palette.line)

                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(lang.t("End Time", zh: "结束时间"))
                            .font(.subheadline)
                            .foregroundStyle(palette.ink)
                        if isOvernightSchedule {
                            Text(lang.t("Next day", zh: "次日"))
                                .font(.caption2)
                                .foregroundStyle(palette.secondary)
                        }
                    }
                    Spacer()
                    DatePicker(
                        lang.t("End Time", zh: "结束时间"),
                        selection: timeBinding(\.quietEndMinutes),
                        displayedComponents: .hourAndMinute
                    )
                    .labelsHidden()
                    .datePickerStyle(.compact)
                    .tint(palette.ink)
                    .foregroundStyle(palette.ink)
                    .accessibilityIdentifier("notifications.quiet.end")
                }
                .listRowBackground(palette.card)
                .listRowSeparatorTint(palette.line)

                Toggle(
                    isOn: preference(\.allowApprovalsDuringQuietHours)
                ) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(lang.t("Allow Critical Approvals During Quiet Hours", zh: "免打扰期间仍允许高危审批穿透"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(palette.ink)
                        Text(
                            lang.t(
                                "Silence routine completion alerts overnight and only buzz when an approval needs you",
                                zh: "夜间跑长任务时静音普通完成提醒，仅在需要你审批时震动提醒"
                            )
                        )
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .tint(palette.ok)
                .listRowBackground(palette.card)
                .listRowSeparatorTint(palette.line)
                .accessibilityIdentifier("notifications.quiet.allowApprovals")
            }
        } header: {
            ListHeader(
                title: lang.t("Quiet Hours", zh: "夜间免打扰"),
                detail: prefs.quietHoursEnabled ? quietWindowSummary : nil
            )
        }
    }

    // MARK: - Subviews

    private func ruleToggleRow(
        title: String,
        caption: String,
        symbol: String,
        symbolColor: Color,
        accessibilityID: String,
        isOn: Binding<Bool>
    ) -> some View {
        Toggle(isOn: isOn) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: symbol)
                    .font(.system(size: 16, weight: .regular))
                    .foregroundStyle(isOn.wrappedValue ? symbolColor : palette.secondary)
                    .frame(width: 22, height: 22)
                    .padding(.top, 1)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(palette.ink)
                    Text(caption)
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .tint(palette.ok)
        .listRowBackground(palette.card)
        .listRowSeparatorTint(palette.line)
        .accessibilityIdentifier(accessibilityID)
    }

    private var quietHoursActiveStatusRow: some View {
        HStack(spacing: 8) {
            Image(systemName: "moon.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.need)
                .accessibilityHidden(true)
            Text(lang.t("Quiet Hours Active", zh: "当前处于免打扰时段"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.need)
            Spacer(minLength: 4)
            Text(quietWindowSummary)
                .font(.caption2.monospacedDigit())
                .foregroundStyle(palette.need.opacity(0.85))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(palette.needBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(palette.needLine, lineWidth: 0.5)
        )
        .accessibilityIdentifier("notifications.quiet.activeBadge")
        .listRowBackground(palette.card)
        .listRowSeparatorTint(palette.line)
    }

    @ViewBuilder
    private var syncStatusBadge: some View {
        switch syncState {
        case .idle:
            EmptyView()
        case .loading:
            HStack(spacing: 5) {
                ProgressView()
                    .controlSize(.mini)
                    .tint(palette.secondary)
                Text(lang.t("Syncing", zh: "同步中"))
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
            }
        case .saving:
            HStack(spacing: 5) {
                ProgressView()
                    .controlSize(.mini)
                    .tint(palette.secondary)
                Text(lang.t("Saving", zh: "保存中"))
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
            }
        case .saved:
            HStack(spacing: 4) {
                Image(systemName: "checkmark")
                    .font(.caption2.weight(.semibold))
                Text(lang.t("Synced", zh: "已同步"))
                    .font(.caption2.weight(.medium))
            }
            .foregroundStyle(palette.ok)
        case .localOnly:
            Text(lang.t("Local Only", zh: "仅本机"))
                .font(.caption2)
                .foregroundStyle(palette.secondary)
        case .loadFailed, .saveFailed:
            HStack(spacing: 4) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.caption2)
                Text(lang.t("Sync Failed", zh: "同步失败"))
                    .font(.caption2.weight(.medium))
            }
            .foregroundStyle(palette.bad)
        }
    }

    private func syncErrorRow(message: String) -> some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "exclamationmark.circle")
                .font(.subheadline)
                .foregroundStyle(palette.bad)
                .accessibilityHidden(true)
            Text(message)
                .font(.caption)
                .foregroundStyle(palette.bad)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button {
                retrySync()
            } label: {
                Text(lang.t("Retry", zh: "重试"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(palette.fill, in: Capsule())
            }
            .buttonStyle(.plain)
            .tint(palette.ink)
            .accessibilityIdentifier("notifications.sync.retry")
        }
        .listRowBackground(palette.card)
        .listRowSeparatorTint(palette.line)
    }

    // MARK: - Bindings & Time Formatting

    private var syncTrigger: SettingsConnection {
        SettingsConnection(store, capability: "mobile:notification-prefs-get")
    }

    private var syncErrorMessage: String? {
        switch syncState {
        case .loadFailed(let message), .saveFailed(let message):
            return message
        case .idle, .loading, .saving, .saved, .localOnly:
            return nil
        }
    }

    private var isOvernightSchedule: Bool {
        normalizeMinutes(prefs.quietStartMinutes) > normalizeMinutes(prefs.quietEndMinutes)
    }

    private var quietWindowSummary: String {
        "\(Self.formatMinutes(prefs.quietStartMinutes)) – \(Self.formatMinutes(prefs.quietEndMinutes))"
    }

    private func preference(_ field: WritableKeyPath<MobileNotificationPrefs, Bool>) -> Binding<Bool> {
        Binding(get: { prefs[keyPath: field] }, set: { update(field, to: $0, debounce: false) })
    }

    private func timeBinding(_ field: WritableKeyPath<MobileNotificationPrefs, Int>) -> Binding<Date> {
        Binding(get: { Self.date(forMinutes: prefs[keyPath: field]) },
                set: { update(field, to: Self.minutes(from: $0), debounce: true) })
    }

    // MARK: - Sync & Persistence

    private func loadFromMac() async {
        guard !saves.isBusy else { return }
        guard store.isRemote else {
            syncState = .localOnly
            return
        }
        let scope = syncTrigger
        let revision = saves.revision
        syncState = .loading
        do {
            let remote = try await store.fetchMobileNotificationPrefs()
            guard !Task.isCancelled, scope == syncTrigger, revision == saves.revision else { return }
            applyRemote(remote)
            syncState = .idle
        } catch {
            guard !Task.isCancelled, scope == syncTrigger, revision == saves.revision else { return }
            syncState = .loadFailed(error.localizedDescription)
        }
    }

    private func applyRemote(_ remote: MobileNotificationPrefs) {
        guard prefs != remote else { return }
        prefs = remote
        NotificationPrefsLocalCache.save(remote)
        refreshQuietStatus(animated: false)
    }

    private func update<Value: Equatable>(_ field: WritableKeyPath<MobileNotificationPrefs, Value>,
                                          to value: Value, debounce: Bool) {
        guard prefs[keyPath: field] != value else { return }
        prefs[keyPath: field] = value
        NotificationPrefsLocalCache.save(prefs)
        refreshQuietStatus(animated: true)
        MoshiHaptics.play(.selection)
        scheduleSave(prefs, after: debounce ? .milliseconds(250) : .zero)
    }

    private func retrySync() {
        MoshiHaptics.play(.selection)
        if case .saveFailed = syncState { scheduleSave(prefs, after: .zero) }
        else { Task { await loadFromMac() } }
    }

    private func scheduleSave(_ target: MobileNotificationPrefs, after delay: Duration) {
        let scope = syncTrigger
        guard scope.isRemote else {
            syncState = .localOnly
            return
        }
        syncState = .saving
        saves.schedule(after: delay) { revision in
            guard scope == syncTrigger else { return }
            do {
                let saved = try await store.saveMobileNotificationPrefs(target)
                guard !Task.isCancelled, scope == syncTrigger, revision == saves.revision else { return }
                applyRemote(saved)
                syncState = .saved
            } catch {
                guard !Task.isCancelled, scope == syncTrigger, revision == saves.revision else { return }
                MoshiHaptics.play(.errorOrAbort)
                syncState = .saveFailed(error.localizedDescription)
            }
        }
    }

    // MARK: - Pure Helpers

    private func refreshQuietStatus(animated: Bool) {
        let active = prefs.isWithinQuietHours(at: .now, calendar: .current)
        guard active != isCurrentlyQuiet else { return }
        if animated {
            withAnimation(.snappy(duration: 0.2)) {
                isCurrentlyQuiet = active
            }
        } else {
            isCurrentlyQuiet = active
        }
    }

    private static func date(forMinutes minutes: Int, calendar: Calendar = .current) -> Date {
        let normalized = normalizeMinutes(minutes)
        let hour = normalized / 60
        let minute = normalized % 60
        let today = calendar.startOfDay(for: Date())
        return calendar.date(bySettingHour: hour, minute: minute, second: 0, of: today) ?? today
    }

    private static func minutes(from date: Date, calendar: Calendar = .current) -> Int {
        let comps = calendar.dateComponents([.hour, .minute], from: date)
        return normalizeMinutes((comps.hour ?? 0) * 60 + (comps.minute ?? 0))
    }

    private static func formatMinutes(_ minutes: Int) -> String {
        let normalized = normalizeMinutes(minutes)
        return String(format: "%02d:%02d", normalized / 60, normalized % 60)
    }
}

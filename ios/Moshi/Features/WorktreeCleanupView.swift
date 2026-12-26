import SwiftUI
import MoshiCore

/// Settings view (#3): Scan and clean up Git worktrees and orphan worktrees across paired hosts.
struct WorktreeCleanupView: View {
    private static let batchLimit = CleanupInventory.batchLimit
    /// Compact in-card control text (filter segments, select-safe capsule): 12pt Medium.
    private static let compactControl = Font.system(size: 12, weight: .medium)
    var hostID: String? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var inventory = CleanupInventory()
    @State private var loadedScope: Scope?
    @State private var filter: CleanupFilter = .all
    @State private var selection = CleanupInventory.Selection()
    @State private var scanning = false
    @State private var deleting = false
    @State private var showDeleteConfirmation = false
    @State private var lastResult: MobileWorktreeDeleteResult?
    @State private var error: String?

    init(hostID: String? = nil) {
        self.hostID = hostID
    }

    private enum CleanupFilter: String, CaseIterable, Identifiable {
        case all
        case safe
        case orphan

        var id: String { rawValue }

        func title(in lang: ResolvedAppLanguage) -> String {
            switch self {
            case .all: return lang.t("All", zh: "全部")
            case .safe: return lang.t("Safe", zh: "可安全清理")
            case .orphan: return lang.t("Orphan", zh: "孤立 Worktree")
            }
        }
    }

    private struct Scope: Equatable {
        let connection: UUID
        let host: String?
    }

    private var scope: Scope { Scope(connection: store.connectionGeneration, host: hostID) }

    private func bucket(_ filter: CleanupFilter) -> CleanupInventory.Bucket {
        switch filter {
        case .all: inventory.all
        case .safe: inventory.safe
        case .orphan: inventory.orphan
        }
    }

    var body: some View {
        List {
            if let lastResult {
                resultBannerSection(lastResult)
            }

            if let error {
                Section {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.bad)
                        Text(error)
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.bad)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .listRowBackground(palette.badBackground)
                }
            }

            if !store.isRemote && inventory.scannedAt == nil {
                Section {
                    placeholder(
                        symbol: "laptopcomputer.slash",
                        title: lang.t("Not Connected to Mac", zh: "尚未连接 Mac"),
                        message: lang.t(
                            "Pair and connect ELO on your Mac to scan and clean up Git worktrees.",
                            zh: "配对并连接 Mac 端 ELO 后，即可扫描并清理多余的 Git Worktree。"
                        )
                    )
                    .listRowBackground(palette.settingsCard)
                }
            } else if scanning && inventory.scannedAt == nil {
                Section {
                    VStack(spacing: 10) {
                        ProgressView()
                            .tint(palette.secondary)
                        Text(lang.t("Scanning worktrees & disk usage…", zh: "正在扫描各主机 Worktree 与磁盘占用…"))
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
                    .listRowBackground(palette.settingsCard)
                }
            } else {
                filterAndSummarySection

                if bucket(filter).groups.isEmpty {
                    Section {
                        placeholder(symbol: "checkmark.seal", title: emptyTitle, message: emptyDescription)
                            .listRowBackground(palette.settingsCard)
                    }
                } else {
                    ForEach(bucket(filter).groups) { group in
                        Section {
                            ForEach(group.items) { item in
                                worktreeRow(item)
                                    .listRowBackground(palette.settingsCard)
                            }
                        } header: {
                            EloSettingsSectionHeader(
                                group.hostName,
                                detail: hostGroupDetail(group)
                            )
                        }
                    }
                }
            }
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("Worktree Cleanup", zh: "Worktree 清理"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if !inventory.safeIDs.isEmpty {
                    Button {
                        toggleSelectSafeItems()
                    } label: {
                        Text(selection.allSafeSelected
                             ? lang.t("Clear", zh: "取消安全项")
                             : lang.t("Select Safe", zh: "选安全项"))
                            .font(EloTypography.settingsButton)
                            .foregroundStyle(palette.ink)
                    }
                    .disabled(scanning || deleting)
                }

                Button {
                    Task { await scan(clearResultBanner: true) }
                } label: {
                    if scanning {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.secondary)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .foregroundStyle(store.isRemote ? palette.ink : palette.faint)
                    }
                }
                .disabled(scanning || deleting || !store.isRemote)
                .accessibilityLabel(lang.t("Rescan", zh: "重新扫描"))
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !selection.items.isEmpty {
                stickyActionBar
            }
        }
        .refreshable {
            await scan(clearResultBanner: false)
        }
        .task(id: scope) {
            if loadedScope != scope {
                loadedScope = scope
                inventory = CleanupInventory()
                selection = .init()
                scanning = false
                deleting = false
                showDeleteConfirmation = false
                lastResult = nil
                error = nil
            }
            await scan(clearResultBanner: true)
        }
        .alert(deleteAlertTitle, isPresented: $showDeleteConfirmation) {
            Button(
                selection.risky.isEmpty
                    ? lang.t("Clean Selected (\(selection.items.count))", zh: "清理所选 (\(selection.items.count))")
                    : lang.t("Force Clean (\(selection.items.count))", zh: "强制清理 (\(selection.items.count))"),
                role: .destructive
            ) {
                Task { await performDelete() }
            }
            Button(lang.t("Cancel", zh: "取消"), role: .cancel) {}
        } message: {
            Text(deleteAlertMessage)
        }
    }

    // MARK: - Top Filter Bar & Summary Banner

    private var filterAndSummarySection: some View {
        Section {
            VStack(alignment: .leading, spacing: 12) {
                // Monochrome segmented filter
                HStack(spacing: 4) {
                    ForEach(CleanupFilter.allCases) { option in
                        let active = filter == option
                        let count = bucket(option).count
                        Button {
                            MoshiHaptics.play(.selection)
                            withAnimation(.easeInOut(duration: 0.16)) {
                                filter = option
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Text(option.title(in: lang))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.85)
                                Text("\(count)")
                                    .monospacedDigit()
                                    .foregroundStyle(active ? palette.onAccent.opacity(0.8) : palette.secondary)
                            }
                            .font(Self.compactControl.weight(active ? .semibold : .medium))
                            .foregroundStyle(active ? palette.onAccent : palette.ink2)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 7.5)
                            .padding(.horizontal, 6)
                            .background(active ? palette.accent : Color.clear, in: Capsule())
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(3)
                .background(palette.fill, in: Capsule())

                // Reclaimable summary card: the counts get the full width so they stay on one line.
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .center, spacing: 12) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(bucket(filter).reclaimableBytes > 0 ? Self.formatBytes(bucket(filter).reclaimableBytes) : lang.t("0 B", zh: "0 B"))
                                .font(EloTypography.settingsMetric)
                                .foregroundStyle(palette.ink)
                            Text(lang.t("reclaimable", zh: "预计可释放"))
                                .font(EloTypography.settingsSubtitle)
                                .foregroundStyle(palette.secondary)
                        }

                        Spacer(minLength: 8)

                        if !inventory.safeIDs.isEmpty {
                            Button {
                                toggleSelectSafeItems()
                            } label: {
                                Text(selection.allSafeSelected
                                     ? lang.t("Deselect Safe", zh: "取消安全项")
                                     : lang.t("Select Safe", zh: "一键选中可安全项"))
                                    .font(Self.compactControl)
                                    .foregroundStyle(selection.allSafeSelected ? palette.ink : palette.onAccent)
                                    .padding(.horizontal, 11)
                                    .padding(.vertical, 7)
                                    .background(selection.allSafeSelected ? palette.fill : palette.accent, in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .disabled(scanning || deleting)
                        }
                    }

                    Text(lang.t(
                        "\(inventory.safe.count) safe · \(inventory.orphan.count) orphan · \(inventory.all.count) total",
                        zh: "可安全清理 \(inventory.safe.count) 项 · 孤立 \(inventory.orphan.count) 项 · 共 \(inventory.all.count) 项"
                    ))
                    .font(EloTypography.settingsSubtitle.monospacedDigit())
                    .foregroundStyle(palette.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.vertical, 4)
            .listRowBackground(palette.settingsCard)
        } footer: {
            if let scannedAt = inventory.scannedAt, let formatted = Self.formatScanTimestamp(scannedAt) {
                EloSettingsSectionFooter(lang.t("Scanned \(formatted)", zh: "上次扫描 \(formatted)"))
            }
        }
    }

    // MARK: - Result Banner

    @ViewBuilder
    private func resultBannerSection(_ result: MobileWorktreeDeleteResult) -> some View {
        let hasFailures = !result.failed.isEmpty
        Section {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: hasFailures ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        .font(EloTypography.settingsRow)
                        .foregroundStyle(hasFailures ? palette.need : palette.ok)
                        .frame(width: 16)

                    VStack(alignment: .leading, spacing: 3) {
                        if !result.deleted.isEmpty {
                            Text(lang.t(
                                "Cleaned \(result.deleted.count) worktree(s)",
                                zh: "已清理 \(result.deleted.count) 个 Worktree"
                            ))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ok)
                        }
                        if hasFailures {
                            Text(lang.t(
                                "\(result.failed.count) item(s) could not be removed",
                                zh: "\(result.failed.count) 项清理失败"
                            ))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.bad)
                        }
                    }

                    Spacer(minLength: 4)

                    Button {
                        withAnimation(.easeOut(duration: 0.15)) { lastResult = nil }
                    } label: {
                        Image(systemName: "xmark")
                            .font(EloTypography.settingsBadge.weight(.semibold))
                            .foregroundStyle(palette.secondary)
                    }
                    .buttonStyle(.plain)
                }

                if hasFailures {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(result.failed.indices, id: \.self) { index in
                            let failure = result.failed[index]
                            VStack(alignment: .leading, spacing: 1.5) {
                                Text(Self.shortPath(failure.path))
                                    .font(EloTypography.settingsMono)
                                    .foregroundStyle(palette.ink2)
                                Text(failure.error)
                                    .font(EloTypography.settingsSubtitle)
                                    .foregroundStyle(palette.bad)
                            }
                        }
                    }
                    // Lines up under the titles: 16pt glyph column plus the 8pt gap.
                    .padding(.leading, 24)
                }
            }
            .padding(.vertical, 2)
            .listRowBackground(hasFailures ? palette.needBackground : palette.okBackground)
        }
    }

    // MARK: - Worktree Row

    private func worktreeRow(_ row: CleanupInventory.Row) -> some View {
        let item = row.item
        let locked = item.cleanupLocked
        let selected = !locked && selection.ids.contains(item.id)

        return Button {
            guard !locked else { return }
            MoshiHaptics.play(.selection)
            if selected {
                selection = inventory.selection(selection.ids.subtracting([item.id]))
            } else if selection.ids.count < Self.batchLimit {
                selection = inventory.selection(selection.ids.union([item.id]))
            }
        } label: {
            HStack(alignment: .top, spacing: 12) {
                // Leading selection checkbox or lock icon
                Group {
                    if locked {
                        Image(systemName: "lock.fill")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(palette.faint)
                    } else {
                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                            .font(.system(size: 20, weight: .regular))
                            .foregroundStyle(selected ? palette.accent : palette.faint)
                    }
                }
                // As tall as the title line, so the mark centers on the repo name; the glyph may overhang.
                .frame(width: 24, height: 18)
                .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 5) {
                    // Repo name + size
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(row.repo)
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)

                        Spacer(minLength: 6)

                        if let bytes = item.sizeBytes {
                            Text(Self.formatBytes(bytes))
                                .font(EloTypography.settingsValue.monospacedDigit())
                                .foregroundStyle(palette.secondary)
                        }
                    }

                    // Branch + path tail
                    HStack(spacing: 6) {
                        HStack(spacing: 3) {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(palette.secondary)
                            Text(item.branch.isEmpty ? "detached" : item.branch)
                                .font(EloTypography.settingsMono)
                                .foregroundStyle(palette.ink2)
                                .lineLimit(1)
                        }
                        // The branch keeps its width; the path gives way first.
                        .layoutPriority(1)

                        Text("·")
                            .font(EloTypography.settingsMono)
                            .foregroundStyle(palette.muted)

                        Text(Self.shortPath(item.path))
                            .font(EloTypography.settingsMono)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }

                    // Risk / status badges (ELO palette only)
                    FeatureBadgeLayout(verticalSpacing: 5, fillsWidth: true) {
                        if item.isMain {
                            badge(
                                lang.t("Main Repo", zh: "主仓库"),
                                foreground: palette.secondary,
                                background: palette.fill
                            )
                        }
                        if item.activeSessionCount > 0 {
                            badge(
                                lang.t("Active (\(item.activeSessionCount))", zh: "活跃会话 (\(item.activeSessionCount))"),
                                foreground: palette.ok,
                                background: palette.okBackground
                            )
                        }
                        if item.isOrphan {
                            badge(
                                lang.t("Orphan", zh: "孤立"),
                                foreground: palette.diffBadge,
                                background: palette.diffBadge.opacity(0.14)
                            )
                        }
                        if item.dirtyCount > 0 {
                            badge(
                                lang.t("\(item.dirtyCount) uncommitted", zh: "\(item.dirtyCount) 处未提交"),
                                foreground: palette.need,
                                background: palette.needBackground
                            )
                        }
                        if item.unpushedCount > 0 {
                            badge(
                                lang.t("\(item.unpushedCount) unpushed", zh: "\(item.unpushedCount) 个未推送"),
                                foreground: palette.need,
                                background: palette.needBackground
                            )
                        }
                        if item.safeToDelete {
                            badge(
                                lang.t("Safe to Clean", zh: "可安全清理"),
                                foreground: palette.ok,
                                background: palette.okBackground
                            )
                        }
                    }

                    if let reason = item.reason, !reason.isEmpty, !item.safeToDelete {
                        Text(reason)
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(
                                (item.dirtyCount > 0 || item.unpushedCount > 0) ? palette.need : palette.secondary
                            )
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .padding(.vertical, 4)
            .opacity(locked ? 0.56 : 1)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(locked || deleting || scanning)
    }

    private func badge(_ text: String, foreground: Color, background: Color) -> some View {
        Text(text)
            .font(EloTypography.settingsBadge)
            .foregroundStyle(foreground)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(background, in: Capsule())
    }

    /// Compact placeholder: a light glyph over a title and one line of guidance.
    private func placeholder(symbol: String, title: String, message: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(palette.secondary)
                .padding(.bottom, 2)
                .accessibilityHidden(true)
            Text(title)
                .font(EloTypography.settingsTitle)
                .tracking(EloTypography.settingsTitleTracking)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.center)
            Text(message)
                .font(EloTypography.settingsValue)
                .foregroundStyle(palette.secondary)
                .multilineTextAlignment(.center)
                .lineSpacing(1.5)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 22)
    }

    // MARK: - Bottom Sticky Action Bar

    private var stickyActionBar: some View {
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                Text(lang.t(
                    "\(selection.items.count) selected",
                    zh: "已选 \(selection.items.count) 项"
                ))
                .font(EloTypography.settingsValue.weight(.semibold))
                .foregroundStyle(palette.ink)

                if selection.bytes > 0 {
                    Text("· \(Self.formatBytes(selection.bytes))")
                        .font(EloTypography.settingsValue.monospacedDigit())
                        .foregroundStyle(palette.secondary)
                }

                Spacer(minLength: 6)

                if !selection.risky.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(EloTypography.settingsBadge)
                        Text(lang.t(
                            "\(selection.risky.count) need force",
                            zh: "\(selection.risky.count) 项需强制清理"
                        ))
                        .font(EloTypography.settingsSubtitle.weight(.medium))
                    }
                    .foregroundStyle(palette.need)
                }
            }

            HStack(spacing: 10) {
                Button {
                    MoshiHaptics.play(.selection)
                    if selection.allSafeSelected {
                        selection = .init()
                    } else if !inventory.safeIDs.isEmpty {
                        selection = inventory.addingSafe(to: [])
                    } else {
                        selection = .init()
                    }
                } label: {
                    // An explicit font overrides the 17pt label that `SecondaryCapsuleStyle` sets.
                    Text(
                        selection.allSafeSelected || inventory.safeIDs.isEmpty
                            ? lang.t("Clear", zh: "清空选择")
                            : lang.t("Select Safe", zh: "一键选中可安全项")
                    )
                    .font(EloTypography.settingsButton)
                }
                .buttonStyle(SecondaryCapsuleStyle())
                .disabled(scanning || deleting)

                Button {
                    MoshiHaptics.play(.selection)
                    showDeleteConfirmation = true
                } label: {
                    Group {
                        if deleting {
                            ProgressView()
                                .tint(.white)
                        } else {
                            Text(lang.t(
                                "Clean Selected (\(selection.items.count))",
                                zh: "清理所选 (\(selection.items.count))"
                            ))
                        }
                    }
                    .font(EloTypography.settingsButton)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .foregroundStyle(Color.white)
                    .background(palette.bad, in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(scanning || deleting || selection.items.isEmpty || scope != loadedScope)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .background(palette.settingsCard)
        .overlay(alignment: .top) {
            Divider().overlay(palette.line)
        }
    }

    // MARK: - Confirmation Alert Copy

    private var deleteAlertTitle: String {
        if selection.risky.isEmpty {
            return lang.t(
                "Clean \(selection.items.count) Worktree(s)?",
                zh: "确认清理 \(selection.items.count) 个 Worktree？"
            )
        }
        return lang.t(
            "Force Clean Unsaved Changes?",
            zh: "包含未保存改动，确认强制清理？"
        )
    }

    private var deleteAlertMessage: String {
        let sizeNote = selection.bytes > 0
            ? lang.t(" (~\(Self.formatBytes(selection.bytes)))", zh: "（预计释放 \(Self.formatBytes(selection.bytes))）")
            : ""

        if selection.risky.isEmpty {
            return lang.t(
                "All \(selection.items.count) selected worktrees\(sizeNote) have no active sessions, uncommitted files, or unpushed commits. Directories will be removed while keeping remote branches.",
                zh: "所选的 \(selection.items.count) 个 Worktree\(sizeNote) 均无活跃会话且无未提交或未推送改动，可安全清理。"
            )
        }

        let previewLines = selection.risky.prefix(5).map { item -> String in
            var flags: [String] = []
            if item.dirtyCount > 0 {
                flags.append(lang.t("\(item.dirtyCount) uncommitted", zh: "\(item.dirtyCount) 处未提交"))
            }
            if item.unpushedCount > 0 {
                flags.append(lang.t("\(item.unpushedCount) unpushed", zh: "\(item.unpushedCount) 个未推送"))
            }
            if flags.isEmpty, let reason = item.reason, !reason.isEmpty {
                flags.append(reason)
            }
            let branchLabel = item.branch.isEmpty ? "detached" : item.branch
            return "• \(item.cleanupRepoName) (\(branchLabel)): \(flags.joined(separator: ", "))"
        }

        var lines: [String] = [
            lang.t(
                "\(selection.risky.count) of \(selection.items.count) selected worktree(s)\(sizeNote) contain uncommitted or unpushed changes and will be force-removed (cannot be undone):",
                zh: "所选的 \(selection.items.count) 项\(sizeNote) 中有 \(selection.risky.count) 项包含未提交或未推送改动，将启用强制删除（force）且无法恢复："
            ),
        ]
        lines.append(contentsOf: previewLines)
        if selection.risky.count > 5 {
            lines.append(lang.t(
                "…and \(selection.risky.count - 5) more",
                zh: "…以及另外 \(selection.risky.count - 5) 项"
            ))
        }
        return lines.joined(separator: "\n")
    }

    // MARK: - Helpers

    private var emptyTitle: String {
        switch filter {
        case .all: return lang.t("No Worktrees Found", zh: "未发现 Worktree")
        case .safe: return lang.t("No Safe Worktrees to Clean", zh: "暂无可安全清理的 Worktree")
        case .orphan: return lang.t("No Orphan Worktrees", zh: "暂无孤立 Worktree")
        }
    }

    private var emptyDescription: String {
        switch filter {
        case .all:
            return lang.t("All scanned hosts are clean.", zh: "当前已扫描主机的工作区都很干净。")
        case .safe:
            return lang.t("Switch to All to inspect worktrees with uncommitted or active changes.", zh: "可切换到「全部」查看仍在使用或包含未提交改动的 Worktree。")
        case .orphan:
            return lang.t("No detached orphan worktrees were detected.", zh: "未检测到孤立的 Worktree 目录。")
        }
    }

    private func hostGroupDetail(_ group: CleanupInventory.HostGroup) -> String {
        let countText = lang.t("\(group.items.count) items", zh: "\(group.items.count) 项")
        if group.totalBytes > 0 {
            return "\(countText) · \(Self.formatBytes(group.totalBytes))"
        }
        return countText
    }

    private func toggleSelectSafeItems() {
        MoshiHaptics.play(.selection)
        if selection.allSafeSelected {
            selection = .init()
        } else {
            selection = inventory.addingSafe(to: selection.ids)
        }
    }

    private static func formatBytes(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: max(0, bytes), countStyle: .file)
    }

    private static func shortPath(_ path: String) -> String {
        let parts = path.split(separator: "/")
        guard parts.count > 2 else { return path }
        return "…/" + parts.suffix(2).joined(separator: "/")
    }

    private static func formatScanTimestamp(_ iso: String) -> String? {
        guard let date = (try? Date(iso, strategy: .iso8601)) ??
            (try? Date(iso, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) else { return nil }
        return date.formatted(date: .omitted, time: .shortened)
    }

    // MARK: - Networking

    private func scan(clearResultBanner: Bool) async {
        let request = scope
        guard store.isRemote, !scanning, request == loadedScope else { return }
        scanning = true
        error = nil
        if clearResultBanner { lastResult = nil }
        defer { if request == loadedScope { scanning = false } }
        do {
            let result = try await store.scanMobileWorktreeCleanup(hostID: hostID, includeSizes: true)
            let updated = try await CleanupInventory.prepare(result)
            guard !Task.isCancelled, request == scope else { return }
            inventory = updated
            selection = updated.selection(selection.ids)
        } catch {
            guard !Task.isCancelled, request == scope else { return }
            self.error = error.localizedDescription
        }
    }

    private func performDelete() async {
        let request = scope
        guard store.isRemote, !deleting, !scanning, request == loadedScope else { return }
        let itemsToDelete = selection.items
        guard !itemsToDelete.isEmpty, itemsToDelete.count <= Self.batchLimit else { return }

        deleting = true
        error = nil
        defer { if request == loadedScope { deleting = false } }

        let targets = itemsToDelete.map { item in
            MobileWorktreeDeleteTarget(
                hostId: item.hostId,
                path: item.path,
                isOrphan: item.isOrphan,
                force: item.requiresForceCleanup
            )
        }

        do {
            let result = try await store.deleteMobileWorktrees(targets)
            guard request == scope else { return }
            lastResult = result
            MoshiHaptics.play(result.failed.isEmpty ? .buildSucceeded : .errorOrAbort)
            await scan(clearResultBanner: false)
        } catch {
            guard request == scope else { return }
            MoshiHaptics.play(.errorOrAbort)
            self.error = error.localizedDescription
        }
    }
}

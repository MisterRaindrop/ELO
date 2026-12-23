import Foundation
import MoshiCore
import SwiftUI

/// Settings view (#8): Bundled plugin toggles & background worker lifecycle management.
struct PluginWorkersView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var snapshot: PluginCatalog?
    @State private var loadingScope: LoadScope?
    @State private var togglingIDs: Set<String> = []
    @State private var restartingIDs: Set<String> = []
    @State private var errorMessage: String?
    @State private var toast: ToastNotice?
    @State private var toastTask: Task<Void, Never>?

    init() {}

    // MARK: - Scope & Models

    private struct LoadScope: Equatable {
        let isRemote: Bool
        let connection: UUID
        let instance: String?
        let supportsList: Bool
    }

    private struct ToastNotice: Equatable {
        let id = UUID()
        let message: String
    }

    private var scope: LoadScope {
        LoadScope(
            isRemote: store.isRemote,
            connection: store.connectionGeneration,
            instance: store.remoteInstanceID,
            supportsList: store.capabilities.contains("mobile:plugins-list")
        )
    }

    private var isLoading: Bool {
        loadingScope == scope
    }

    private var canToggle: Bool {
        store.isRemote && store.capabilities.contains("mobile:plugin-toggle")
    }

    private var canRestart: Bool {
        store.isRemote && store.capabilities.contains("mobile:plugin-restart-worker")
    }

    // MARK: - Body

    var body: some View {
        List {
            if let errorMessage {
                errorBannerSection(errorMessage)
            }

            if !store.isRemote && snapshot == nil {
                notPairedSection
            } else if store.isRemote && !scope.supportsList && snapshot == nil {
                upgradeMacSection
            } else if isLoading && snapshot == nil {
                loadingSection
            } else if snapshot == nil {
                loadFailedEmptySection
            } else if snapshot?.count == 0 {
                emptyPluginsSection
            } else if let snapshot {
                summarySection(snapshot)
                pluginSection(snapshot.workers, title: lang.t("Background Workers", zh: "后台程序插件"))
                pluginSection(snapshot.standalone, title: lang.t("No Background Worker", zh: "无后台程序插件"))

            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .tint(palette.ink)
        .navigationTitle(lang.t("Plugin Workers", zh: "插件与后台程序"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Haptics.tap()
                    Task { await loadPlugins(isRefresh: true) }
                } label: {
                    if isLoading {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.secondary)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(scope.isRemote && scope.supportsList ? palette.ink : palette.faint)
                    }
                }
                .buttonStyle(.plain)
                .disabled(!scope.isRemote || !scope.supportsList || isLoading)
                .accessibilityLabel(lang.t("Refresh", zh: "刷新"))
            }
        }
        .overlay(alignment: .bottom) {
            if let toast {
                toastBanner(toast)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .padding(.horizontal, 16)
                    .padding(.bottom, 14)
            }
        }
        .animation(.easeInOut(duration: 0.2), value: toast?.id)
        .refreshable {
            await loadPlugins(isRefresh: true)
        }
        .task(id: scope) {
            snapshot = nil
            errorMessage = nil
            toastTask?.cancel()
            toast = nil
            togglingIDs.removeAll()
            restartingIDs.removeAll()
            await loadPlugins(isRefresh: false)
        }
        .onDisappear {
            toastTask?.cancel()
            toastTask = nil
        }
    }

    // MARK: - Summary Header

    private func summarySection(_ catalog: PluginCatalog) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    summaryMetric(
                        title: lang.t("Plugins", zh: "插件总数"),
                        value: catalog.count,
                        valueColor: palette.ink,
                        dotColor: nil
                    )
                    summaryMetric(
                        title: lang.t("Enabled", zh: "已启用"),
                        value: catalog.enabledCount,
                        valueColor: palette.ink,
                        dotColor: nil
                    )
                    summaryMetric(
                        title: lang.t("Running", zh: "运行中"),
                        value: catalog.runningWorkerCount,
                        valueColor: catalog.runningWorkerCount > 0 ? palette.ok : palette.secondary,
                        dotColor: catalog.runningWorkerCount > 0 ? palette.okDot : nil
                    )
                    summaryMetric(
                        title: catalog.erroredWorkerCount > 0
                            ? lang.t("Errored", zh: "异常")
                            : lang.t("Stopped", zh: "已停止"),
                        value: catalog.erroredWorkerCount > 0 ? catalog.erroredWorkerCount : catalog.stoppedWorkerCount,
                        valueColor: catalog.erroredWorkerCount > 0
                            ? palette.bad
                            : (catalog.stoppedWorkerCount > 0 ? palette.need : palette.secondary),
                        dotColor: catalog.erroredWorkerCount > 0
                            ? palette.bad
                            : (catalog.stoppedWorkerCount > 0 ? palette.needDot : nil)
                    )
                }

                if catalog.startingWorkerCount > 0 || (catalog.erroredWorkerCount > 0 && catalog.stoppedWorkerCount > 0) {
                    Divider()
                        .overlay(palette.line)

                    HStack(spacing: 12) {
                        if catalog.erroredWorkerCount > 0 {
                            summaryFootnoteChip(
                                dotColor: palette.bad,
                                text: lang.t("\(catalog.erroredWorkerCount) errored", zh: "异常 \(catalog.erroredWorkerCount)"),
                                textColor: palette.bad
                            )
                        }
                        if catalog.startingWorkerCount > 0 {
                            summaryFootnoteChip(
                                dotColor: palette.working,
                                text: lang.t("\(catalog.startingWorkerCount) starting", zh: "启动中 \(catalog.startingWorkerCount)"),
                                textColor: palette.working
                            )
                        }
                        if catalog.stoppedWorkerCount > 0 {
                            summaryFootnoteChip(
                                dotColor: palette.needDot,
                                text: lang.t("\(catalog.stoppedWorkerCount) stopped", zh: "已停止 \(catalog.stoppedWorkerCount)"),
                                textColor: palette.need
                            )
                        }
                        Spacer(minLength: 0)
                    }
                }
            }
            .padding(.vertical, 4)
            .listRowBackground(palette.card)
        }
    }

    private func summaryMetric(title: String, value: Int, valueColor: Color, dotColor: Color?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                if let dotColor {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6, height: 6)
                }
                Text(title)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            Text("\(value)")
                .font(.title3.weight(.semibold).monospacedDigit())
                .foregroundStyle(valueColor)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(palette.line, lineWidth: 0.5)
        )
        .accessibilityElement(children: .combine)
    }

    private func summaryFootnoteChip(dotColor: Color, text: String, textColor: Color) -> some View {
        HStack(spacing: 5) {
            Circle()
                .fill(dotColor)
                .frame(width: 6, height: 6)
            Text(text)
                .font(.caption2.weight(.medium).monospacedDigit())
                .foregroundStyle(textColor)
        }
    }

    // MARK: - Plugin Card Row

    @ViewBuilder
    private func pluginSection(_ rows: [PluginCatalog.Row], title: String) -> some View {
        if !rows.isEmpty {
            Section {
                ForEach(rows) { row in
                    PluginWorkerRow(row: row, isToggling: togglingIDs.contains(row.id),
                                    isRestarting: restartingIDs.contains(row.id), canToggle: canToggle, canRestart: canRestart) { next in
                        Task { await togglePlugin(row.plugin, enabled: next) }
                    } onRestart: {
                        Task { await restartWorker(row.plugin) }
                    }
                    .listRowBackground(palette.card)
                    .listRowSeparatorTint(palette.line)
                }
            } header: {
                ListHeader(title: title, detail: "\(rows.count)")
            }
        }
    }

    // MARK: - Empty / Loading / Error Sections

    private func errorBannerSection(_ message: String) -> some View {
        Section {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.footnote)
                    .foregroundStyle(palette.bad)
                    .padding(.top, 1)

                Text(message)
                    .font(.footnote)
                    .foregroundStyle(palette.bad)
                    .fixedSize(horizontal: false, vertical: true)

                Spacer(minLength: 4)

                Button {
                    withAnimation(.easeOut(duration: 0.15)) {
                        errorMessage = nil
                    }
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .padding(4)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }
            .listRowBackground(palette.badBackground)
        }
    }

    private var notPairedSection: some View {
        Section {
            ContentUnavailableView(
                lang.t("Not Connected to Mac", zh: "尚未连接 Mac"),
                systemImage: "laptopcomputer.slash",
                description: Text(lang.t(
                    "Pair and connect ELO on your Mac to manage bundled plugins and background workers.",
                    zh: "配对并连接 Mac 端 ELO 后，即可管理内置插件开关与后台程序。"
                ))
            )
            .foregroundStyle(palette.ink)
            .listRowBackground(palette.card)
        }
    }

    private var upgradeMacSection: some View {
        Section {
            ContentUnavailableView(
                lang.t("Mac Update Required", zh: "需要升级 Mac 端 ELO"),
                systemImage: "puzzlepiece.extension",
                description: Text(lang.t(
                    "Update ELO on your Mac to inspect bundled plugins and restart background workers from iOS.",
                    zh: "请升级 Mac 端 ELO，以在手机端管理插件启停并重启后台程序。"
                ))
            )
            .foregroundStyle(palette.ink)
            .listRowBackground(palette.card)
        }
    }

    private var loadingSection: some View {
        Section {
            VStack(spacing: 12) {
                ProgressView()
                    .tint(palette.secondary)
                Text(lang.t("Loading plugins from Mac…", zh: "正在从 Mac 加载插件与后台程序状态…"))
                    .font(.subheadline)
                    .foregroundStyle(palette.secondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 28)
            .listRowBackground(palette.card)
        }
    }

    private var loadFailedEmptySection: some View {
        Section {
            VStack(spacing: 14) {
                Image(systemName: "puzzlepiece.extension")
                    .font(.system(size: 28, weight: .regular))
                    .foregroundStyle(palette.secondary)
                Text(lang.t("Unable to Load Plugins", zh: "未能加载插件状态"))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Button {
                    Haptics.tap()
                    Task { await loadPlugins(isRefresh: true) }
                } label: {
                    Text(lang.t("Retry", zh: "重试"))
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .frame(maxWidth: 180)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
            .listRowBackground(palette.card)
        }
    }

    private var emptyPluginsSection: some View {
        Section {
            ContentUnavailableView(
                lang.t("No Bundled Plugins", zh: "暂无插件"),
                systemImage: "puzzlepiece.extension",
                description: Text(lang.t(
                    "No plugins are currently registered on your paired Mac.",
                    zh: "当前配对的 Mac 端尚未注册任何插件。"
                ))
            )
            .foregroundStyle(palette.ink)
            .listRowBackground(palette.card)
        }
    }

    // MARK: - Floating Toast

    private func toastBanner(_ notice: ToastNotice) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark.circle.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ok)
            Text(notice.message)
                .font(.footnote.weight(.medium))
                .foregroundStyle(palette.ink)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button {
                toastTask?.cancel()
                toast = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                    .padding(4)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(palette.sheet, in: Capsule())
        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.75))
        .shadow(color: palette.shadow, radius: 12, y: 4)
    }

    private func showToast(_ message: String) {
        toastTask?.cancel()
        let next = ToastNotice(message: message)
        toast = next
        toastTask = Task {
            try? await Task.sleep(for: .seconds(2.8))
            guard !Task.isCancelled else { return }
            if toast?.id == next.id {
                toast = nil
            }
        }
    }

    // MARK: - Actions

    private func loadPlugins(isRefresh: Bool) async {
        let currentScope = scope
        guard currentScope.isRemote, currentScope.supportsList else { return }
        guard loadingScope != currentScope, togglingIDs.isEmpty, restartingIDs.isEmpty else { return }

        loadingScope = currentScope
        if !isRefresh {
            errorMessage = nil
        }
        defer {
            if loadingScope == currentScope {
                loadingScope = nil
            }
        }

        do {
            let result = try await store.fetchMobilePlugins()
            let prepared = await PluginCatalog.prepare(result.plugins)
            guard !Task.isCancelled, scope == currentScope else { return }
            snapshot = prepared
            errorMessage = nil
        } catch {
            guard !Task.isCancelled, scope == currentScope else { return }
            errorMessage = error.localizedDescription
        }
    }

    private func togglePlugin(_ plugin: MobilePluginStatus, enabled: Bool) async {
        let currentScope = scope
        guard canToggle, !isLoading, !togglingIDs.contains(plugin.id), !restartingIDs.contains(plugin.id) else { return }

        togglingIDs.insert(plugin.id)
        errorMessage = nil
        defer { if scope == currentScope { togglingIDs.remove(plugin.id) } }

        do {
            let result = try await store.toggleMobilePlugin(pluginID: plugin.id, enabled: enabled)
            let row = await PluginCatalog.prepare(result.plugin)
            guard !Task.isCancelled, scope == currentScope else { return }
            snapshot?.replace(row)
            if result.ok {
                Haptics.success()
                let label = result.plugin.enabled
                    ? lang.t("\(result.plugin.name) enabled", zh: "已启用「\(result.plugin.name)」")
                    : lang.t("\(result.plugin.name) disabled", zh: "已停用「\(result.plugin.name)」")
                showToast(label)
            } else {
                Haptics.warning()
                errorMessage = row.error
                    ?? lang.t(
                        "Failed to update \(result.plugin.name).",
                        zh: "更新插件「\(result.plugin.name)」状态失败。"
                    )
            }
        } catch {
            guard !Task.isCancelled, scope == currentScope else { return }
            Haptics.warning()
            errorMessage = error.localizedDescription
        }
    }

    private func restartWorker(_ plugin: MobilePluginStatus) async {
        let currentScope = scope
        guard canRestart, !isLoading, !restartingIDs.contains(plugin.id), !togglingIDs.contains(plugin.id) else { return }

        restartingIDs.insert(plugin.id)
        errorMessage = nil
        defer { if scope == currentScope { restartingIDs.remove(plugin.id) } }

        do {
            let result = try await store.restartMobilePluginWorker(pluginID: plugin.id)
            let row = await PluginCatalog.prepare(result.plugin)
            guard !Task.isCancelled, scope == currentScope else { return }
            snapshot?.replace(row)
            if result.ok {
                Haptics.success()
                showToast(lang.t(
                    "Restarted \(result.plugin.name) worker",
                    zh: "已重启「\(result.plugin.name)」后台程序"
                ))
            } else {
                Haptics.warning()
                errorMessage = row.error
                    ?? lang.t(
                        "Failed to restart \(result.plugin.name) worker.",
                        zh: "重启「\(result.plugin.name)」后台程序失败。"
                    )
            }
        } catch {
            guard !Task.isCancelled, scope == currentScope else { return }
            Haptics.warning()
            errorMessage = error.localizedDescription
        }
    }
}

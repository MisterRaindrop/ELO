import SwiftUI
import MoshiCore

/// Inbox summary settings, host-managed plugin providers and Claude quota polling.
struct AISettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var snapshot: MobileAiSettingsSnapshot?
    @State private var page = SettingsPageState()

    private enum SaveTarget { case summary, polling }
    @State private var saving: SaveTarget?

    /// Local draft for Section 1's optional model override (for the active concrete summary provider).
    @State private var summaryModelDraft = ""
    @State private var summaryDraftError: String?

    /// Cached model catalogs keyed by concrete provider ("deepseek" | "openai" | "custom").
    @State private var catalogsByProvider: [String: MobilePluginModelCatalog] = [:]
    @State private var loadingCatalogProviders: Set<String> = []
    @State private var catalogErrors: [String: String] = [:]

    @State private var summaryPickerProvider: ConcreteProvider?

    init() {}

    private enum SummaryProvider: String, CaseIterable, Identifiable, Sendable {
        case followDefault = "follow-default"
        case deepseek
        case openai
        case custom

        var id: String { rawValue }
    }

    private enum ConcreteProvider: String, CaseIterable, Identifiable, Sendable {
        case deepseek
        case openai
        case custom

        var id: String { rawValue }
    }

    private var isMutating: Bool { saving != nil }

    private var connectionKey: SettingsConnection {
        SettingsConnection(store, capability: "mobile:ai-settings-get")
    }

    var body: some View {
        List {
            if !store.isRemote {
                VStack(spacing: 6) {
                    Image(systemName: "sparkles")
                        .font(.system(size: 22, weight: .regular))
                        .foregroundStyle(palette.muted)
                        .padding(.bottom, 4)
                        .accessibilityHidden(true)
                    Text(lang.t("Pair Your Mac First", zh: "请先配对 Mac"))
                        .font(EloTypography.settingsTitle)
                        .tracking(EloTypography.settingsTitleTracking)
                        .foregroundStyle(palette.ink)
                    Text(lang.t(
                        "Connect to your Mac to manage inbox summaries and usage polling. API keys stay in Mac Keychain.",
                        zh: "连接 Mac 后可管理收件箱摘要与用量轮询，API 密钥仅存放在 Mac 钥匙串。"
                    ))
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineSpacing(1.5)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 8)
                .padding(.vertical, 20)
                .accessibilityElement(children: .combine)
                .listRowBackground(palette.settingsCard)
            } else if let snapshot {
                AISettingsFeedback(page: page)
                Group {
                    inboxSummarySection(snapshot)
                    defaultPluginModelSection(snapshot)
                    usagePollingSection(snapshot)
                }
                .disabled(isMutating || page.isLoading)
            } else if let message = page.loadError {
                VStack(alignment: .leading, spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(lang.t("Unable to Load AI Settings", zh: "无法读取 AI 设置"))
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                        Text(message)
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(palette.secondary)
                            .lineSpacing(1.5)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Button(lang.t("Retry", zh: "重试")) {
                        Task { await loadSettings(forceCatalogRefresh: true) }
                    }
                    .buttonStyle(PrimaryCapsuleStyle())
                }
                .padding(.vertical, 4)
                .listRowBackground(palette.settingsCard)
            } else {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                        .tint(palette.secondary)
                    Text(lang.t("Loading AI settings from Mac…", zh: "正在从 Mac 读取 AI 设置…"))
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.secondary)
                }
                .accessibilityElement(children: .combine)
                .listRowBackground(palette.settingsCard)
            }
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("AI Summary & Plugin Models", zh: "AI 摘要与插件模型"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                SettingsRefreshButton(loading: page.isLoading, disabled: !store.isRemote || isMutating) {
                    await loadSettings(forceCatalogRefresh: true)
                }
            }
        }
        .refreshable { await loadSettings(forceCatalogRefresh: true) }
        .task(id: connectionKey) {
            page.reset()
            snapshot = nil
            summaryPickerProvider = nil
            catalogsByProvider.removeAll()
            catalogErrors.removeAll()
            loadingCatalogProviders.removeAll()
            saving = nil
            await loadSettings(forceCatalogRefresh: false)
        }
        .sheet(item: $summaryPickerProvider) { option in
            let provider = option.rawValue
            ModelCatalogPickerSheet(
                providerTitle: providerTitle(provider),
                allowsClearOverride: true,
                selectedModel: summaryModelDraft,
                catalog: catalogsByProvider[provider],
                isLoading: loadingCatalogProviders.contains(provider),
                errorMessage: catalogErrors[provider],
                onRefresh: { await loadCatalog(for: provider, refresh: true) },
                onSelect: { chosen in
                    Haptics.select()
                    summaryModelDraft = chosen
                    summaryDraftError = nil
                    summaryPickerProvider = nil
                }
            )
        }
    }

    // MARK: - Section 1: Inbox AI Summary

    private func inboxSummarySection(_ snapshot: MobileAiSettingsSnapshot) -> some View {
        let summary = snapshot.aiSummary
        let settings = summary.settings
        let resolved = summary.resolved
        let available = summary.availableProviders
        let selectedProvider = settings.provider
        let concreteSummaryProvider = selectedProvider == SummaryProvider.followDefault.rawValue ? nil : selectedProvider

        return Section {
            // 1. Enable toggle (saves immediately)
            HStack(spacing: 12) {
                rowLabel(
                    lang.t("Enable Inbox AI Summary", zh: "启用收件箱智能摘要"),
                    subtitle: lang.t(
                        "Summarize finished turns into crisp titles and progress cards",
                        zh: "每轮任务结束时自动归纳标题与进度卡片"
                    )
                )
                Spacer(minLength: 8)
                if saving == .summary {
                    ProgressView()
                        .controlSize(.small)
                        .tint(palette.secondary)
                }
                Toggle("", isOn: Binding(
                    get: { settings.enabled },
                    set: { next in
                        Task { await saveSummaryEnabled(next, current: settings) }
                    }
                ))
                .labelsHidden()
                .tint(palette.switchOn)
                .disabled(saving == .summary)
                .accessibilityLabel(lang.t("Enable Inbox AI Summary", zh: "启用收件箱智能摘要"))
            }
            .padding(.vertical, 2)
            .listRowBackground(palette.settingsCard)

            // 2. Live readiness status row
            readinessStatusRow(resolved)
                .listRowBackground(palette.settingsCard)

            // 3. Provider selector
            VStack(alignment: .leading, spacing: 4) {
                groupLabel(lang.t("Summary Model Source", zh: "摘要模型来源"))

                VStack(spacing: 0) {
                    ForEach(Array(SummaryProvider.allCases.enumerated()), id: \.element.id) { index, option in
                        if index > 0 {
                            // Starts at the option title, like the list's own row separators.
                            Rectangle()
                                .fill(palette.subtleLine)
                                .frame(height: 0.5)
                                .padding(.leading, Self.providerMarkWidth + Self.providerMarkSpacing)
                        }
                        summaryProviderRow(
                            option: option,
                            selected: selectedProvider == option.rawValue,
                            available: available,
                            pluginModel: snapshot.pluginModel,
                            disabled: saving == .summary
                        ) {
                            guard selectedProvider != option.rawValue else { return }
                            Task { await selectSummaryProvider(option.rawValue, current: settings) }
                        }
                    }
                }
            }
            .padding(.top, 4)
            .listRowBackground(palette.settingsCard)

            // 4. Optional model override when concrete provider != follow-default
            if let concreteSummaryProvider {
                summaryModelOverrideRow(
                    provider: concreteSummaryProvider,
                    currentSettings: settings
                )
                .listRowBackground(palette.settingsCard)
            }
        } header: {
            EloSettingsSectionHeader(lang.t("Inbox AI Summary", zh: "收件箱智能摘要"))
        } footer: {
            EloSettingsSectionFooter(lang.t(
                "Summaries are cached per turn on your Mac. When disabled or unconfigured, ELO falls back to local rule extraction.",
                zh: "摘要按轮次在 Mac 本地缓存；关闭或未配密钥时自动回退到本地规则提取。"
            ))
        }
    }

    private func readinessStatusRow(_ resolved: MobileAiSummaryResolved) -> some View {
        let providerLabel = nonEmptyModelText(resolved.providerLabel) ?? providerTitle(resolved.provider)
        let modelText = nonEmptyModelText(resolved.model)
        let reasonText = nonEmptyModelText(resolved.reason)
            ?? lang.t("API key not configured", zh: "尚未配置 API 密钥")

        let statusText: String = if resolved.ready {
            if let modelText {
                lang.t("Ready · \(providerLabel) · \(modelText)", zh: "已就绪 · \(providerLabel) · \(modelText)")
            } else {
                lang.t("Ready · \(providerLabel)", zh: "已就绪 · \(providerLabel)")
            }
        } else {
            lang.t("Not Ready · \(reasonText)", zh: "暂不可用 · \(reasonText)")
        }

        return VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Circle()
                    .fill(resolved.ready ? palette.dotOk : palette.dotWait)
                    .frame(width: 6.5, height: 6.5)
                    // Sits on the first line's x-height when the status wraps.
                    .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 1 }
                    .accessibilityHidden(true)
                Text(statusText)
                    .font(EloTypography.settingsValue.weight(.medium))
                    .foregroundStyle(resolved.ready ? palette.ok : palette.need)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                resolved.ready ? palette.okBackground : palette.needBackground,
                in: RoundedRectangle(cornerRadius: 11, style: .continuous)
            )

            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "key.fill")
                    .font(.system(size: 9.5, weight: .regular))
                    .foregroundStyle(palette.muted)
                    .accessibilityHidden(true)
                Text(lang.t(
                    "API keys stay in Mac Keychain. Changes here apply only to inbox summaries.",
                    zh: "密钥仅保存在 Mac 钥匙串。此处的模型选择仅用于收件箱摘要。"
                ))
                .font(EloTypography.settingsSubtitle)
                .foregroundStyle(palette.secondary)
                .lineSpacing(1.5)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 2)
        }
        .padding(.vertical, 4)
    }

    private func summaryProviderRow(
        option: SummaryProvider,
        selected: Bool,
        available: MobileAvailableProviders,
        pluginModel: MobilePluginModelSettings,
        disabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: Self.providerMarkSpacing) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 17, weight: .regular))
                    .foregroundStyle(selected ? palette.ink : palette.faint)
                    .frame(width: Self.providerMarkWidth)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    // One weight for every option; the mark alone carries the selection.
                    Text(providerTitle(option.rawValue))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                    if option == .followDefault {
                        Text(followDefaultSubtitle(pluginModel: pluginModel))
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 8)

                if option != .followDefault {
                    keyAvailabilityBadge(hasKey: hasApiKey(for: option.rawValue, in: available))
                }
            }
            .padding(.vertical, 7)
            .frame(minHeight: 40)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }

    private func summaryModelOverrideRow(
        provider: String,
        currentSettings: MobileAiSummarySettings
    ) -> some View {
        let savedValue = modelValue(for: provider, in: currentSettings.models)
        let trimmedDraft = summaryModelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let isDirty = trimmedDraft != savedValue
        let catalog = catalogsByProvider[provider]
        let isCatalogLoading = loadingCatalogProviders.contains(provider)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                groupLabel(lang.t("Model Override (Optional)", zh: "指定模型（可选）"))
                Spacer(minLength: 8)
                if let catalog, !catalog.models.isEmpty {
                    catalogCountBadge(count: catalog.models.count)
                }
            }

            HStack(spacing: 8) {
                TextField(
                    lang.t("Model ID (optional)", zh: "模型 ID（可选）"),
                    text: $summaryModelDraft
                )
                .font(EloTypography.settingsBody.monospaced())
                .foregroundStyle(palette.ink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .onChange(of: summaryModelDraft) { _, _ in
                    summaryDraftError = nil
                }

                if !summaryModelDraft.isEmpty {
                    Button {
                        Haptics.tap()
                        summaryModelDraft = ""
                        summaryDraftError = nil
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 15, weight: .regular))
                            .foregroundStyle(palette.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(lang.t("Clear model override", zh: "清除指定模型"))
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(palette.fill, in: RoundedRectangle(cornerRadius: 11, style: .continuous))

            Group {
                if let summaryDraftError {
                    Text(summaryDraftError)
                        .foregroundStyle(palette.need)
                } else {
                    Text(lang.t(
                        "Leave blank to use the host’s default model for this provider.",
                        zh: "留空则沿用主机为该供应商配置的默认模型。"
                    ))
                    .foregroundStyle(palette.secondary)
                }
            }
            .font(EloTypography.settingsSubtitle)
            .lineSpacing(1.5)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 2)

            HStack(spacing: 8) {
                Button {
                    Haptics.tap()
                    summaryPickerProvider = ConcreteProvider(rawValue: provider)
                    if catalogsByProvider[provider] == nil {
                        Task { await loadCatalog(for: provider, refresh: false) }
                    }
                } label: {
                    HStack(spacing: 6) {
                        if isCatalogLoading {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(palette.ink)
                        } else {
                            Image(systemName: "list.bullet")
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                        Text(lang.t("Pick Model", zh: "选择模型"))
                            .font(EloTypography.settingsButton)
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 13)
                    .frame(height: Self.actionCapsuleHeight)
                    .background(palette.fill, in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    Haptics.tap()
                    Task { await loadCatalog(for: provider, refresh: true) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: Self.actionCapsuleHeight, height: Self.actionCapsuleHeight)
                        .background(palette.fill, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(isCatalogLoading)
                .accessibilityLabel(lang.t("Refresh model catalog", zh: "刷新模型列表"))

                Spacer(minLength: 8)

                Button {
                    Task { await saveSummaryModelOverride(provider: provider, current: currentSettings) }
                } label: {
                    HStack(spacing: 6) {
                        if saving == .summary {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(palette.onAccent)
                        }
                        Text(lang.t("Save", zh: "保存"))
                            .font(EloTypography.settingsButton)
                    }
                    .foregroundStyle(isDirty ? palette.onAccent : palette.secondary)
                    .padding(.horizontal, 18)
                    .frame(height: Self.actionCapsuleHeight)
                    .background(isDirty ? palette.accent : palette.fill, in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(!isDirty || saving == .summary)
            }
            .padding(.top, 2)
        }
        .padding(.vertical, 4)
    }

    // MARK: - Section 2: Host-managed plugin models

    private func defaultPluginModelSection(_ snapshot: MobileAiSettingsSnapshot) -> some View {
        Section {
            ForEach(ConcreteProvider.allCases) { provider in
                LabeledContent {
                    // `ink2` rather than `secondary`: the row is already dimmed to 45%.
                    Text(lang.t("Configured on Host", zh: "服务端配置"))
                        .font(EloTypography.settingsValue)
                        .foregroundStyle(palette.ink2)
                } label: {
                    Text(provider == .custom
                         ? lang.t("Custom OpenAI-Compatible API", zh: "自定义 OpenAI 兼容接口")
                         : providerTitle(provider.rawValue))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                }
                .accessibilityAddTraits(provider.rawValue == snapshot.pluginModel.provider ? [.isSelected] : [])
                .disabled(true)
                .opacity(0.45)
                .listRowBackground(palette.settingsCard)
            }
        } header: {
            EloSettingsSectionHeader(lang.t("Default Plugin Model (Managed on Host)", zh: "默认插件模型（由服务端托管）"))
        } footer: {
            EloSettingsSectionFooter(lang.t(
                "API keys and plugin models are configured and invoked on the host server. Editing from iPhone is currently disabled.",
                zh: "API 密钥与插件模型仅在服务端配置与调用，手机端当前置灰暂不可修改。"
            ))
        }
    }

    // MARK: - Section 3: Usage & Account Polling

    private func usagePollingSection(_ snapshot: MobileAiSettingsSnapshot) -> some View {
        Section {
            HStack(spacing: 12) {
                rowLabel(
                    lang.t("Claude Usage Polling", zh: "Claude 用量轮询"),
                    subtitle: lang.t(
                        "Periodically refresh 5-hour & weekly quota on Mac",
                        zh: "由 Mac 定期刷新 5 小时与每周额度"
                    )
                )
                Spacer(minLength: 8)
                if saving == .polling {
                    ProgressView()
                        .controlSize(.small)
                        .tint(palette.secondary)
                }
                Toggle("", isOn: Binding(
                    get: { snapshot.claudeUsagePolling },
                    set: { next in
                        Task { await saveClaudeUsagePolling(next) }
                    }
                ))
                .labelsHidden()
                .tint(palette.switchOn)
                .disabled(saving == .polling)
                .accessibilityLabel(lang.t("Claude Usage Polling", zh: "Claude 用量轮询"))
            }
            .padding(.vertical, 2)
            .listRowBackground(palette.settingsCard)
        } header: {
            EloSettingsSectionHeader(lang.t("Background Quota Sync", zh: "后台额度同步"))
        } footer: {
            EloSettingsSectionFooter(lang.t(
                "When enabled, your Mac periodically polls Claude 5-hour and weekly quota so iPhone and Home Screen Widgets stay up to date.",
                zh: "开启后，Mac 将定期刷新 Claude 5 小时及每周额度，同步到 iPhone 与桌面小组件。"
            ))
        }
    }

    // MARK: - Shared Row Typography

    /// Width of the provider selection mark, and its gap to the option title.
    private static let providerMarkWidth: CGFloat = 20
    private static let providerMarkSpacing: CGFloat = 10
    /// Height shared by the inline action capsules so they line up on one row.
    private static let actionCapsuleHeight: CGFloat = 34

    /// Row title paired with its quieter description.
    private func rowLabel(_ title: String, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
            Text(subtitle)
                .font(EloTypography.settingsSubtitle)
                .foregroundStyle(palette.secondary)
                .lineSpacing(1.5)
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    /// Small label above a group of controls inside a card, on the section-header scale.
    private func groupLabel(_ title: String) -> some View {
        Text(title)
            .font(EloTypography.settingsSectionHeader)
            .tracking(EloTypography.settingsSectionHeaderTracking)
            .foregroundStyle(palette.secondary)
    }

    // MARK: - Shared Badges

    private func keyAvailabilityBadge(hasKey: Bool) -> some View {
        Text(hasKey ? lang.t("Key Saved", zh: "已配密钥") : lang.t("No Key", zh: "未配密钥"))
            .font(EloTypography.settingsBadge)
            .foregroundStyle(hasKey ? palette.ok : palette.secondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(hasKey ? palette.okBackground : palette.fill, in: Capsule())
    }

    private func catalogCountBadge(count: Int) -> some View {
        Text(lang.t("\(count) models", zh: "\(count) 个模型"))
            .font(EloTypography.settingsBadge.monospacedDigit())
            .foregroundStyle(palette.secondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(palette.fill, in: Capsule())
    }

    // MARK: - Data Loading & Mutations

    private func loadSettings(forceCatalogRefresh: Bool) async {
        guard !isMutating, let loaded = await page.load(
            hasSnapshot: snapshot != nil, connection: { connectionKey }, fetch: store.fetchMobileAiSettings
        ) else { return }
        let previous = snapshot
        if previous == nil || previous?.aiSummary.settings.provider != loaded.aiSummary.settings.provider
            || previous.map({ modelValue(for: $0.aiSummary.settings.provider, in: $0.aiSummary.settings.models) }) == summaryModelDraft {
            syncSummaryDraft(from: loaded.aiSummary.settings)
        }
        snapshot = loaded
        let provider = loaded.aiSummary.settings.provider
        if provider != SummaryProvider.followDefault.rawValue {
            await loadCatalog(for: provider, refresh: forceCatalogRefresh)
        }
    }

    private func loadCatalog(for provider: String, refresh: Bool) async {
        guard ConcreteProvider(rawValue: provider) != nil else { return }
        guard !Task.isCancelled, store.isRemote, refresh || catalogsByProvider[provider] == nil,
              loadingCatalogProviders.insert(provider).inserted else { return }
        let scope = connectionKey
        catalogErrors[provider] = nil
        defer { if scope == connectionKey { loadingCatalogProviders.remove(provider) } }

        do {
            let catalog = try await store.fetchMobilePluginModelCatalog(provider: provider, refresh: refresh)
            guard !Task.isCancelled, scope == connectionKey else { return }
            catalogsByProvider[provider] = catalog
            if refresh {
                Haptics.select()
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            catalogErrors[provider] = error.localizedDescription
            if refresh {
                Haptics.warning()
            }
        }
    }

    // Every settings write returns the full snapshot. Serializing them prevents
    // a slower reply from rolling back a different section's successful update.
    private func save(_ target: SaveTarget, notice: String, syncSummary: Bool = false,
                      perform: () async throws -> MobileAiSettingsSnapshot) async -> Bool {
        guard !isMutating, !page.isLoading, store.isRemote else { return false }
        let scope = connectionKey
        saving = target
        page.actionError = nil
        page.notice = nil
        defer { if scope == connectionKey { saving = nil } }
        do {
            let updated = try await perform()
            guard !Task.isCancelled, scope == connectionKey else { return false }
            if syncSummary || snapshot?.aiSummary.settings.provider != updated.aiSummary.settings.provider {
                syncSummaryDraft(from: updated.aiSummary.settings)
            }
            snapshot = updated
            Haptics.success()
            page.showNotice(notice)
            return true
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return false }
            Haptics.warning()
            page.actionError = error.localizedDescription
            return false
        }
    }

    private func saveSummaryEnabled(_ enabled: Bool, current: MobileAiSummarySettings) async {
        guard enabled != current.enabled else { return }
        Haptics.select()
        var next = current
        next.enabled = enabled
        let notice = enabled
            ? lang.t("Inbox AI summary enabled", zh: "已启用收件箱智能摘要")
            : lang.t("Inbox AI summary disabled", zh: "已关闭收件箱智能摘要")
        _ = await save(.summary, notice: notice) { try await store.saveMobileAiSummarySettings(next) }
    }

    private func selectSummaryProvider(_ provider: String, current: MobileAiSummarySettings) async {
        Haptics.select()
        var next = current
        next.provider = provider
        let notice = lang.t("Summary provider set to \(providerTitle(provider))", zh: "摘要模型来源已切换为\(providerTitle(provider))")
        let saved = await save(.summary, notice: notice) { try await store.saveMobileAiSummarySettings(next) }
        if saved { await loadCatalog(for: provider, refresh: false) }
    }

    private func saveSummaryModelOverride(provider: String, current: MobileAiSummarySettings) async {
        let trimmed = summaryModelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if let problem = validateModelName(trimmed) {
            summaryDraftError = problem
            Haptics.warning()
            return
        }
        var next = current
        next.models = updatingProviderModels(current.models, provider: provider, model: trimmed)
        let notice = trimmed.isEmpty
            ? lang.t("Summary model override cleared", zh: "已清除摘要指定模型，改用默认模型")
            : lang.t("Summary model saved", zh: "已保存摘要指定模型")
        _ = await save(.summary, notice: notice, syncSummary: true) { try await store.saveMobileAiSummarySettings(next) }
    }

    private func saveClaudeUsagePolling(_ enabled: Bool) async {
        guard snapshot?.claudeUsagePolling != enabled else { return }
        Haptics.select()
        let notice = enabled
            ? lang.t("Claude usage polling enabled", zh: "已开启 Claude 用量轮询")
            : lang.t("Claude usage polling disabled", zh: "已关闭 Claude 用量轮询")
        _ = await save(.polling, notice: notice) { try await store.setMobileClaudeUsagePolling(enabled) }
    }

    private func syncSummaryDraft(from settings: MobileAiSummarySettings) {
        if settings.provider == SummaryProvider.followDefault.rawValue {
            summaryModelDraft = ""
        } else {
            summaryModelDraft = modelValue(for: settings.provider, in: settings.models)
        }
        summaryDraftError = nil
    }

    private func hasApiKey(for provider: String, in available: MobileAvailableProviders) -> Bool {
        switch provider {
        case "deepseek": return available.deepseek
        case "openai": return available.openai
        case "custom": return available.custom
        default: return false
        }
    }

    private func modelValue(for provider: String, in models: MobileProviderModels) -> String {
        switch provider {
        case "deepseek": return models.deepseek
        case "openai": return models.openai
        case "custom": return models.custom
        default: return ""
        }
    }

    private func updatingProviderModels(
        _ models: MobileProviderModels,
        provider: String,
        model: String
    ) -> MobileProviderModels {
        MobileProviderModels(
            deepseek: provider == "deepseek" ? model : models.deepseek,
            openai: provider == "openai" ? model : models.openai,
            custom: provider == "custom" ? model : models.custom
        )
    }

    private func providerTitle(_ provider: String) -> String {
        switch provider {
        case "follow-default":
            return lang.t("Follow Default", zh: "跟随默认")
        case "deepseek":
            return "DeepSeek"
        case "openai":
            return "OpenAI"
        case "custom":
            return lang.t("OpenAI-Compatible", zh: "自定义兼容")
        default:
            return provider
        }
    }

    private func followDefaultSubtitle(pluginModel: MobilePluginModelSettings) -> String {
        let providerName = providerTitle(pluginModel.provider)
        let configuredModel = nonEmptyModelText(modelValue(for: pluginModel.provider, in: pluginModel.models))
        if let configuredModel {
            return lang.t("Inherits \(providerName) · \(configuredModel)", zh: "当前默认：\(providerName) · \(configuredModel)")
        }
        return lang.t("Inherits \(providerName)", zh: "当前默认：\(providerName)")
    }

    private func validateModelName(_ value: String) -> String? {
        if value.isEmpty { return nil }
        let count = value.count
        if count > 200 {
            return lang.t("Model name is too long (max 200 characters)", zh: "模型名太长（最多 200 个字符）")
        }
        if value.rangeOfCharacter(from: .whitespacesAndNewlines) != nil
            || value.rangeOfCharacter(from: .controlCharacters) != nil {
            return lang.t("Model name cannot contain spaces or line breaks", zh: "模型名里不能包含空格或换行")
        }
        if value.hasPrefix("sk-") && count >= 19 {
            return lang.t("Enter a model ID here, not an API key", zh: "这里请填模型名，API 密钥请在 Mac 端配置")
        }
        return nil
    }
}

/// Inline feedback shared by the AI settings and hibernation policy rows.
struct AISettingsFeedback: View {
    let page: SettingsPageState
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        if let error = page.actionError {
            HStack(spacing: 8) {
                message(error, symbol: "exclamationmark.circle")
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.bad)
                Spacer(minLength: 4)
                Button { page.actionError = nil } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        // Wider than the glyph so it is easy to hit, without growing the row.
                        .frame(width: 28, height: 20, alignment: .trailing)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }
            .listRowBackground(palette.settingsCard)
        } else if let notice = page.notice {
            message(notice, symbol: "checkmark.circle")
                .font(EloTypography.settingsSubtitle.weight(.medium))
                .foregroundStyle(palette.ok)
                .listRowBackground(palette.settingsCard)
                .task(id: page.noticeID) {
                    let id = page.noticeID
                    do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
                    guard page.noticeID == id else { return }
                    withAnimation(.easeOut(duration: 0.2)) { page.notice = nil }
                }
        }
    }

    /// The symbol takes the text's font, so the two stay paired at any size.
    private func message(_ text: String, symbol: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: symbol)
                .accessibilityHidden(true)
            Text(text)
                .lineSpacing(1.5)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

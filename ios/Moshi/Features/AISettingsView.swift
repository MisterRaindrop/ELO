import SwiftUI
import MoshiCore

/// Native iOS settings for Inbox AI Summary, Default Plugin Model (shared by Summary & Knowledge Base),
/// and Claude usage polling on the paired Mac.
struct AISettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var snapshot: MobileAiSettingsSnapshot?
    @State private var page = SettingsPageState()

    private enum SaveTarget { case summary, plugin, polling }
    @State private var saving: SaveTarget?

    /// Local draft for Section 1's optional model override (for the active concrete summary provider).
    @State private var summaryModelDraft = ""
    @State private var summaryDraftError: String?

    /// Local drafts for Section 2's default plugin model provider & per-provider model IDs.
    @State private var selectedPluginProvider = "deepseek"
    @State private var pluginModelDrafts: [String: String] = [
        "deepseek": "",
        "openai": "",
        "custom": "",
    ]
    @State private var pluginDraftError: String?

    /// Cached model catalogs keyed by concrete provider ("deepseek" | "openai" | "custom").
    @State private var catalogsByProvider: [String: MobilePluginModelCatalog] = [:]
    @State private var loadingCatalogProviders: Set<String> = []
    @State private var catalogErrors: [String: String] = [:]

    @State private var activePickerTarget: ModelPickerTarget?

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

    private enum ModelPickerTarget: String, Identifiable, Sendable {
        case summary
        case plugin

        var id: String { rawValue }
    }

    private var isMutating: Bool { saving != nil }

    private var connectionKey: SettingsConnection {
        SettingsConnection(store, capability: "mobile:ai-settings-get")
    }

    var body: some View {
        SyncedSettingsList(
            page: page, snapshot: snapshot,
            title: lang.t("AI Summary & Models", zh: "AI 摘要与模型"),
            pairingHint: lang.t(
                "AI summary and plugin model settings are stored on your paired Mac, and API keys stay in Mac Keychain.",
                zh: "AI 摘要与插件模型设置保存在已配对的 Mac 上，API 密钥仅存放在 Mac 钥匙串。"
            ),
            loadingTitle: lang.t("Loading AI settings from Mac…", zh: "正在从 Mac 读取 AI 设置…"),
            failureTitle: lang.t("Unable to Load AI Settings", zh: "无法读取 AI 设置"),
            saving: isMutating, refresh: { await loadSettings(forceCatalogRefresh: true) },
            icon: { Image(systemName: "sparkles").font(.system(size: 32)) }
        ) { snapshot in
            Group {
                inboxSummarySection(snapshot)
                defaultPluginModelSection(snapshot)
                usagePollingSection(snapshot)
            }
            .disabled(isMutating || page.isLoading)
        }
        .task(id: connectionKey) {
            page.reset()
            snapshot = nil
            activePickerTarget = nil
            catalogsByProvider.removeAll()
            catalogErrors.removeAll()
            loadingCatalogProviders.removeAll()
            pluginDraftError = nil
            saving = nil
            await loadSettings(forceCatalogRefresh: false)
        }
        .sheet(item: $activePickerTarget) { target in
            if let provider = pickerProvider(for: target) {
                ModelCatalogPickerSheet(
                    providerTitle: providerTitle(provider),
                    allowsClearOverride: target == .summary,
                    selectedModel: target == .summary ? summaryModelDraft : (pluginModelDrafts[provider] ?? ""),
                    catalog: catalogsByProvider[provider],
                    isLoading: loadingCatalogProviders.contains(provider),
                    errorMessage: catalogErrors[provider],
                    onRefresh: {
                        await loadCatalog(for: provider, refresh: true)
                    },
                    onSelect: { chosen in
                        Haptics.select()
                        switch target {
                        case .summary:
                            summaryModelDraft = chosen
                            summaryDraftError = nil
                        case .plugin:
                            pluginModelDrafts[provider] = chosen
                            pluginDraftError = nil
                        }
                        activePickerTarget = nil
                    }
                )
            }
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
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.t("Enable Inbox AI Summary", zh: "启用收件箱智能摘要"))
                        .font(.body)
                        .foregroundStyle(palette.ink)
                    Text(lang.t(
                        "Summarize finished turns into crisp titles and progress cards",
                        zh: "每轮任务结束时自动归纳标题与进度卡片"
                    ))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                }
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
                .tint(palette.ok)
                .disabled(saving == .summary)
                .accessibilityLabel(lang.t("Enable Inbox AI Summary", zh: "启用收件箱智能摘要"))
            }
            .padding(.vertical, 2)
            .listRowBackground(palette.card)

            // 2. Live readiness status row
            readinessStatusRow(resolved)
                .listRowBackground(palette.card)

            // 3. Provider selector
            VStack(alignment: .leading, spacing: 8) {
                Text(lang.t("Summary Model Source", zh: "摘要模型来源"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)

                VStack(spacing: 0) {
                    ForEach(Array(SummaryProvider.allCases.enumerated()), id: \.element.id) { index, option in
                        if index > 0 {
                            Divider()
                                .overlay(palette.line2)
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
            .padding(.vertical, 4)
            .listRowBackground(palette.card)

            // 4. Optional model override when concrete provider != follow-default
            if let concreteSummaryProvider {
                summaryModelOverrideRow(
                    provider: concreteSummaryProvider,
                    currentSettings: settings
                )
                .listRowBackground(palette.card)
            }
        } header: {
            ListHeader(title: lang.t("Inbox AI Summary", zh: "收件箱智能摘要"))
        } footer: {
            Text(lang.t(
                "Summaries are cached per turn on your Mac. When disabled or unconfigured, ELO falls back to local rule extraction.",
                zh: "摘要按轮次在 Mac 本地缓存；关闭或未配密钥时自动回退到本地规则提取。"
            ))
            .font(.caption)
            .foregroundStyle(palette.secondary)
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

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                Circle()
                    .fill(resolved.ready ? palette.okDot : palette.needDot)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(statusText)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(resolved.ready ? palette.ok : palette.need)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                resolved.ready ? palette.okBackground : palette.needBackground,
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )

            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "key.fill")
                    .font(.caption2)
                    .foregroundStyle(palette.secondary)
                    .padding(.top, 2)
                    .accessibilityHidden(true)
                Text(lang.t(
                    "API keys stay safely in your Mac Keychain. On iPhone you only switch providers and models.",
                    zh: "密钥仅安全保存在 Mac 钥匙串，手机端仅切换供应商与模型"
                ))
                .font(.caption)
                .foregroundStyle(palette.secondary)
            }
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
            HStack(spacing: 10) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 18, weight: .regular))
                    .foregroundStyle(selected ? palette.ink : palette.faint)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    Text(providerTitle(option.rawValue))
                        .font(.subheadline.weight(selected ? .semibold : .regular))
                        .foregroundStyle(palette.ink)
                    if option == .followDefault {
                        Text(followDefaultSubtitle(pluginModel: pluginModel))
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 8)

                if option != .followDefault {
                    keyAvailabilityBadge(hasKey: hasApiKey(for: option.rawValue, in: available))
                }
            }
            .padding(.vertical, 9)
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

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(lang.t("Model Override (Optional)", zh: "指定模型（可选）"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 8)
                if let catalog, !catalog.models.isEmpty {
                    catalogCountBadge(count: catalog.models.count)
                }
            }

            HStack(spacing: 8) {
                TextField(
                    modelPlaceholder(for: provider, isOverride: true),
                    text: $summaryModelDraft
                )
                .font(.subheadline.monospaced())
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
                            .foregroundStyle(palette.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(lang.t("Clear model override", zh: "清除指定模型"))
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(palette.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

            if let summaryDraftError {
                Text(summaryDraftError)
                    .font(.caption)
                    .foregroundStyle(palette.need)
            } else {
                Text(lang.t(
                    "Leave blank to inherit the model configured for this provider below.",
                    zh: "留空则沿用下方该供应商已配置的模型。"
                ))
                .font(.caption)
                .foregroundStyle(palette.secondary)
            }

            HStack(spacing: 8) {
                Button {
                    Haptics.tap()
                    activePickerTarget = .summary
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
                                .font(.caption.weight(.semibold))
                        }
                        Text(lang.t("Pick Model", zh: "选择模型"))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(palette.fill, in: Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    Haptics.tap()
                    Task { await loadCatalog(for: provider, refresh: true) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 32, height: 32)
                        .background(palette.fill, in: Circle())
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
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(isDirty ? palette.onAccent : palette.secondary)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(isDirty ? palette.accent : palette.fill, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(!isDirty || saving == .summary)
            }
        }
        .padding(.vertical, 4)
    }

    // MARK: - Section 2: Default Plugin Model

    private func defaultPluginModelSection(_ snapshot: MobileAiSettingsSnapshot) -> some View {
        let available = snapshot.aiSummary.availableProviders
        let provider = selectedPluginProvider
        let catalog = catalogsByProvider[provider]
        let isCatalogLoading = loadingCatalogProviders.contains(provider)
        let models = pluginModels
        let currentModel = modelValue(for: provider, in: models)
        let hasUnsaved = selectedPluginProvider != snapshot.pluginModel.provider || models != snapshot.pluginModel.models

        return Section {
            // 1. Segmented provider selector (zero blue, ELO pill style)
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(lang.t("Provider", zh: "模型供应商"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                    Spacer(minLength: 8)
                    keyAvailabilityBadge(hasKey: hasApiKey(for: provider, in: available))
                }

                HStack(spacing: 4) {
                    ForEach(ConcreteProvider.allCases) { option in
                        let selected = provider == option.rawValue
                        let keyReady = hasApiKey(for: option.rawValue, in: available)
                        Button {
                            guard selectedPluginProvider != option.rawValue else { return }
                            Haptics.select()
                            selectedPluginProvider = option.rawValue
                            pluginDraftError = nil
                            if catalogsByProvider[option.rawValue] == nil {
                                Task { await loadCatalog(for: option.rawValue, refresh: false) }
                            }
                        } label: {
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(keyReady ? palette.okDot : palette.faint)
                                    .frame(width: 6, height: 6)
                                    .accessibilityHidden(true)
                                Text(segmentedProviderTitle(option))
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.8)
                            }
                            .frame(maxWidth: .infinity, minHeight: 36)
                            .foregroundStyle(selected ? palette.ink : palette.secondary)
                            .background(selected ? palette.card : .clear, in: .rect(cornerRadius: 9))
                            .shadow(color: selected ? palette.shadow : .clear, radius: 2, y: 1)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected ? [.isSelected] : [])
                    }
                }
                .padding(3)
                .background(palette.fill, in: .rect(cornerRadius: 12))
            }
            .padding(.vertical, 4)
            .listRowBackground(palette.card)

            // 2. Model text field + catalog quick picks + refresh
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(lang.t("Model", zh: "默认模型"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                    Spacer(minLength: 8)
                    if let catalog {
                        catalogStatusBadge(catalog)
                    }
                }

                HStack(spacing: 8) {
                    TextField(
                        modelPlaceholder(for: provider, isOverride: false),
                        text: pluginModelBinding(for: provider)
                    )
                    .font(.subheadline.monospaced())
                    .foregroundStyle(palette.ink)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled(true)

                    if !(pluginModelDrafts[provider] ?? "").isEmpty {
                        Button {
                            Haptics.tap()
                            pluginModelDrafts[provider] = ""
                            pluginDraftError = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(palette.secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(lang.t("Clear model", zh: "清除模型名"))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(palette.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                if let pluginDraftError {
                    Text(pluginDraftError)
                        .font(.caption)
                        .foregroundStyle(palette.need)
                }

                if let catalog, !catalog.models.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(catalog.models.prefix(8), id: \.id) { option in
                                let isSelected = currentModel == option.id
                                let chipLabel = nonEmptyModelText(option.label) ?? option.id
                                Button {
                                    Haptics.select()
                                    pluginModelDrafts[provider] = option.id
                                    pluginDraftError = nil
                                } label: {
                                    Text(chipLabel)
                                        .font(.caption.weight(.medium))
                                        .lineLimit(1)
                                        .foregroundStyle(isSelected ? palette.onAccent : palette.ink)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .background(
                                            isSelected ? palette.accent : palette.fill,
                                            in: Capsule()
                                        )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.vertical, 1)
                    }
                }

                HStack(spacing: 8) {
                    Button {
                        Haptics.tap()
                        activePickerTarget = .plugin
                        if catalogsByProvider[provider] == nil {
                            Task { await loadCatalog(for: provider, refresh: false) }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "list.bullet")
                                .font(.caption.weight(.semibold))
                            Text(lang.t("Browse Catalog", zh: "选择模型目录"))
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(palette.fill, in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Button {
                        Haptics.tap()
                        Task { await loadCatalog(for: provider, refresh: true) }
                    } label: {
                        HStack(spacing: 5) {
                            if isCatalogLoading {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(palette.ink)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption.weight(.semibold))
                            }
                            Text(lang.t("Refresh List", zh: "刷新列表"))
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(palette.fill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isCatalogLoading)

                    Spacer(minLength: 0)
                }

                if let catalogError = catalogErrors[provider] {
                    Text(catalogError)
                        .font(.caption)
                        .foregroundStyle(palette.need)
                }
            }
            .padding(.vertical, 4)
            .listRowBackground(palette.card)

            // 3. Read-only customBaseUrl when custom is selected
            if provider == ConcreteProvider.custom.rawValue {
                customBaseUrlRow(snapshot.pluginModel.customBaseUrl)
                    .listRowBackground(palette.card)
            }

            // 4. Explicit Save action
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    Task { await savePluginModelSettings() }
                } label: {
                    HStack(spacing: 8) {
                        if saving == .plugin {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.onAccent)
                        }
                        Text(saving == .plugin
                             ? lang.t("Saving…", zh: "正在保存…")
                             : lang.t("Save Default Plugin Model", zh: "保存默认插件模型"))
                    }
                }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(!hasUnsaved || saving == .plugin)

                if !hasUnsaved {
                    Text(lang.t("Synced with Mac", zh: "已与 Mac 端同步"))
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                        .frame(maxWidth: .infinity, alignment: .center)
                }
            }
            .padding(.vertical, 4)
            .listRowBackground(palette.card)
        } header: {
            ListHeader(title: lang.t("Default Plugin Model (Summary / Knowledge)", zh: "默认插件模型（摘要 / 知识库共用）"))
        } footer: {
            Text(lang.t(
                "Used by inbox summary (when set to Follow Default) and Knowledge Base plugins on your Mac.",
                zh: "供收件箱智能摘要（选择跟随默认时）及 Mac 端知识库等插件共用。"
            ))
            .font(.caption)
            .foregroundStyle(palette.secondary)
        }
    }

    private func customBaseUrlRow(_ rawBaseUrl: String?) -> some View {
        let baseUrl = nonEmptyModelText(rawBaseUrl)
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(lang.t("Custom Base URL", zh: "自定义接口地址"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 8)
                Text(lang.t("Mac Only", zh: "仅 Mac 端编辑"))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(palette.fill, in: Capsule())
            }

            if let baseUrl {
                Text(baseUrl)
                    .font(.caption.monospaced())
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            } else {
                Text(lang.t("Not configured on Mac yet", zh: "尚未在 Mac 端配置接口地址"))
                    .font(.caption)
                    .foregroundStyle(palette.need)
            }

            Text(lang.t(
                "For security, Base URL and API keys can only be edited in ELO on your Mac.",
                zh: "出于安全考虑，自定义接口地址与 API 密钥仅在 Mac 端 ELO 中编辑。"
            ))
            .font(.caption)
            .foregroundStyle(palette.secondary)
        }
        .padding(.vertical, 4)
    }

    // MARK: - Section 3: Usage & Account Polling

    private func usagePollingSection(_ snapshot: MobileAiSettingsSnapshot) -> some View {
        Section {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(lang.t("Claude Usage Polling", zh: "Claude 用量轮询"))
                        .font(.body)
                        .foregroundStyle(palette.ink)
                    Text(lang.t(
                        "Periodically refresh 5-hour & weekly quota on Mac",
                        zh: "由 Mac 定期刷新 5 小时与每周额度"
                    ))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                }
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
                .tint(palette.ok)
                .disabled(saving == .polling)
                .accessibilityLabel(lang.t("Claude Usage Polling", zh: "Claude 用量轮询"))
            }
            .padding(.vertical, 2)
            .listRowBackground(palette.card)
        } header: {
            ListHeader(title: lang.t("Usage & Account Polling", zh: "用量与账号轮询"))
        } footer: {
            Text(lang.t(
                "When enabled, your Mac periodically polls Claude 5-hour and weekly quota so iPhone and Home Screen Widgets stay up to date.",
                zh: "开启后，Mac 将定期刷新 Claude 5 小时及每周额度，同步到 iPhone 与桌面小组件。"
            ))
            .font(.caption)
            .foregroundStyle(palette.secondary)
        }
    }

    // MARK: - Shared Badges

    private func keyAvailabilityBadge(hasKey: Bool) -> some View {
        Text(hasKey ? lang.t("Key Saved", zh: "已配密钥") : lang.t("No Key", zh: "未配密钥"))
            .font(.caption2.weight(.semibold))
            .foregroundStyle(hasKey ? palette.ok : palette.secondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(hasKey ? palette.okBackground : palette.fill, in: Capsule())
    }

    private func catalogCountBadge(count: Int) -> some View {
        Text(lang.t("\(count) models", zh: "\(count) 个模型"))
            .font(.caption2.weight(.semibold).monospacedDigit())
            .foregroundStyle(palette.diffBadge)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(palette.diffBadge.opacity(0.12), in: Capsule())
    }

    private func catalogStatusBadge(_ catalog: MobilePluginModelCatalog) -> some View {
        let count = catalog.models.count
        let label: String
        let color: Color
        let bg: Color

        switch catalog.status {
        case "fetched", "cached":
            label = lang.t("\(count) synced", zh: "已同步 \(count) 项")
            color = palette.diffBadge
            bg = palette.diffBadge.opacity(0.12)
        case "built-in-fallback":
            label = lang.t("Built-in (\(count))", zh: "内置列表 (\(count))")
            color = palette.secondary
            bg = palette.fill
        default:
            label = lang.t("Catalog unavailable", zh: "列表暂不可用")
            color = palette.need
            bg = palette.needBackground
        }

        return Text(label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(bg, in: Capsule())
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
        if previous.map({ hasUnsavedPluginModelChanges(against: $0.pluginModel) }) != true {
            syncPluginDraft(from: loaded.pluginModel)
        }
        snapshot = loaded
        let scope = connectionKey
        var providers: Set<String> = [loaded.pluginModel.provider]
        let summary = loaded.aiSummary.settings.provider
        if summary != SummaryProvider.followDefault.rawValue { providers.insert(summary) }
        for provider in providers {
            guard !Task.isCancelled, scope == connectionKey else { return }
            if forceCatalogRefresh || catalogsByProvider[provider] == nil {
                await loadCatalog(for: provider, refresh: forceCatalogRefresh)
            }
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
            if target == .plugin { syncPluginDraft(from: updated.pluginModel) }
            snapshot = updated
            Haptics.success()
            page.notice = notice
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

    private var pluginModels: MobileProviderModels {
        MobileProviderModels(
            deepseek: (pluginModelDrafts["deepseek"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            openai: (pluginModelDrafts["openai"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
            custom: (pluginModelDrafts["custom"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        )
    }

    private func savePluginModelSettings() async {
        let models = pluginModels
        for candidate in [models.deepseek, models.openai, models.custom] {
            if let problem = validateModelName(candidate) {
                pluginDraftError = problem
                Haptics.warning()
                return
            }
        }
        let notice = lang.t("Default plugin model saved", zh: "已保存默认插件模型")
        _ = await save(.plugin, notice: notice) {
            try await store.saveMobilePluginModel(provider: selectedPluginProvider, models: models)
        }
    }

    private func saveClaudeUsagePolling(_ enabled: Bool) async {
        guard snapshot?.claudeUsagePolling != enabled else { return }
        Haptics.select()
        let notice = enabled
            ? lang.t("Claude usage polling enabled", zh: "已开启 Claude 用量轮询")
            : lang.t("Claude usage polling disabled", zh: "已关闭 Claude 用量轮询")
        _ = await save(.polling, notice: notice) { try await store.setMobileClaudeUsagePolling(enabled) }
    }

    private func syncPluginDraft(from plugin: MobilePluginModelSettings) {
        selectedPluginProvider = ConcreteProvider(rawValue: plugin.provider)?.rawValue ?? "deepseek"
        pluginModelDrafts = ["deepseek": plugin.models.deepseek, "openai": plugin.models.openai, "custom": plugin.models.custom]
        pluginDraftError = nil
    }

    private func syncSummaryDraft(from settings: MobileAiSummarySettings) {
        if settings.provider == SummaryProvider.followDefault.rawValue {
            summaryModelDraft = ""
        } else {
            summaryModelDraft = modelValue(for: settings.provider, in: settings.models)
        }
        summaryDraftError = nil
    }

    private func pluginModelBinding(for provider: String) -> Binding<String> {
        Binding(
            get: { pluginModelDrafts[provider] ?? "" },
            set: { next in
                pluginModelDrafts[provider] = next
                pluginDraftError = nil
            }
        )
    }

    private func hasUnsavedPluginModelChanges(against saved: MobilePluginModelSettings) -> Bool {
        selectedPluginProvider != saved.provider || pluginModels != saved.models
    }

    private func pickerProvider(for target: ModelPickerTarget) -> String? {
        switch target {
        case .summary:
            guard let provider = snapshot?.aiSummary.settings.provider,
                  provider != SummaryProvider.followDefault.rawValue else { return nil }
            return provider
        case .plugin:
            return selectedPluginProvider
        }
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

    private func segmentedProviderTitle(_ provider: ConcreteProvider) -> String {
        switch provider {
        case .deepseek: return "DeepSeek"
        case .openai: return "OpenAI"
        case .custom: return lang.t("Compatible", zh: "自定义兼容")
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

    private func modelPlaceholder(for provider: String, isOverride: Bool) -> String {
        if isOverride {
            switch provider {
            case "deepseek":
                return lang.t("Optional, e.g. deepseek-chat", zh: "留空沿用默认，例如 deepseek-chat")
            case "openai":
                return lang.t("Optional, e.g. gpt-4o-mini", zh: "留空沿用默认，例如 gpt-4o-mini")
            default:
                return lang.t("Optional, e.g. qwen2.5:7b", zh: "留空沿用默认，例如 qwen2.5:7b")
            }
        }
        switch provider {
        case "deepseek":
            return lang.t("Built-in default (e.g. deepseek-chat)", zh: "留空使用内置默认模型")
        case "openai":
            return lang.t("e.g. gpt-4o-mini", zh: "例如 gpt-4o-mini")
        default:
            return lang.t("e.g. qwen2.5:7b", zh: "例如 qwen2.5:7b")
        }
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

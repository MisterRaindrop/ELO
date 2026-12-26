import SwiftUI
import MoshiCore

/// Lightweight synchronous cache for synced Agent defaults so `NewSessionSheet`
/// can pre-select the user's preferred Agent and Worktree launch mode with 0ms delay.
enum AgentDefaultsLocalCache: Sendable {
    private static let defaultAgentKey = "moshi.agentDefaults.defaultAgent"
    private static let defaultWorktreeModeKey = "moshi.agentDefaults.defaultWorktreeMode"
    private static let snapshotKey = "moshi.agentDefaults.snapshot"

    /// Latest synced default agent ID (empty string if unset / auto).
    static var defaultAgent: String {
        UserDefaults.standard.string(forKey: defaultAgentKey) ?? ""
    }

    /// Whether new sessions should pre-select Worktree launch mode by default.
    static var defaultWorktreeMode: Bool {
        UserDefaults.standard.bool(forKey: defaultWorktreeModeKey)
    }

    /// Full cached snapshot for instant rendering while refreshing from Mac.
    static var snapshot: MobileAgentDefaultsSnapshot? {
        guard let data = UserDefaults.standard.data(forKey: snapshotKey) else { return nil }
        return try? JSONDecoder().decode(MobileAgentDefaultsSnapshot.self, from: data)
    }

    static func save(_ snapshot: MobileAgentDefaultsSnapshot) {
        let defaults = UserDefaults.standard
        defaults.set(snapshot.defaultAgent, forKey: defaultAgentKey)
        defaults.set(snapshot.defaultWorktreeMode, forKey: defaultWorktreeModeKey)
        if let data = try? JSONEncoder().encode(snapshot) {
            defaults.set(data, forKey: snapshotKey)
        }
    }

    static func clear() {
        let defaults = UserDefaults.standard
        defaults.removeObject(forKey: defaultAgentKey)
        defaults.removeObject(forKey: defaultWorktreeModeKey)
        defaults.removeObject(forKey: snapshotKey)
    }
}

/// Settings view (#2): Default Agent & launch preferences synced with Mac ELO.
struct AgentDefaultsSettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var snapshot: MobileAgentDefaultsSnapshot?
    @State private var loadedScope: SettingsConnection?
    private var connectionKey: SettingsConnection {
        SettingsConnection(store, capability: "mobile:agent-defaults-get")
    }
    @State private var loading = false
    @State private var savingGlobal = false
    @State private var showAgentPicker = false
    @State private var editingAgent: MobileAgentDefaultEntry?
    @State private var notice: String?
    @State private var error: String?

    init() {}

    var body: some View {
        List {
            if let notice {
                Section {
                    HStack(spacing: 8) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Image(systemName: "checkmark.circle.fill")
                                .accessibilityHidden(true)
                            Text(notice)
                                .lineSpacing(1.5)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .font(EloTypography.settingsSubtitle.weight(.medium))
                        .foregroundStyle(palette.ok)
                        Spacer(minLength: 4)
                        Button {
                            withAnimation(.easeOut(duration: 0.15)) { self.notice = nil }
                        } label: {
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
                    .listRowBackground(palette.okBackground)
                }
            }

            if let error {
                Section {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .accessibilityHidden(true)
                        Text(error)
                            .lineSpacing(1.5)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.bad)
                    .listRowBackground(palette.badBackground)
                }
            }

            if !store.isRemote && snapshot == nil {
                Section {
                    VStack(spacing: 6) {
                        Image(systemName: "laptopcomputer.slash")
                            .font(.system(size: 22, weight: .regular))
                            .foregroundStyle(palette.muted)
                            .padding(.bottom, 4)
                            .accessibilityHidden(true)
                        Text(lang.t("Not Connected to Mac", zh: "尚未连接 Mac"))
                            .font(EloTypography.settingsTitle)
                            .tracking(EloTypography.settingsTitleTracking)
                            .foregroundStyle(palette.ink)
                        Text(lang.t(
                            "Pair with ELO on your Mac to sync default agent and launch preferences.",
                            zh: "配对并连接 Mac 端 ELO 后，即可同步默认 Agent 与启动偏好。"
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
                }
            } else if loading && snapshot == nil {
                Section {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.secondary)
                        Text(lang.t("Loading Agent defaults from Mac…", zh: "正在从 Mac 加载默认启动配置…"))
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(palette.secondary)
                    }
                    .accessibilityElement(children: .combine)
                    .listRowBackground(palette.settingsCard)
                }
            } else if let current = snapshot {
                globalDefaultsSection(current)
                perAgentSection(current)
            }
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("Default Agent & Launch", zh: "默认 Agent 与启动偏好"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                SettingsRefreshButton(loading: loading, disabled: savingGlobal || !store.isRemote, refresh: load)
            }
        }
        .refreshable { await load() }
        .task(id: connectionKey) {
            if loadedScope != connectionKey {
                showAgentPicker = false
                editingAgent = nil
                loading = false
                savingGlobal = false
                notice = nil
                error = nil
                // Decode only when opening the page. On a Mac switch, wait
                // for that Mac's response before enabling any edits.
                snapshot = loadedScope == nil || !store.isRemote ? AgentDefaultsLocalCache.snapshot : nil
                loadedScope = connectionKey
            }
            await load()
        }
        .sheet(isPresented: $showAgentPicker) {
            if let current = snapshot {
                DefaultAgentPickerSheet(
                    selectedAgentID: current.defaultAgent,
                    agents: current.agents,
                    onSelect: { selectedID in
                        showAgentPicker = false
                        Task { await saveGlobal(agentID: selectedID) }
                    }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
        .sheet(item: $editingAgent) { entry in
            AgentDefaultEditorSheet(
                entry: entry,
                isDefaultAgent: snapshot?.defaultAgent == entry.id,
                onSave: { model, effort, permission in
                    try await saveAgentParameters(
                        agentId: entry.id,
                        label: entry.label,
                        model: model,
                        reasoningEffort: effort,
                        permissionMode: permission
                    )
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }

    // MARK: - Section 1: Global Launch Defaults

    @ViewBuilder
    private func globalDefaultsSection(_ current: MobileAgentDefaultsSnapshot) -> some View {
        let selectedEntry = current.agents.first { $0.id == current.defaultAgent }

        Section {
            Button {
                MoshiHaptics.play(.selection)
                showAgentPicker = true
            } label: {
                HStack(spacing: 10) {
                    Text(lang.t("Default Agent", zh: "默认 Agent"))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)

                    Spacer(minLength: 8)

                    if savingGlobal {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.secondary)
                    } else if let selectedEntry {
                        HStack(spacing: 6) {
                            MoshiAgentBrandIcon(agentType: selectedEntry.id, size: 14)
                            Text(selectedEntry.label)
                                .font(EloTypography.settingsValue)
                                .foregroundStyle(palette.ink2)
                                .lineLimit(1)
                            Circle()
                                .fill(selectedEntry.installed ? palette.dotOk : palette.dotOff)
                                .frame(width: 6, height: 6)
                                .accessibilityHidden(true)
                        }
                    } else {
                        Text(lang.t("Auto (Not Set)", zh: "自动（未指定）"))
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.secondary)
                    }

                    Image(systemName: "chevron.up.chevron.down")
                        .font(AgentDefaultsGlyph.menuIndicator)
                        .foregroundStyle(palette.muted)
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(loading || savingGlobal || !store.isRemote)
            .listRowBackground(palette.settingsCard)

            Toggle(isOn: Binding(
                get: { current.defaultWorktreeMode },
                set: { next in
                    Task { await saveGlobal(worktree: next) }
                }
            )) {
                Text(lang.t("Launch New Sessions via Worktree", zh: "新建会话默认通过 Worktree 启动"))
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
            }
            .tint(palette.switchOn)
            .disabled(loading || savingGlobal || !store.isRemote)
            .listRowBackground(palette.settingsCard)
        } header: {
            EloSettingsSectionHeader(lang.t("Global Launch Defaults", zh: "全局默认启动"))
        } footer: {
            EloSettingsSectionFooter(lang.t(
                "When enabled, creating a new session on iPhone or Mac automatically pre-selects Worktree mode for isolated branches.",
                zh: "开启后，在 iPhone 和 Mac 上新建会话时会自动预选 Worktree 模式，方便在独立分支隔离改动。"
            ))
        }
    }

    // MARK: - Section 2: Per-Agent Parameters

    @ViewBuilder
    private func perAgentSection(_ current: MobileAgentDefaultsSnapshot) -> some View {
        Section {
            if current.agents.isEmpty {
                Text(lang.t("No agents reported by Mac.", zh: "Mac 端暂未返回可用 Agent 列表。"))
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
                    .listRowBackground(palette.settingsCard)
            } else {
                ForEach(current.agents) { entry in
                    Button {
                        MoshiHaptics.play(.selection)
                        editingAgent = entry
                    } label: {
                        agentEntryRow(entry, isDefault: current.defaultAgent == entry.id)
                    }
                    .buttonStyle(.plain)
                    .disabled(loading || savingGlobal || !store.isRemote)
                    .listRowBackground(palette.settingsCard)
                }
            }
        } header: {
            EloSettingsSectionHeader(
                lang.t("Per-Agent Defaults", zh: "各 Agent 默认参数"),
                detail: "\(current.agents.count(where: \.installed))/\(current.agents.count)"
            )
        } footer: {
            EloSettingsSectionFooter(lang.t(
                "Tap any Agent to configure its default model, reasoning effort, and permission mode. Empty values fall back to the CLI default.",
                zh: "点按任意 Agent 配置默认模型、思考深度与权限模式；留空将使用 CLI 默认值。"
            ))
        }
    }

    private func agentEntryRow(_ entry: MobileAgentDefaultEntry, isDefault: Bool) -> some View {
        HStack(spacing: 12) {
            AgentDefaultsBrandGlyph(agentType: entry.id)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(entry.label)
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)

                    if isDefault {
                        AgentDefaultBadge()
                    }

                    HStack(spacing: 4) {
                        Circle()
                            .fill(entry.installed ? palette.dotOk : palette.dotOff)
                            .frame(width: 5, height: 5)
                        Text(entry.installed ? lang.t("Installed", zh: "已安装") : lang.t("Not Installed", zh: "未安装"))
                            .font(EloTypography.settingsBadge)
                            .foregroundStyle(entry.installed ? palette.ok : palette.secondary)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 6.5)
                    .padding(.vertical, 2)
                    .background(entry.installed ? palette.okBackground : palette.fill, in: Capsule())
                    .fixedSize()
                }

                let summary = parameterSummary(for: entry)
                Text(summary ?? lang.t("Using CLI defaults", zh: "使用 CLI 默认参数"))
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(summary == nil ? palette.secondary : palette.ink2)
                    .lineSpacing(1.5)
                    .lineLimit(2)
            }

            Spacer(minLength: 6)

            Image(systemName: "chevron.right")
                .font(AgentDefaultsGlyph.disclosure)
                .foregroundStyle(palette.muted)
                .accessibilityHidden(true)
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
    }

    private func parameterSummary(for entry: MobileAgentDefaultEntry) -> String? {
        var parts: [String] = []
        let model = entry.model.trimmingCharacters(in: .whitespacesAndNewlines)
        if !model.isEmpty {
            parts.append("\(lang.t("Model", zh: "模型")): \(model)")
        }
        if !entry.reasoningEffort.isEmpty {
            parts.append("\(lang.t("Effort", zh: "思考")): \(AgentDefaultsOptions.effortLabel(entry.reasoningEffort, lang: lang))")
        }
        if !entry.permissionMode.isEmpty {
            parts.append("\(lang.t("Permission", zh: "权限")): \(AgentDefaultsOptions.permissionLabel(entry.permissionMode, lang: lang))")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    // MARK: - Networking

    private func load() async {
        guard store.isRemote, !loading, !savingGlobal else { return }
        let scope = connectionKey
        loading = true
        error = nil
        defer { if scope == connectionKey { loading = false } }
        do {
            let fetched = try await store.fetchMobileAgentDefaults()
            guard !Task.isCancelled, scope == connectionKey, snapshot != fetched else { return }
            snapshot = fetched
            AgentDefaultsLocalCache.save(fetched)
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            self.error = error.localizedDescription
        }
    }

    private func saveGlobal(agentID: String? = nil, worktree: Bool? = nil) async {
        guard !savingGlobal, !loading, store.isRemote, let snapshot,
              agentID.map({ $0 != snapshot.defaultAgent }) ?? (worktree != snapshot.defaultWorktreeMode) else { return }
        let scope = connectionKey
        savingGlobal = true
        error = nil
        notice = nil
        defer { if scope == connectionKey { savingGlobal = false } }
        do {
            let updated = try await store.saveMobileAgentDefaults(defaultAgent: agentID, defaultWorktreeMode: worktree)
            guard !Task.isCancelled, scope == connectionKey else { return }
            self.snapshot = updated
            AgentDefaultsLocalCache.save(updated)
            if let worktree {
                MoshiHaptics.play(.selection)
                notice = worktree
                    ? lang.t("New sessions will default to Worktree mode", zh: "已开启默认通过 Worktree 启动新会话")
                    : lang.t("New sessions will default to direct mode", zh: "已关闭默认 Worktree 启动")
            } else {
                MoshiHaptics.play(.buildSucceeded)
                if let label = updated.agents.first(where: { $0.id == updated.defaultAgent })?.label {
                    notice = lang.t("Default Agent set to \(label)", zh: "默认 Agent 已设为 \(label)")
                } else {
                    notice = lang.t("Default Agent cleared", zh: "已恢复为自动选择默认 Agent")
                }
            }
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            MoshiHaptics.play(.errorOrAbort)
            self.error = error.localizedDescription
        }
    }

    private func saveAgentParameters(
        agentId: String,
        label: String,
        model: String,
        reasoningEffort: String,
        permissionMode: String
    ) async throws {
        let scope = connectionKey
        guard !savingGlobal, !loading, store.isRemote, loadedScope == scope else { throw MacError.disconnected }
        savingGlobal = true
        defer { if scope == connectionKey { savingGlobal = false } }
        let updated = try await store.saveMobileAgentDefaults(
            agentId: agentId,
            model: model,
            reasoningEffort: reasoningEffort,
            permissionMode: permissionMode
        )
        guard !Task.isCancelled, scope == connectionKey else { throw CancellationError() }
        snapshot = updated
        AgentDefaultsLocalCache.save(updated)
        error = nil
        notice = lang.t("Saved defaults for \(label)", zh: "已保存 \(label) 的默认参数")
    }
}

// MARK: - Option Definitions

private enum AgentDefaultsOptions {
    static let efforts: [String] = ["", "low", "medium", "high", "xhigh", "max"]
    static let permissions: [String] = ["", "default", "read-only", "auto", "full"]

    static func effortLabel(_ value: String, lang: ResolvedAppLanguage) -> String {
        switch value {
        case "": return lang.t("Default (CLI)", zh: "默认")
        case "low": return lang.t("Low", zh: "低 (low)")
        case "medium": return lang.t("Medium", zh: "中 (medium)")
        case "high": return lang.t("High", zh: "高 (high)")
        case "xhigh": return lang.t("XHigh", zh: "很高 (xhigh)")
        case "max": return lang.t("Max", zh: "最高 (max)")
        default: return value
        }
    }

    static func permissionLabel(_ value: String, lang: ResolvedAppLanguage) -> String {
        switch value {
        case "": return lang.t("Default (CLI)", zh: "默认（跟随 CLI）")
        case "default": return lang.t("Ask (default)", zh: "默认确认 (default)")
        case "read-only": return lang.t("Read Only", zh: "只读 (read-only)")
        case "auto": return lang.t("Auto Edit", zh: "自动 (auto)")
        case "full": return lang.t("Full Access", zh: "完全访问 (full)")
        default: return value
        }
    }
}

// MARK: - Shared Row Pieces

/// Symbol sizes for the small glyphs that sit beside Settings row text.
private enum AgentDefaultsGlyph {
    /// `chevron.right` at the end of a drill-in row.
    static let disclosure = Font.system(size: 11, weight: .semibold)
    /// `chevron.up.chevron.down` beside a value that opens a menu or picker.
    static let menuIndicator = Font.system(size: 10.5, weight: .semibold)
    /// `checkmark` on the selected option.
    static let checkmark = Font.system(size: 13, weight: .semibold)
    /// `xmark.circle.fill` that clears a text field.
    static let clearField = Font.system(size: 15, weight: .regular)
}

/// Bare brand mark in the 22pt column the Settings line icons use, so titles line up across pages.
private struct AgentDefaultsBrandGlyph: View {
    let agentType: String

    var body: some View {
        MoshiAgentBrandIcon(agentType: agentType, size: 18)
            .frame(width: 22, height: 22)
            .accessibilityHidden(true)
    }
}

/// Marks the agent new sessions start with: the one inverted pill on these screens.
private struct AgentDefaultBadge: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        Text(lang.t("Default", zh: "默认"))
            .font(EloTypography.settingsBadge)
            .foregroundStyle(palette.onAccent)
            .lineLimit(1)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 2)
            .background(palette.accent, in: Capsule())
            .fixedSize()
    }
}

// MARK: - Default Agent Picker Sheet

private struct DefaultAgentPickerSheet: View {
    let selectedAgentID: String
    let agents: [MobileAgentDefaultEntry]
    let onSelect: (String) -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button {
                        onSelect("")
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 15, weight: .regular))
                                .foregroundStyle(palette.secondary)
                                .frame(width: 22, height: 22)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(lang.t("Auto (Not Set)", zh: "自动（未指定）"))
                                    .font(EloTypography.settingsRow)
                                    .tracking(EloTypography.settingsRowTracking)
                                    .foregroundStyle(palette.ink)
                                Text(lang.t("Follow the first available Agent on Mac", zh: "跟随 Mac 端首个可用 Agent"))
                                    .font(EloTypography.settingsSubtitle)
                                    .foregroundStyle(palette.secondary)
                            }
                            Spacer(minLength: 8)
                            if selectedAgentID.isEmpty {
                                selectionCheckmark
                            }
                        }
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selectedAgentID.isEmpty ? [.isSelected] : [])
                    .listRowBackground(palette.settingsCard)

                    ForEach(agents) { agent in
                        Button {
                            onSelect(agent.id)
                        } label: {
                            HStack(spacing: 12) {
                                AgentDefaultsBrandGlyph(agentType: agent.id)

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(agent.label)
                                        .font(EloTypography.settingsRow)
                                        .tracking(EloTypography.settingsRowTracking)
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    HStack(spacing: 5) {
                                        Circle()
                                            .fill(agent.installed ? palette.dotOk : palette.dotOff)
                                            .frame(width: 5.5, height: 5.5)
                                        Text(agent.installed ? lang.t("Installed", zh: "已安装") : lang.t("Not Installed", zh: "未安装"))
                                            .font(EloTypography.settingsSubtitle)
                                            .foregroundStyle(agent.installed ? palette.ok : palette.secondary)
                                    }
                                }

                                Spacer(minLength: 8)

                                if selectedAgentID == agent.id {
                                    selectionCheckmark
                                }
                            }
                            .padding(.vertical, 2)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selectedAgentID == agent.id ? [.isSelected] : [])
                        .listRowBackground(palette.settingsCard)
                    }
                }
            }
            .eloSettingsListChrome()
            .navigationTitle(lang.t("Select Default Agent", zh: "选择默认 Agent"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.t("Cancel", zh: "取消")) {
                        dismiss()
                    }
                    .foregroundStyle(palette.ink)
                }
            }
        }
    }

    /// Spoken through the row's selected trait rather than as a symbol name.
    private var selectionCheckmark: some View {
        Image(systemName: "checkmark")
            .font(AgentDefaultsGlyph.checkmark)
            .foregroundStyle(palette.ink)
            .accessibilityHidden(true)
    }
}

// MARK: - Per-Agent Parameter Editor Sheet

private struct AgentDefaultEditorSheet: View {
    let entry: MobileAgentDefaultEntry
    let isDefaultAgent: Bool
    let onSave: (String, String, String) async throws -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss

    @State private var model: String
    @State private var reasoningEffort: String
    @State private var permissionMode: String
    @State private var saving = false
    @State private var error: String?

    init(
        entry: MobileAgentDefaultEntry,
        isDefaultAgent: Bool,
        onSave: @escaping (String, String, String) async throws -> Void
    ) {
        self.entry = entry
        self.isDefaultAgent = isDefaultAgent
        self.onSave = onSave
        _model = State(initialValue: entry.model)
        _reasoningEffort = State(initialValue: entry.reasoningEffort)
        _permissionMode = State(initialValue: entry.permissionMode)
    }

    private var effortOptions: [String] {
        var options = AgentDefaultsOptions.efforts
        if !reasoningEffort.isEmpty, !options.contains(reasoningEffort) {
            options.append(reasoningEffort)
        }
        return options
    }

    private var permissionOptions: [String] {
        var options = AgentDefaultsOptions.permissions
        if !permissionMode.isEmpty, !options.contains(permissionMode) {
            options.append(permissionMode)
        }
        return options
    }

    private var hasAnyOverride: Bool {
        !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !reasoningEffort.isEmpty
            || !permissionMode.isEmpty
    }

    /// Names a setting and opens a menu of its options, with the current choice on the trailing side.
    /// Built from `Menu` so the title and the value both take the Settings scale; a plain menu
    /// `Picker` row styles its own value.
    private func optionRow(
        _ title: String,
        selection: Binding<String>,
        options: [String],
        label: @escaping (String) -> String
    ) -> some View {
        let current = label(selection.wrappedValue)
        return Menu {
            Picker(title, selection: selection) {
                ForEach(options, id: \.self) { value in
                    Text(label(value)).tag(value)
                }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } label: {
            HStack(spacing: 6) {
                Text(title)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                // Quieter while the CLI default applies, like "Auto (Not Set)" on the main page.
                Text(current)
                    .font(EloTypography.settingsValue)
                    .foregroundStyle(selection.wrappedValue.isEmpty ? palette.secondary : palette.ink2)
                    .lineLimit(1)
                Image(systemName: "chevron.up.chevron.down")
                    .font(AgentDefaultsGlyph.menuIndicator)
                    .foregroundStyle(palette.muted)
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel(title)
        .accessibilityValue(current)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 12) {
                        MoshiAgentBrandIcon(agentType: entry.id, size: 20)
                            .frame(width: 36, height: 36)
                            .background(palette.fill, in: Circle())
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(entry.label)
                                    .font(EloTypography.settingsTitle)
                                    .tracking(EloTypography.settingsTitleTracking)
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                if isDefaultAgent {
                                    AgentDefaultBadge()
                                }
                            }
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(entry.installed ? palette.dotOk : palette.dotOff)
                                    .frame(width: 5.5, height: 5.5)
                                Text(entry.installed ? lang.t("Installed on Mac", zh: "已在 Mac 安装") : lang.t("Not installed on Mac", zh: "Mac 未检测到此 CLI"))
                                    .font(EloTypography.settingsSubtitle)
                                    .foregroundStyle(entry.installed ? palette.ok : palette.secondary)
                            }
                        }
                    }
                    .padding(.vertical, 2)
                    .listRowBackground(palette.settingsCard)
                }

                Section {
                    HStack(spacing: 8) {
                        TextField(
                            lang.t("Empty = CLI default", zh: "留空则使用 CLI 默认模型"),
                            text: $model
                        )
                        .font(EloTypography.settingsBody.monospaced())
                        .foregroundStyle(palette.ink)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                        if !model.isEmpty {
                            Button {
                                model = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(AgentDefaultsGlyph.clearField)
                                    .foregroundStyle(palette.muted)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(lang.t("Clear model", zh: "清空模型"))
                        }
                    }
                    .listRowBackground(palette.settingsCard)
                } header: {
                    EloSettingsSectionHeader(lang.t("Default Model", zh: "默认模型"))
                } footer: {
                    EloSettingsSectionFooter(lang.t(
                        "Enter a model ID supported by this CLI, or leave blank to use its built-in default.",
                        zh: "填写该 CLI 支持的模型 ID，留空即跟随 CLI 默认模型。"
                    ))
                }

                Section {
                    optionRow(
                        lang.t("Reasoning Effort", zh: "思考深度"),
                        selection: $reasoningEffort,
                        options: effortOptions,
                        label: { AgentDefaultsOptions.effortLabel($0, lang: lang) }
                    )
                    .listRowBackground(palette.settingsCard)

                    optionRow(
                        lang.t("Permission Mode", zh: "权限模式"),
                        selection: $permissionMode,
                        options: permissionOptions,
                        label: { AgentDefaultsOptions.permissionLabel($0, lang: lang) }
                    )
                    .listRowBackground(palette.settingsCard)
                } header: {
                    EloSettingsSectionHeader(lang.t("Execution Defaults", zh: "执行参数"))
                }

                if hasAnyOverride {
                    Section {
                        Button {
                            MoshiHaptics.play(.selection)
                            model = ""
                            reasoningEffort = ""
                            permissionMode = ""
                        } label: {
                            Text(lang.t("Reset to CLI Defaults", zh: "重置为 CLI 默认值"))
                                .font(EloTypography.settingsButton)
                                .foregroundStyle(palette.secondary)
                                .frame(maxWidth: .infinity)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(palette.settingsCard)
                    }
                }
            }
            .eloSettingsListChrome()
            .scrollDismissesKeyboard(.interactively)
            .disabled(saving)
            .interactiveDismissDisabled(saving)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 8) {
                    if let error {
                        Text(error)
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(palette.bad)
                            .lineSpacing(1.5)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Button {
                        Task { await commit() }
                    } label: {
                        if saving {
                            // The capsule turns to its disabled gray while saving.
                            ProgressView()
                                .tint(palette.secondary)
                        } else {
                            Text(lang.t("Save Defaults", zh: "保存参数"))
                        }
                    }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .disabled(saving)
                }
                .padding(.horizontal, 20)
                .padding(.top, 10)
                .padding(.bottom, 10)
                .background(palette.bgSoft)
                .overlay(alignment: .top) {
                    Rectangle()
                        .fill(palette.subtleLine)
                        .frame(height: 0.5)
                }
            }
            .navigationTitle(entry.label)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.t("Cancel", zh: "取消")) {
                        dismiss()
                    }
                    .foregroundStyle(palette.ink)
                }
            }
        }
    }

    private func commit() async {
        guard !saving else { return }
        saving = true
        error = nil
        defer { saving = false }
        let trimmedModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedModel == entry.model, reasoningEffort == entry.reasoningEffort, permissionMode == entry.permissionMode {
            dismiss()
            return
        }
        do {
            try await onSave(trimmedModel, reasoningEffort, permissionMode)
            MoshiHaptics.play(.buildSucceeded)
            dismiss()
        } catch {
            MoshiHaptics.play(.errorOrAbort)
            self.error = error.localizedDescription
        }
    }
}

import SwiftUI
import MoshiCore

/// Cache a paired Mac's settings for opening the PR sheet before a refresh completes.
@MainActor enum GitDefaultsLocalCache {
    private static func key(for store: WorkspaceStore) -> String? {
        store.macClient.map { "moshi.gitDefaults.snapshot.\($0.credentials.pairingCacheKey)" }
    }

    static func snapshot(for store: WorkspaceStore) -> MobileGitDefaultsSnapshot? {
        guard let key = key(for: store), let data = UserDefaults.standard.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(MobileGitDefaultsSnapshot.self, from: data)
    }

    static func save(_ snapshot: MobileGitDefaultsSnapshot, for store: WorkspaceStore) {
        guard let key = key(for: store), let data = try? JSONEncoder().encode(snapshot) else { return }
        UserDefaults.standard.set(data, forKey: key)
    }
}

/// Native iOS settings for #6 Git Defaults:
/// Default Draft PR preference, Git AI quick actions toggle, and default AI drafting Agent
/// synced with the paired Mac.
struct GitDefaultsSettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    @State private var snapshot: MobileGitDefaultsSnapshot?
    @State private var page = SettingsPageState()
    @State private var isSaving = false

    init() {}

    private var connectionKey: SettingsConnection {
        SettingsConnection(store, capability: "mobile:git-defaults-get")
    }

    private var canSave: Bool { store.capabilities.contains("mobile:git-defaults-save") }

    // `SyncedSettingsList` applies the settings list chrome (backdrop, cards, row cadence)
    // and renders the pairing / loading / failure / feedback states; `SettingsToggleRow`
    // carries the row typography and switch tint. Only the agent row is styled here.
    var body: some View {
        SyncedSettingsList(
            page: page, snapshot: snapshot,
            title: lang.t("Git Defaults", zh: "Git 默认偏好"),
            pairingHint: lang.t(
                "Connect to ELO on your Mac to sync default Draft PR behavior and Git AI drafting preferences.",
                zh: "配对并连接 Mac 端 ELO 后，即可同步默认草稿 PR 与 Git AI 起草偏好。"
            ),
            loadingTitle: lang.t("Loading Git defaults from Mac…", zh: "正在从 Mac 读取 Git 默认偏好…"),
            failureTitle: lang.t("Unable to Load Git Defaults", zh: "无法读取 Git 默认偏好"),
            saving: isSaving, refresh: loadDefaults,
            icon: { MoshiGitIcon(kind: .prDraft, size: 30, tint: palette.secondary) }
        ) { snapshot in
            preferencesSection(snapshot)
        }
        .task(id: connectionKey) {
            page.reset()
            isSaving = false
            snapshot = store.capabilities.contains("mobile:git-defaults-get") ? GitDefaultsLocalCache.snapshot(for: store) : nil
            await loadDefaults()
        }
    }

    // MARK: - Section: PR & AI Draft Preferences

    private func preferencesSection(_ snapshot: MobileGitDefaultsSnapshot) -> some View {
        let agents = resolvedAgents(from: snapshot)

        return Section {
            // 1. Draft PR by default
            SettingsToggleRow(
                disabled: isSaving || page.isLoading || !canSave,
                title: lang.t("Create Draft PR by Default", zh: "默认创建草稿 PR (Draft)"),
                caption: lang.t(
                    "Pre-checks \"Create as Draft\" when opening Create Pull Request on iPhone and Mac.",
                    zh: "在 iPhone 与 Mac 打开「创建 PR」时默认勾选草稿状态，避免误发正式评审。"
                ),
                isOn: Binding(
                    get: { snapshot.draftByDefault },
                    set: { next in
                        Task {
                            await saveDefaults(
                                draftByDefault: next,
                                notice: next
                                    ? lang.t("Draft PR enabled by default", zh: "已设为默认创建草稿 PR")
                                    : lang.t("Draft PR disabled by default", zh: "已取消默认创建草稿 PR")
                            )
                        }
                    }
                )
            )

            // 2. Show Git AI Quick Actions
            SettingsToggleRow(
                disabled: isSaving || page.isLoading || !canSave,
                title: lang.t("Show Git AI Quick Actions", zh: "显示 Git AI 快捷操作"),
                caption: lang.t(
                    "Shows AI helpers for drafting commit messages and Pull Request descriptions.",
                    zh: "在 Git 面板中展示 AI 起草提交说明与 PR 描述的快捷入口。"
                ),
                isOn: Binding(
                    get: { snapshot.showAiActions },
                    set: { next in
                        Task {
                            await saveDefaults(
                                showAiActions: next,
                                notice: next
                                    ? lang.t("Git AI quick actions enabled", zh: "已开启 Git AI 快捷操作")
                                    : lang.t("Git AI quick actions hidden", zh: "已隐藏 Git AI 快捷操作")
                            )
                        }
                    }
                )
            )

            // 3. Default AI Drafting Agent pill selector
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 8) {
                    Text(lang.t("Default PR Drafting Agent", zh: "PR 起草默认 Agent"))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                    Spacer(minLength: 8)
                    if isSaving {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.secondary)
                    }
                }

                if snapshot.aiAgent == "custom" {
                    Text(lang.t("Using the Mac’s custom agent", zh: "正在使用 Mac 自定义 Agent"))
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.secondary)
                }
                agentPillSelector(
                    agents: agents,
                    selected: snapshot.aiAgent,
                    dimmed: !snapshot.showAiActions
                ) { chosen in
                    guard chosen != snapshot.aiAgent else { return }
                    Haptics.select()
                    Task {
                        await saveDefaults(
                            aiAgent: chosen,
                            notice: lang.t(
                                "Default drafting agent set to \(agentDisplayName(chosen))",
                                zh: "AI 起草默认 Agent 已切换为 \(agentDisplayName(chosen))"
                            )
                        )
                    }
                }

                Text(
                    snapshot.showAiActions
                        ? lang.t(
                            "Used to draft PR titles and descriptions when triggering Git AI actions on your Mac.",
                            zh: "在 Mac 端触发 Git AI 起草 PR 标题与说明时默认调用该 Agent。"
                        )
                        : lang.t(
                            "Git AI quick actions are currently hidden. This choice takes effect once re-enabled.",
                            zh: "当前已隐藏 Git AI 快捷操作，重新开启后将立即生效。"
                        )
                )
                .font(EloTypography.settingsSubtitle)
                .foregroundStyle(palette.secondary)
                .lineSpacing(1.5)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 5)
            .listRowBackground(palette.settingsCard)
        } header: {
            EloSettingsSectionHeader(
                lang.t("PR & AI Draft Preferences", zh: "PR 与 AI 起草偏好"),
                detail: isSaving ? lang.t("Saving…", zh: "保存中…") : nil
            )
        } footer: {
            EloSettingsSectionFooter(lang.t(
                "Changes sync immediately with ELO on your Mac and are cached locally for instant PR creation.",
                zh: "更改会立即同步到 Mac 端 ELO，并在本机缓存，打开创建 PR 表单时零延迟生效。"
            ))
        }
    }

    private func agentPillSelector(
        agents: [String],
        selected: String,
        dimmed: Bool,
        onSelect: @escaping (String) -> Void
    ) -> some View {
        HStack(spacing: 3) {
            ForEach(agents, id: \.self) { agentId in
                let isSelected = agentId.lowercased() == selected.lowercased()
                Button {
                    onSelect(agentId)
                } label: {
                    HStack(spacing: 5) {
                        MoshiAgentBrandIcon(agentType: agentId, size: 14)
                            .opacity(isSelected ? 1 : 0.7)
                        Text(agentDisplayName(agentId))
                            .font(EloTypography.settingsValue.weight(isSelected ? .semibold : .medium))
                            .foregroundStyle(isSelected ? palette.ink : palette.secondary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                    }
                    // Narrow side padding so "Claude Code" still fits when three agents share the row.
                    .frame(maxWidth: .infinity, minHeight: 34)
                    .padding(.horizontal, 6)
                    .background {
                        if isSelected {
                            // A raised thumb: lighter than the track in dark mode, where no shadow is drawn.
                            Capsule()
                                .fill(palette.dark ? palette.fill2 : palette.settingsCard)
                                .overlay(Capsule().strokeBorder(palette.subtleLine, lineWidth: 0.5))
                                .shadow(color: palette.shadow, radius: 3, y: 1)
                        }
                    }
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isSaving || !canSave)
                .accessibilityAddTraits(isSelected ? [.isSelected] : [])
                .accessibilityLabel(agentDisplayName(agentId))
            }
        }
        .padding(3)
        .background(palette.fill, in: Capsule())
        .opacity(dimmed ? 0.65 : 1)
    }

    private func resolvedAgents(from snapshot: MobileGitDefaultsSnapshot) -> [String] {
        let cleaned = snapshot.availableAgents
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return cleaned.isEmpty ? ["claude", "codex"] : cleaned
    }

    private func agentDisplayName(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "claude", "claude-code", "claudeagent":
            return "Claude Code"
        case "codex", "openai":
            return "Codex"
        case "gemini":
            return "Gemini"
        case "opencode":
            return "OpenCode"
        default:
            return raw.capitalized
        }
    }

    // MARK: - Actions & Sync

    private func loadDefaults() async {
        guard !isSaving, let loaded = await page.load(
            hasSnapshot: snapshot != nil, connection: { connectionKey }, fetch: store.fetchMobileGitDefaults
        ) else { return }
        snapshot = loaded
        GitDefaultsLocalCache.save(loaded, for: store)
    }

    private func saveDefaults(
        showAiActions: Bool? = nil,
        draftByDefault: Bool? = nil,
        aiAgent: String? = nil,
        notice: String
    ) async {
        guard canSave, !isSaving, !page.isLoading else { return }
        let scope = connectionKey
        isSaving = true
        page.actionError = nil
        defer { if scope == connectionKey { isSaving = false } }
        do {
            let updated = try await store.saveMobileGitDefaults(
                showAiActions: showAiActions,
                draftByDefault: draftByDefault,
                aiAgent: aiAgent
            )
            guard !Task.isCancelled, scope == connectionKey else { return }
            snapshot = updated
            GitDefaultsLocalCache.save(updated, for: store)
            Haptics.success()
            page.showNotice(notice)
        } catch {
            guard !Task.isCancelled, scope == connectionKey else { return }
            Haptics.warning()
            page.actionError = error.localizedDescription
        }
    }
}

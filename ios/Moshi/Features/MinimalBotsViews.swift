import SwiftUI
import MoshiCore
import struct MoshiCore.Host

// MARK: - Minimal Bots List View

/// Minimalist Bots list in the Work world with top-right `+` entry to `MinimalNewBotView`.
struct MinimalBotsListView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    private var monitor: BotMonitor { BotMonitor.shared }

    init(coordinator: NavigationCoordinator) {
        self.coordinator = coordinator
    }

    var body: some View {
        let rows = botRows

        VStack(spacing: 0) {
            EloTopNavBar(showBorder: true) {
                EloNavIconButton(
                    icon: .menu,
                    size: 19,
                    lineWidth: 1.9,
                    accessibilityLabel: "打开侧边栏",
                    accessibilityIdentifier: "botsList.menu"
                ) {
                    coordinator.openDrawer()
                }
            } center: {
                HStack(spacing: 6) {
                    EloBotCompanionIcon(size: 17, lineWidth: 1.75)
                        .foregroundStyle(palette.secondary)
                    EloNavTitle(title: "Bots")
                }
            } trailing: {
                EloNavIconButton(
                    icon: .plus,
                    size: 18,
                    lineWidth: 2.0,
                    accessibilityLabel: "新建 Bot",
                    accessibilityIdentifier: "botsList.newBot"
                ) {
                    coordinator.openNewBot()
                }
            }

            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 0) {
                    Text("全部 Bot · \(rows.count)")
                        .font(EloTypography.sectionKicker)
                        .tracking(-0.1)
                        .foregroundStyle(palette.secondary)
                        .padding(.bottom, 8)
                        .accessibilityAddTraits(.isHeader)

                    if store.isRemote && !store.capabilities.contains("mobile:bot-snapshot") {
                        unsupportedNotice
                    } else if rows.isEmpty && store.isRemote && monitor.isSyncing && monitor.lastSyncedAt == nil {
                        syncingState
                    } else if rows.isEmpty {
                        emptyState
                    } else {
                        LazyVStack(spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                                if index > 0 {
                                    Rectangle()
                                        .fill(palette.subtleLine)
                                        .frame(height: 0.5)
                                }
                                botRow(row)
                            }
                        }
                    }

                    if store.isRemote, let error = monitor.error, store.connectionError == nil {
                        syncErrorBanner(error)
                            .padding(.top, 16)
                    }
                }
                .padding(.horizontal, 22)
                .padding(.top, 16)
                .padding(.bottom, 28)
            }
            .scrollIndicators(.hidden)
            .refreshable {
                await monitor.poll(store)
            }
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task {
            if store.isRemote {
                await monitor.poll(store)
            }
        }
    }

    // MARK: - Projection

    private struct BotListEntry: Identifiable {
        let id: String
        let title: String
        let status: MinimalWorkHomeStatus
        let metaText: String
        let timeText: String
        let sortDate: Date
    }

    private var botRows: [BotListEntry] {
        if store.isRemote {
            return remoteBotRows()
        } else {
            return localBotRows()
        }
    }

    private func remoteBotRows() -> [BotListEntry] {
        let snapshot = monitor.snapshot
        var botsByID: [String: JSONValue] = [:]
        for bot in snapshot["bots"].array {
            if let id = bot["id"].string {
                botsByID[id] = bot
            }
        }

        let entries: [BotListEntry] = snapshot["conversations"].array.compactMap { conversation in
            let kind = conversation["kind"].string
            guard kind == "direct" || kind == "group",
                  let id = conversation["id"].string, !id.isEmpty else { return nil }

            let memberID = conversation["memberIds"].array.first?.string
            let botJSON = kind == "direct" ? memberID.flatMap { botsByID[$0] } : nil
            let title = kind == "group"
                ? (conversation["name"].string ?? "群聊")
                : (botJSON?["name"].string ?? conversation["name"].string ?? "Bot")

            let status: MinimalWorkHomeStatus = switch monitor.status(of: id) {
            case .needsYou: .waiting
            case .running: .running
            case .idle: .idle
            }

            let runHostID = botJSON?["runHostId"].string
            let hostLabel = resolvedHostLabel(for: runHostID)
            let preview = (BotMonitor.lastMessage(in: conversation)
                ?? botJSON?["responsibility"].string
                ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let metaText = preview.isEmpty ? hostLabel : "\(hostLabel) · \(preview)"

            let updatedAt = conversation["updatedAt"].string ?? ""
            let date = BotListTime.date(updatedAt)
            let timeText = WorkHomeEngine.relativeTimeLabel(from: date)

            return BotListEntry(
                id: id,
                title: title,
                status: status,
                metaText: metaText,
                timeText: timeText,
                sortDate: date ?? .distantPast
            )
        }

        return entries.sorted { lhs, rhs in
            if statusPriority(lhs.status) != statusPriority(rhs.status) {
                return statusPriority(lhs.status) < statusPriority(rhs.status)
            }
            if lhs.sortDate != rhs.sortDate {
                return lhs.sortDate > rhs.sortDate
            }
            return lhs.title < rhs.title
        }
    }

    private func localBotRows() -> [BotListEntry] {
        var latestMessageByBot: [String: ChatMessage] = [:]
        for message in store.messages {
            if let existing = latestMessageByBot[message.botID], existing.createdAt >= message.createdAt {
                continue
            }
            latestMessageByBot[message.botID] = message
        }

        return store.bots.map { bot in
            let latest = latestMessageByBot[bot.id]
            let hostLabel = resolvedHostLabel(for: bot.runHostID)
            let rawPreview = (latest?.text ?? bot.responsibility)
                .replacingOccurrences(of: "\n", with: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let metaText = rawPreview.isEmpty ? hostLabel : "\(hostLabel) · \(rawPreview)"

            return BotListEntry(
                id: bot.id,
                title: bot.name,
                status: .idle,
                metaText: metaText,
                timeText: WorkHomeEngine.relativeTimeLabel(from: latest?.createdAt),
                sortDate: latest?.createdAt ?? .distantPast
            )
        }.sorted { lhs, rhs in
            if lhs.sortDate != rhs.sortDate {
                return lhs.sortDate > rhs.sortDate
            }
            return lhs.title < rhs.title
        }
    }

    private func resolvedHostLabel(for hostID: String?) -> String {
        guard let hostID, !hostID.isEmpty else { return "本机" }
        if let host = store.host(hostID) {
            return host.isMac(macName: store.macName) ? "本机" : host.name
        }
        return ["mac", "local", "localhost"].contains(hostID.lowercased()) ? "本机" : hostID
    }

    private func statusPriority(_ status: MinimalWorkHomeStatus) -> Int {
        switch status {
        case .waiting: 0
        case .running: 1
        case .idle, .done, .failed, .unavailable: 2
        }
    }

    // MARK: - Rows & States

    private func botRow(_ row: BotListEntry) -> some View {
        let isActive = row.status != .idle
        let stateColor: Color = switch row.status {
        case .waiting: palette.dotWait
        case .running: palette.secondary
        case .idle, .done, .failed, .unavailable: palette.muted
        }

        return Button {
            coordinator.openBotConversation(row.id)
        } label: {
            HStack(alignment: .top, spacing: 12) {
                EloBotCompanionIcon(size: 17, lineWidth: 1.75)
                    .foregroundStyle(isActive ? palette.ink : palette.muted)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(row.title)
                            .font(.system(size: 15, weight: .semibold))
                            .tracking(-0.25)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        Text(row.status.label)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(stateColor)
                            .fixedSize()
                    }

                    HStack(alignment: .center, spacing: 8) {
                        Text(row.metaText)
                            .font(EloTypography.monoMeta)
                            .foregroundStyle(palette.muted)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        if !row.timeText.isEmpty {
                            Text(row.timeText)
                                .font(.system(size: 12, weight: .regular))
                                .foregroundStyle(palette.muted)
                                .fixedSize()
                        }
                    }
                }
            }
            .padding(.vertical, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(BotRowPressOpacityStyle())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("minimalBot.\(row.id)")
    }

    private var syncingState: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
                .tint(palette.secondary)
            Text("正在同步 Bot…")
                .font(.system(size: 14, weight: .regular))
                .foregroundStyle(palette.secondary)
        }
        .padding(.vertical, 24)
    }

    private var unsupportedNotice: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Mac Bot 尚未接入")
                .font(.system(size: 14.5, weight: .medium))
                .foregroundStyle(palette.ink)
            Text("需要更新 Mac 端 ELO 的手机连接服务，Bot 列表与消息才会从 Mac 同步。")
                .font(.system(size: 12.5, weight: .regular))
                .foregroundStyle(palette.secondary)
                .lineSpacing(3)
        }
        .padding(.vertical, 20)
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("还没有 Bot")
                .font(.system(size: 14.5, weight: .medium))
                .foregroundStyle(palette.secondary)
            Text("点右上角 + 创建你的第一个 Bot，创建后会保存在 Mac。")
                .font(.system(size: 12.5, weight: .regular))
                .foregroundStyle(palette.muted)
            Button {
                Haptics.tap()
                coordinator.openNewBot()
            } label: {
                HStack(spacing: 5) {
                    EloLineIcon(kind: .plus, size: 13, lineWidth: 2.0)
                    Text("新建 Bot")
                        .font(.system(size: 13, weight: .medium))
                        .tracking(-0.15)
                }
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 13)
                .frame(height: 32)
                .background(palette.fill, in: Capsule())
            }
            .buttonStyle(BotRowPressOpacityStyle())
            .accessibilityIdentifier("botsList.emptyNewBot")
        }
        .padding(.vertical, 20)
    }

    private func syncErrorBanner(_ message: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return HStack(spacing: 10) {
            Text(message)
                .font(.system(size: 12, weight: .regular))
                .foregroundStyle(palette.secondary)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                Task { await monitor.poll(store) }
            } label: {
                Text("重试")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 10)
                    .frame(height: 26)
                    .background(palette.fill, in: Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.bgSoft, in: shape)
        .overlay(shape.strokeBorder(palette.subtleLine, lineWidth: 0.5))
    }
}

// MARK: - Minimalist New Bot View

/// Full-screen minimalist New Bot form:
/// - Quick templates strip
/// - Single borderless soft-grouped Bot Info card with compact 16pt inline Egg Companion icon
/// - Single borderless Execution Settings card (Default Model, Default Host, Allow All Hosts toggle; NO Trigger Mode row)
struct MinimalNewBotView: View {
    let onCreated: (String) -> Void
    let onCancel: () -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    @State private var form = NewBotFormModel()
    @State private var activeSheet: PickerSheet? = nil
    @FocusState private var focusedField: FocusField?

    private enum FocusField: Hashable {
        case name
        case responsibility
    }

    private enum PickerSheet: String, Identifiable {
        case model
        case host
        var id: String { rawValue }
    }

    init(
        onCreated: @escaping (String) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.onCreated = onCreated
        self.onCancel = onCancel
    }

    var body: some View {
        VStack(spacing: 0) {
            EloTopNavBar(showBorder: true) {
                Button {
                    focusedField = nil
                    onCancel()
                } label: {
                    Text("取消")
                        .font(.system(size: 14.5, weight: .medium))
                        .foregroundStyle(palette.secondary)
                        .frame(height: 32)
                        .padding(.horizontal, 4)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(form.isSubmitting)
                .accessibilityIdentifier("newBot.cancel")
            } center: {
                EloNavTitle(title: "新建 Bot")
            } trailing: {
                Button {
                    focusedField = nil
                    Task {
                        if let id = await form.submit(store: store) {
                            Haptics.success()
                            onCreated(id)
                        }
                    }
                } label: {
                    Group {
                        if form.isSubmitting {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(palette.invertedFg)
                        } else {
                            Text("创建")
                                .font(.system(size: 12.5, weight: .semibold))
                        }
                    }
                    .foregroundStyle(palette.invertedFg)
                    .padding(.horizontal, 13)
                    .frame(height: 28)
                    .background(palette.invertedBg, in: Capsule())
                    .opacity(form.canCreate ? 1.0 : 0.26)
                }
                .buttonStyle(.plain)
                .disabled(!form.canCreate)
                .accessibilityIdentifier("newBot.create")
            }

            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 0) {
                    sectionKicker("快速模板")
                        .padding(.bottom, 8)

                    templateStrip
                        .padding(.bottom, 20)

                    sectionKicker("Bot 信息")
                        .padding(.bottom, 8)

                    botInfoGroup
                        .padding(.bottom, 18)

                    sectionKicker("执行设置")
                        .padding(.bottom, 8)

                    executionSettingsGroup
                        .padding(.bottom, 12)

                    if let errorMessage = form.errorMessage, !errorMessage.isEmpty {
                        Text(errorMessage)
                            .font(.system(size: 12.5, weight: .regular))
                            .foregroundStyle(palette.bad)
                            .padding(.horizontal, 4)
                            .padding(.bottom, 10)
                            .accessibilityIdentifier("newBot.error")
                    }

                    Text("Bot 保存在 Mac。创建后自动进入固定单聊；关联仓库或会话可在聊天页的 + 中随时设置。")
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(palette.muted)
                        .lineSpacing(4)
                        .padding(.horizontal, 4)
                }
                .padding(.horizontal, 20)
                .padding(.top, 14)
                .padding(.bottom, 28)
            }
            .scrollIndicators(.hidden)
            .scrollDismissesKeyboard(.interactively)
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task(id: store.connectionGeneration) {
            await form.loadModelOptions(store: store)
        }
        .sheet(item: $activeSheet) { sheet in
            switch sheet {
            case .model:
                botModelPickerSheet
            case .host:
                botHostPickerSheet
            }
        }
    }

    // MARK: - Form Sections

    private func sectionKicker(_ title: String) -> some View {
        Text(title)
            .font(EloTypography.sectionKicker)
            .tracking(-0.1)
            .foregroundStyle(palette.secondary)
            .accessibilityAddTraits(.isHeader)
    }

    private var templateStrip: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(MinimalBotTemplates.all) { template in
                    let selected = form.selectedTemplateID == template.id
                    Button {
                        Haptics.select()
                        form.applyTemplate(template.id)
                    } label: {
                        Text(template.label)
                            .font(.system(size: 12, weight: selected ? .semibold : .medium))
                            .foregroundStyle(selected ? palette.background : palette.secondary)
                            .padding(.horizontal, 10)
                            .frame(height: 26)
                            .background(selected ? palette.ink : palette.fill, in: Capsule())
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("newBot.template.\(template.id)")
                }
            }
        }
        .scrollIndicators(.hidden)
    }

    private var botInfoGroup: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)

        return VStack(spacing: 0) {
            HStack(spacing: 10) {
                EloBotCompanionIcon(size: 16, lineWidth: 1.75)
                    .foregroundStyle(palette.secondary)

                TextField("Bot 名称，例如代码审查助手", text: $form.name)
                    .font(.system(size: 14.5, weight: .medium))
                    .tracking(-0.2)
                    .foregroundStyle(palette.ink)
                    .focused($focusedField, equals: .name)
                    .submitLabel(.next)
                    .onSubmit { focusedField = .responsibility }
                    .accessibilityIdentifier("newBot.name")
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 46)

            Rectangle()
                .fill(palette.subtleLine)
                .frame(height: 0.5)
                .padding(.horizontal, 14)

            TextField(
                "主要职责（可选），例如：审核待我评审的 PR，列出高风险改动与缺失测试…",
                text: $form.responsibility,
                axis: .vertical
            )
            .lineLimit(3...6)
            .font(.system(size: 13.5, weight: .regular))
            .tracking(-0.1)
            .lineSpacing(3)
            .foregroundStyle(palette.ink)
            .focused($focusedField, equals: .responsibility)
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .accessibilityIdentifier("newBot.responsibility")
        }
        .background(palette.bgSoft, in: shape)
    }

    private var executionSettingsGroup: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)

        return VStack(spacing: 0) {
            configNavigationRow(
                title: "默认模型",
                value: form.selectedModelDisplayLabel,
                identifier: "newBot.modelRow"
            ) {
                focusedField = nil
                activeSheet = .model
            }

            Rectangle()
                .fill(palette.subtleLine)
                .frame(height: 0.5)
                .padding(.horizontal, 14)

            configNavigationRow(
                title: "默认执行主机",
                value: form.selectedHostDisplayLabel(hosts: store.snapshot.hosts),
                identifier: "newBot.hostRow"
            ) {
                focusedField = nil
                activeSheet = .host
            }

            Rectangle()
                .fill(palette.subtleLine)
                .frame(height: 0.5)
                .padding(.horizontal, 14)

            HStack(spacing: 10) {
                Text("允许访问全部主机")
                    .font(.system(size: 14, weight: .medium))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)

                Spacer(minLength: 8)

                Toggle("", isOn: $form.allowAllHosts)
                    .labelsHidden()
                    .tint(palette.switchOn)
                    .accessibilityLabel("允许访问全部主机")
                    .accessibilityIdentifier("newBot.allowAllHosts")
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 45)
        }
        .background(palette.bgSoft, in: shape)
    }

    private func configNavigationRow(
        title: String,
        value: String,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Text(title)
                    .font(.system(size: 14, weight: .medium))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)

                Spacer(minLength: 8)

                HStack(spacing: 5) {
                    Text(value)
                        .font(.system(size: 13, weight: .regular))
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                    EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                        .foregroundStyle(palette.muted)
                }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 45)
            .contentShape(Rectangle())
        }
        .buttonStyle(BotConfigRowButtonStyle(pressedFill: palette.fill))
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Inset Picker Sheets

    private var botModelPickerSheet: some View {
        let nonDefaultChoices = form.modelChoices.filter { $0.id != "default" }

        return MinimalInsetPickerSheet(title: "Bot 默认模型", onClose: { activeSheet = nil }) {
            VStack(spacing: 0) {
                modelChoiceRow(
                    title: "跟随 Mac 默认",
                    subtitle: nil,
                    brand: nil,
                    selected: form.selectedModelID == "default"
                ) {
                    Haptics.select()
                    form.selectedModelID = "default"
                    activeSheet = nil
                }

                ForEach(nonDefaultChoices) { choice in
                    Rectangle()
                        .fill(palette.subtleLine)
                        .frame(height: 0.5)

                    modelChoiceRow(
                        title: choice.title,
                        subtitle: modelSubtitle(for: choice),
                        brand: choice.brand,
                        selected: form.selectedModelID == choice.id
                    ) {
                        Haptics.select()
                        form.selectedModelID = choice.id
                        activeSheet = nil
                    }
                }
            }
            .background(
                palette.bgSoft,
                in: RoundedRectangle(cornerRadius: 15, style: .continuous)
            )
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(28)
        .presentationBackground(palette.background)
    }

    private func modelChoiceRow(
        title: String,
        subtitle: String?,
        brand: String?,
        selected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                if let brand, !brand.isEmpty {
                    EloMinimalBrandIcon(brand: brand, size: 15)
                }

                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Text(title)
                        .font(.system(size: 14, weight: .medium))
                        .tracking(-0.15)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)

                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if selected {
                    Text("当前")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .fixedSize()
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(BotConfigRowButtonStyle(pressedFill: palette.fill))
    }

    private func modelSubtitle(for choice: MinimalBotModelChoice) -> String? {
        let sub = choice.subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sub.isEmpty else { return nil }
        if choice.title.localizedCaseInsensitiveContains(sub) {
            return nil
        }
        return sub
    }

    private var botHostPickerSheet: some View {
        let hosts = store.snapshot.hosts

        return MinimalInsetPickerSheet(title: "默认执行主机", onClose: { activeSheet = nil }) {
            VStack(spacing: 0) {
                Button {
                    Haptics.select()
                    form.selectedHostID = ""
                    activeSheet = nil
                } label: {
                    HStack(spacing: 10) {
                        Text("每次选择")
                            .font(.system(size: 14, weight: .medium))
                            .tracking(-0.15)
                            .foregroundStyle(palette.ink)
                        Spacer(minLength: 8)
                        if form.selectedHostID.isEmpty {
                            Text("当前")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(palette.ink)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(BotConfigRowButtonStyle(pressedFill: palette.fill))

                ForEach(hosts) { host in
                    let selected = form.selectedHostID == host.id
                    Rectangle()
                        .fill(palette.subtleLine)
                        .frame(height: 0.5)

                    Button {
                        Haptics.select()
                        form.selectedHostID = host.id
                        activeSheet = nil
                    } label: {
                        HStack(spacing: 10) {
                            EloStatusDot(tone: host.online ? .ok : .off, size: 7.5)

                            Text(host.name)
                                .font(.system(size: 14, weight: .medium))
                                .tracking(-0.15)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            if selected {
                                Text("当前")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(palette.ink)
                                    .fixedSize()
                            } else {
                                Text(hostDetailLabel(for: host))
                                    .font(.system(size: 12, weight: .regular))
                                    .foregroundStyle(palette.secondary)
                                    .fixedSize()
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                        .opacity(host.online ? 1.0 : 0.55)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(BotConfigRowButtonStyle(pressedFill: palette.fill))
                }
            }
            .background(
                palette.bgSoft,
                in: RoundedRectangle(cornerRadius: 15, style: .continuous)
            )
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(28)
        .presentationBackground(palette.background)
    }

    private func hostDetailLabel(for host: Host) -> String {
        guard host.online else { return "离线" }
        if host.isLocal == true || host.isMac(macName: store.macName) {
            return "本地"
        }
        if let transport = host.preferredTransport?.trimmingCharacters(in: .whitespacesAndNewlines),
           !transport.isEmpty {
            return transport.lowercased() == "ssh" ? "SSH" : transport.capitalized
        }
        return "在线"
    }
}

// MARK: - Shared Private Helpers

private struct MinimalInsetPickerSheet<Content: View>: View {
    let title: String
    let onClose: () -> Void
    @ViewBuilder let content: () -> Content

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(title)
                    .font(.system(size: 15, weight: .semibold))
                    .tracking(-0.2)
                    .foregroundStyle(palette.ink)

                Spacer(minLength: 8)

                Button(action: onClose) {
                    EloLineIcon(kind: .close, size: 15, lineWidth: 2.0)
                        .foregroundStyle(palette.ink)
                        .frame(width: 28, height: 28)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("关闭")
            }
            .padding(.horizontal, 18)
            .padding(.top, 16)
            .padding(.bottom, 11)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(palette.subtleLine)
                    .frame(height: 0.5)
            }

            ScrollView(.vertical) {
                content()
                    .padding(.horizontal, 18)
                    .padding(.top, 12)
                    .padding(.bottom, 24)
            }
            .scrollIndicators(.hidden)
        }
        .background(palette.background)
    }
}

private struct BotRowPressOpacityStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.5 : 1.0)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

private struct BotConfigRowButtonStyle: ButtonStyle {
    let pressedFill: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? pressedFill : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

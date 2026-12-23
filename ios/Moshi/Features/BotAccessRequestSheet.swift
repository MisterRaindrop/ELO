import SwiftUI
import MoshiCore

/// Detail and confirmation sheet for a Bot connector access request (`source == .connectorAccess`).
/// Shows who asked, the triggering message excerpt, source link, exact grant permissions, a jump
/// into the Bot's conversation, and Approve / Deny controls.
struct BotAccessRequestSheet: View {
    let item: MobileInboxItem
    let onOpenBotConversation: (String) -> Void
    let onDecided: () async -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss

    @State private var entry: BotAccessRequestEntry?
    @State private var loading = true
    @State private var loadError: String?
    @State private var alreadyResolved = false
    @State private var decidingGrant: Bool?
    @State private var actionError: String?
    @State private var resolvedBotConversationID: String?
    @State private var resolvingBot = false

    private var isEnglish: Bool { lang == .en }
    private var deciding: Bool { decidingGrant != nil }

    private var sourceDisplayName: String {
        switch entry?.request.source.lowercased() {
        case "github": "GitHub"
        case "gitlab": "GitLab"
        case "slack": "Slack"
        case "discord": "Discord"
        case "linear": "Linear"
        default: entry?.request.source ?? lang.t("Connector", zh: "连接器")
        }
    }

    private var headerTitle: String {
        if let facts = entry?.facts {
            return lang.t(
                "Let \(facts.person) ask \(facts.botName)?",
                zh: "让 \(facts.person) 可以叫 \(facts.botName)？"
            )
        }
        return item.title
    }

    private var botDisplayName: String {
        if let name = entry?.request.botName, !name.isEmpty { return name }
        if let arrow = item.title.range(of: "→") {
            let suffix = item.title[arrow.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
            if !suffix.isEmpty { return suffix }
        }
        return "Bot"
    }

    private var sourceURL: URL? {
        guard let raw = entry?.request.url?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http"
        else { return nil }
        return url
    }

    private var canDecide: Bool {
        guard !alreadyResolved, item.accessRequestId != nil else { return false }
        if let state = entry?.request.state { return state == "waiting" }
        return item.actions.contains(.approve) || item.actions.contains(.deny)
    }

    private var createdDate: Date? {
        let ms = entry?.request.createdAt ?? item.timestamp
        guard ms > 0 else { return nil }
        return Date(timeIntervalSince1970: ms / 1_000)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    headerCard
                    triggerContextCard
                    botConversationCard
                    permissionScopeCard
                    if let actionError {
                        errorBanner(actionError)
                    } else if let loadError {
                        errorBanner(loadError)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(palette.background)
            .safeAreaInset(edge: .bottom) {
                if canDecide {
                    decisionBar
                }
            }
            .navigationTitle(lang.t("Access Request", zh: "连接器接入审批"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang.t("Close", zh: "关闭")) { dismiss() }
                }
            }
            .task(id: item.accessRequestId ?? item.threadKey) {
                await loadDetails()
            }
        }
    }

    // MARK: - Cards

    private var headerCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "person.badge.key")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(palette.need)
                    .frame(width: 40, height: 40)
                    .background(palette.need.opacity(0.14), in: .rect(cornerRadius: 11))

                VStack(alignment: .leading, spacing: 4) {
                    Text(headerTitle)
                        .font(.headline)
                        .foregroundStyle(palette.ink)
                        .fixedSize(horizontal: false, vertical: true)

                    if let facts = entry?.facts {
                        Text("\(facts.identity) · \(facts.place)")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else if let detail = item.detail, !detail.isEmpty {
                        Text(detail)
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

            HStack(spacing: 8) {
                Text(stateLabel)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(stateForeground)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(stateBackground, in: Capsule())

                if let held = entry?.request.held, held > 0 {
                    Text(lang.t("\(held) held message(s)", zh: "暂存 \(held) 条待转交消息"))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.ink2)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(palette.fill, in: Capsule())
                }

                Spacer(minLength: 4)

                if let date = createdDate {
                    Text(date.formatted(.dateTime.month().day().hour().minute()))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(palette.secondary)
                }
            }
        }
        .padding(14)
        .background(palette.needBackground, in: shape)
        .overlay(shape.strokeBorder(palette.needLine, lineWidth: 0.5))
    }

    private var triggerContextCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            Label(lang.t("Trigger Content", zh: "触发内容"), systemImage: "text.quote")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.secondary)

            if loading {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(lang.t("Loading request details…", zh: "正在读取触发详情…"))
                        .font(.footnote)
                        .foregroundStyle(palette.secondary)
                }
            } else if let excerpt = entry?.request.excerpt.trimmingCharacters(in: .whitespacesAndNewlines), !excerpt.isEmpty {
                Text(excerpt)
                    .font(.footnote)
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            } else if alreadyResolved {
                Text(lang.t(
                    "This access request has already been handled or is no longer pending.",
                    zh: "该接入审批请求已在其他设备处理完成或已失效。"
                ))
                .font(.footnote)
                .foregroundStyle(palette.secondary)
                .fixedSize(horizontal: false, vertical: true)
            } else {
                Text(lang.t(
                    "This external sender triggered the Bot from \(sourceDisplayName), and is not yet in the Bot's \"Who can ask\" allowlist.",
                    zh: "该外部账号通过 \(sourceDisplayName) 触发了这个 Bot，因不在「谁可以叫它」允许列表中而被暂存，等待你审批。"
                ))
                .font(.footnote)
                .foregroundStyle(palette.ink2)
                .fixedSize(horizontal: false, vertical: true)
            }

            if let url = sourceURL {
                Link(destination: url) {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.up.right.square")
                            .font(.subheadline.weight(.semibold))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(lang.t("Open in \(sourceDisplayName)", zh: "打开 \(sourceDisplayName) 原文"))
                                .font(.footnote.weight(.semibold))
                            Text(entry?.request.place ?? url.absoluteString)
                                .font(.caption2.monospaced())
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(palette.secondary)
                    }
                    .foregroundStyle(palette.link)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    @ViewBuilder
    private var botConversationCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        if let conversationID = resolvedBotConversationID {
            Button {
                Haptics.select()
                dismiss()
                onOpenBotConversation(conversationID)
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 36, height: 36)
                        .background(palette.fill, in: .rect(cornerRadius: 10))

                    VStack(alignment: .leading, spacing: 2) {
                        Text(lang.t("Open Bot Conversation", zh: "查看 Bot 会话"))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(palette.ink)
                        Text(lang.t("Inspect \(botDisplayName) history & activity", zh: "查看「\(botDisplayName)」的对话记录与执行情况"))
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(2)
                    }

                    Spacer(minLength: 4)

                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(palette.card, in: shape)
                .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else if resolvingBot {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(lang.t("Locating Bot conversation…", zh: "正在定位关联的 Bot 会话…"))
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.card, in: shape)
            .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
        }
    }

    private var permissionScopeCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            Label(lang.t("What Approval Grants", zh: "批准后的权限范围"), systemImage: "shield.lefthalf.filled")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.secondary)

            Text(lang.t(
                "They'll act as you, through this Bot, on your computer and hosts.",
                zh: "他们会以你的身份，通过这个 Bot 在你的电脑和主机上做事。"
            ))
            .font(.footnote.weight(.medium))
            .foregroundStyle(palette.ink)
            .fixedSize(horizontal: false, vertical: true)

            if let rows = entry?.facts.rows, !rows.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        let formatted = Self.formatConfirmRow(row, isEnglish: isEnglish)
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: formatted.warn ? "exclamationmark.triangle.fill" : "checkmark.circle")
                                .font(.caption)
                                .foregroundStyle(formatted.warn ? palette.need : palette.secondary)
                                .padding(.top, 2)
                            Text(formatted.text)
                                .font(.footnote)
                                .foregroundStyle(formatted.warn ? palette.ink : palette.ink2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(.top, 2)
            }

            Text(lang.t(
                "Add only people you'd trust at your keyboard. You can remove them from Who can ask at any time.",
                zh: "只加你信得过、愿意让他坐在你键盘前的人。随时可以在「谁可以叫它」里移除。"
            ))
            .font(.caption)
            .foregroundStyle(palette.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, 2)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private var decisionBar: some View {
        VStack(spacing: 0) {
            Divider().overlay(palette.line)
            HStack(spacing: 10) {
                Button {
                    Task { await decide(grant: true) }
                } label: {
                    HStack(spacing: 6) {
                        if decidingGrant == true {
                            ProgressView().controlSize(.small).tint(.white)
                        } else {
                            Image(systemName: "checkmark")
                        }
                        Text(lang.t("Allow", zh: "批准并放行"))
                    }
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                }
                .buttonStyle(.borderedProminent)
                .tint(palette.okDot)
                .disabled(deciding)

                Button {
                    Task { await decide(grant: false) }
                } label: {
                    HStack(spacing: 6) {
                        if decidingGrant == false {
                            ProgressView().controlSize(.small).tint(palette.bad)
                        } else {
                            Image(systemName: "xmark")
                        }
                        Text(lang.t("Reject", zh: "拒绝"))
                    }
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                }
                .buttonStyle(.bordered)
                .tint(palette.bad)
                .disabled(deciding)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(palette.background)
        }
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.footnote)
                .foregroundStyle(palette.bad)
            Text(message)
                .font(.footnote)
                .foregroundStyle(palette.bad)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.badBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var stateLabel: String {
        if alreadyResolved { return lang.t("Handled", zh: "已处理") }
        return switch entry?.request.state {
        case "granted": lang.t("Approved", zh: "已批准")
        case "declined": lang.t("Rejected", zh: "已拒绝")
        default: lang.t("Approval", zh: "待审批")
        }
    }

    private var stateForeground: Color {
        if alreadyResolved { return palette.secondary }
        return switch entry?.request.state {
        case "granted": palette.ok
        case "declined": palette.bad
        default: palette.need
        }
    }

    private var stateBackground: Color {
        if alreadyResolved { return palette.fill }
        return switch entry?.request.state {
        case "granted": palette.okBackground
        case "declined": palette.badBackground
        default: palette.need.opacity(0.14)
        }
    }

    // MARK: - Data Loading & Actions

    private func loadDetails() async {
        loading = true
        loadError = nil
        alreadyResolved = false
        resolvedBotConversationID = item.botConversationId.flatMap { $0.isEmpty ? nil : $0 }

        if let requestID = item.accessRequestId, store.capabilities.contains("mobile:bot-access-requests") {
            do {
                let all = try await store.botAccessRequests()
                if !Task.isCancelled {
                    entry = all.first { $0.request.id == requestID }
                    if entry == nil {
                        alreadyResolved = true
                        Task { await onDecided() }
                    }
                }
            } catch {
                if !Task.isCancelled {
                    loadError = error.localizedDescription
                }
            }
        }
        loading = false

        if resolvedBotConversationID == nil {
            await resolveBotConversation()
        }
    }

    private func resolveBotConversation() async {
        let monitor = BotMonitor.shared
        let botID = entry?.request.botId
        let botName = botDisplayName
        if let found = Self.findDirectConversationID(in: monitor.snapshot, botID: botID, botName: botName) {
            resolvedBotConversationID = found
            return
        }
        guard store.isRemote, store.capabilities.contains("mobile:bot-snapshot") else { return }
        resolvingBot = true
        defer { resolvingBot = false }
        await monitor.poll(store)
        if !Task.isCancelled {
            resolvedBotConversationID = Self.findDirectConversationID(in: monitor.snapshot, botID: botID, botName: botName)
        }
    }

    static func findDirectConversationID(in snapshot: JSONValue, botID: String?, botName: String?) -> String? {
        let conversations = snapshot["conversations"].array
        if let botID, !botID.isEmpty {
            if let match = conversations.first(where: { conv in
                conv["kind"].string == "direct" && conv["memberIds"].array.contains { $0.string == botID }
            }), let id = match["id"].string, !id.isEmpty {
                return id
            }
        }
        if let botName = botName?.trimmingCharacters(in: .whitespacesAndNewlines), !botName.isEmpty {
            let bots = snapshot["bots"].array
            if let matchedBotID = bots.first(where: { $0["name"].string == botName })?["id"].string,
               let match = conversations.first(where: { conv in
                   conv["kind"].string == "direct" && conv["memberIds"].array.contains { $0.string == matchedBotID }
               }), let id = match["id"].string, !id.isEmpty {
                return id
            }
            if let match = conversations.first(where: { conv in
                conv["kind"].string == "direct" && conv["name"].string == botName
            }), let id = match["id"].string, !id.isEmpty {
                return id
            }
        }
        return nil
    }

    private func decide(grant: Bool) async {
        guard decidingGrant == nil, let requestID = item.accessRequestId else { return }
        decidingGrant = grant
        actionError = nil
        defer { decidingGrant = nil }

        let connection = store.connectionGeneration
        if grant {
            let verified = await BiometricSecurityManager.shared.authenticateForApproval(
                reason: lang.t("Authenticate to approve connector access", zh: "验证身份以批准连接器接入请求")
            )
            guard verified else { return }
        }
        guard !Task.isCancelled, store.connectionGeneration == connection else { return }

        do {
            try await store.decideBotAccessRequest(requestID: requestID, grant: grant)
            Haptics.success()
            await onDecided()
            dismiss()
        } catch {
            actionError = error.localizedDescription
        }
    }

    // MARK: - Literal Copy Matching Desktop BOT_ACCESS_COPY

    static func formatConfirmRow(_ row: BotAccessConfirmRow, isEnglish: Bool) -> (text: String, warn: Bool) {
        switch row.kind {
        case "computer":
            return (
                isEnglish
                    ? "Have the Bot's Agents run commands and change files"
                    : "让 Bot 的 Agent 运行命令、读写文件",
                false
            )
        case "approvals":
            switch row.level {
            case "full":
                return (
                    isEnglish
                        ? "The Bot may approve Agent requests without asking you"
                        : "Bot 可以不问你就批准 Agent 的请求",
                    true
                )
            case "auto":
                return (
                    isEnglish
                        ? "The Bot may approve some Agent requests without asking you"
                        : "Bot 可能不问你就批准一部分 Agent 的请求",
                    true
                )
            case "readonly":
                return (
                    isEnglish
                        ? "Agents still need your approval to change things"
                        : "Agent 要改东西时仍要你批准",
                    false
                )
            default:
                return (
                    isEnglish
                        ? "What the Bot approves on its own follows its direct chat's approval level"
                        : "Bot 能自己批准哪些请求，看它单聊的批准级别",
                    false
                )
            }
        case "replies":
            let sourceName: String = switch row.source?.lowercased() {
            case "github": "GitHub"
            case "gitlab": "GitLab"
            case "slack": "Slack"
            case "discord": "Discord"
            case "linear": "Linear"
            default: row.source ?? (isEnglish ? "the connector" : "连接器")
            }
            let on = row.on == true
            if on && (row.source == "slack" || row.source == "discord") {
                return (
                    isEnglish
                        ? "The Bot's replies go back to the conversation as the Bot's \(sourceName) identity, for everyone there to see"
                        : "Bot 的回复会以 \(sourceName) 上这个 Bot 的身份发回对话，那里的人都能看到",
                    true
                )
            }
            if on && row.source == "linear" {
                return (
                    isEnglish
                        ? "The Bot's replies are posted on the issue as your Linear account"
                        : "Bot 的回复会以你的 Linear 账号发到问题下",
                    true
                )
            }
            if on {
                return (
                    isEnglish
                        ? "The Bot's replies are posted to the PR/MR as your \(sourceName) account"
                        : "Bot 的回复会以你的 \(sourceName) 账号发到 PR/MR 上",
                    true
                )
            }
            return (
                isEnglish
                    ? "The Bot posts nothing to \(sourceName) (Post replies is off for it)"
                    : "Bot 不会往 \(sourceName) 发回复（这个 Bot 没开「发回回复」）",
                false
            )
        case "held":
            let count = row.count ?? 0
            return (
                isEnglish
                    ? "Pass their \(count) recent comment(s) to the Bot now"
                    : "现在把他们刚才的 \(count) 条留言转给 Bot",
                false
            )
        default:
            return (row.kind, false)
        }
    }
}

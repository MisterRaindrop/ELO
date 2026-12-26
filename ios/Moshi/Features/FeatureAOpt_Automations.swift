import SwiftUI
import MoshiCore

struct AutomationsListView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var result = SyncResult()
    @State private var requestID: UUID?

    private enum Command: String, CaseIterable {
        case schedules = "mobile:bot-schedule-list"
        case autopilot = "mobile:autopilot-summary"
    }

    private struct Source: Equatable {
        let client: ObjectIdentifier?
        let commands: [Command]
        let hasBotContext: Bool
    }

    private struct Entry: Identifiable, Sendable {
        let id: String
        let value: JSONValue

        @concurrent static func prepare(_ values: [JSONValue]) async -> [Entry] {
            var seen = Set<String>()
            return values.enumerated().map { offset, value in
                if let id = value["id"].string, !id.isEmpty, seen.insert(id).inserted {
                    return Entry(id: "id:\(id)", value: value)
                }
                return Entry(id: "offset:\(offset)", value: value)
            }
        }
    }

    private struct SyncResult {
        var source: Source?
        var schedules: [Entry] = []
        var activeRuns: [Entry] = []
        var inboxRuns: [Entry] = []
        var conversations: [String: JSONValue] = [:]
        var errors: [String] = []
    }

    private var source: Source {
        let commands = Command.allCases.filter { store.isRemote && store.capabilities.contains($0.rawValue) }
        return Source(client: store.macClient.map(ObjectIdentifier.init), commands: commands,
                      hasBotContext: store.capabilities.contains("mobile:bot-snapshot"))
    }

    var body: some View {
        let topology = store.topology
        let syncSource = source
        let current = result.source == syncSource ? result : SyncResult()
        List {
            if syncSource.commands.isEmpty {
                noticeSection(
                    title: "暂无可用的自动化",
                    detail: store.isRemote ? "当前 Mac Hub 尚未提供自动化列表。" : "连接 Mac Hub 后可查看自动化。"
                )
            } else {
                if current.schedules.isEmpty && current.activeRuns.isEmpty && current.inboxRuns.isEmpty {
                    if requestID != nil || current.source == nil {
                        Section {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.secondary)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 10)
                                .listRowBackground(Color.clear)
                        }
                    } else if current.errors.isEmpty {
                        noticeSection(title: "暂无自动化记录")
                    }
                }
                // Schedules carry the on/off state, so their rows own the switch tint.
                automationSection("定时计划", entries: current.schedules) { schedule in
                    scheduleRow(schedule, conversations: current.conversations, topology: topology)
                }
                .tint(palette.switchOn)
                automationSection("Autopilot 运行", entries: current.activeRuns) { run in
                    runRow(run, topology: topology)
                }
                automationSection("Autopilot 审查收件箱", entries: current.inboxRuns) { run in
                    runRow(run, topology: topology)
                }
                if !current.errors.isEmpty {
                    noticeSection(title: "自动化同步失败", detail: current.errors.joined(separator: "\n"))
                }

                Section {
                    Button {
                        coordinator.push(.workbench(.automation))
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: WorkbenchTool.automation.symbol)
                                .font(.system(size: 15.5, weight: .regular))
                                .foregroundStyle(palette.ink.opacity(0.78))
                                .frame(width: 22, height: 22)
                                .accessibilityHidden(true)
                            Text("自动化与 Autopilot")
                                .font(EloTypography.settingsRow)
                                .tracking(EloTypography.settingsRowTracking)
                                .foregroundStyle(palette.ink)
                            Spacer(minLength: 8)
                            EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                                .foregroundStyle(palette.muted)
                                .accessibilityHidden(true)
                        }
                        .frame(minHeight: 30)
                        .contentShape(Rectangle())
                    }
                    .listRowBackground(palette.settingsCard)
                }
            }
        }
        .eloSettingsListChrome()
        .toolbar(.visible, for: .navigationBar)
        .navigationTitle("自动化")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: syncSource) { await load(syncSource) }
        .refreshable {
            await store.refreshRemote()
            await load(source)
        }
    }

    @ViewBuilder
    private func automationSection<Row: View>(
        _ title: String, entries: [Entry], @ViewBuilder row: @escaping (JSONValue) -> Row
    ) -> some View {
        if !entries.isEmpty {
            Section {
                ForEach(entries) { entry in
                    row(entry.value)
                }
            } header: {
                EloSettingsSectionHeader(title, detail: "\(entries.count)")
            }
            .listRowBackground(palette.settingsCard)
        }
    }

    /// A title with its explanation, or a single quiet status line when there is nothing to explain.
    private func noticeSection(title: String, detail: String? = nil) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 3) {
                if detail == nil {
                    Text(title)
                        .font(EloTypography.settingsValue)
                        .foregroundStyle(palette.secondary)
                } else {
                    Text(title)
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                }
                if let detail {
                    Text(detail)
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.secondary)
                        .lineSpacing(1)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 3)
            .listRowBackground(palette.settingsCard)
        }
    }

    private func scheduleRow(_ schedule: JSONValue, conversations: [String: JSONValue], topology: WorkspaceTopology) -> some View {
        let enabled = schedule["enabled"].bool
        let conversationID = schedule["conversationId"].string
        let conversation = conversationID.flatMap { id in conversations[id] }
        let context = scheduleLocation(conversation, topology: topology)
        let scheduleText: String?
        if let time = schedule["localTime"].string {
            scheduleText = "每天 \(time)"
        } else {
            scheduleText = schedule["intervalMinutes"].number.map { "每 \($0.formatted()) 分钟" }
        }
        let timing = [scheduleText, schedule["localTime"].string == nil ? nil : schedule["timeZone"].string]
            .compactMap { $0 }.joined(separator: " · ")
        let latest = schedule["lastError"].string ?? timeLabel("上次运行", value: schedule["lastRunAt"])
            ?? timeLabel("下次运行", value: schedule["nextRunAt"])

        return automationRow(
            title: schedule["name"].string ?? "定时计划",
            tone: enabled ? .green : .neutral,
            status: enabled ? "已启用" : "已暂停"
        ) {
            if !timing.isEmpty {
                Text(timing)
                    .font(EloTypography.settingsMono)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
            }
            if !context.isEmpty { automationDetail(context) }
            if let latest { automationDetail(latest) }
        }
    }

    private func runRow(_ run: JSONValue, topology: WorkspaceTopology) -> some View {
        let state = run["state"].string
        let status: (title: String, tone: DirectoryTone) = switch state {
        case "queued": ("排队中", .blue)
        case "preparing": ("准备中", .blue)
        case "running": ("运行中", .green)
        case "verifying": ("验证中", .green)
        case "cross_reviewing": ("交叉审查", .green)
        case "waiting_decision": ("待决定", .waiting)
        case "waiting_approval": ("待审批", .waiting)
        case "rate_limited": ("等待重试", .waiting)
        case "paused": ("已暂停", .neutral)
        case "inbox_ready": ("待审查", .blue)
        case "silent_done", "merged", "pr_opened": ("已完成", .neutral)
        case "discarded": ("已丢弃", .neutral)
        case "failed": ("失败", .offline)
        case "cancelled": ("已取消", .neutral)
        default: (state ?? "状态未知", .neutral)
        }
        let session = run["sessionId"].string.flatMap { topology.sessionsByID[$0] }
        let hostID = session?.host?.id ?? run["hostId"].string
        let worktree = run["worktree"]
        let context = locationLabel(hostID: hostID, hostName: run["hostName"].string,
                                    project: session?.project?.name ?? run["projectName"].string,
                                    worktree: session?.worktree?.name ?? worktree["branch"].string ?? worktree["workPath"].string,
                                    topology: topology)
        return automationRow(title: run["title"].string ?? "Autopilot", tone: status.tone, status: status.title) {
            automationDetail(context)
            if let summary = run["summary"].string, !summary.isEmpty {
                automationDetail(summary)
            } else if let updated = timeLabel("更新于", value: run["updatedAt"]) {
                automationDetail(updated)
            }
        }
    }

    /// Title (14pt Medium) over its detail lines, with the state as a compact capsule badge.
    private func automationRow<Detail: View>(
        title: String, tone: DirectoryTone, status: String, @ViewBuilder detail: () -> Detail
    ) -> some View {
        HStack(spacing: 12) {
            EloSettingsLineIcon(kind: .bolt, tint: tone == .neutral || tone == .offline ? palette.secondary : nil)
            VStack(alignment: .leading, spacing: 2.5) {
                Text(title)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                detail()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(status)
                .font(EloTypography.settingsBadge)
                .monospacedDigit()
                .foregroundStyle(tone.foreground(in: palette))
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(tone.background(in: palette), in: Capsule())
                .fixedSize()
        }
        .padding(.vertical, 3)
    }

    private func automationDetail(_ text: String) -> some View {
        Text(text)
            .font(EloTypography.settingsSubtitle)
            .foregroundStyle(palette.secondary)
            .lineLimit(2)
    }

    private func scheduleLocation(_ conversation: JSONValue?, topology: WorkspaceTopology) -> String {
        let targets = conversation?["linkedTargets"].array ?? []
        if targets.count == 1, let target = targets.first, let hostID = target["hostId"].string {
            let session = target["sessionId"].string.flatMap { topology.sessionsByID[$0] }
            if let session, session.host?.id == hostID { return session.locationLabelWithHostNumber }
            return locationLabel(hostID: hostID, project: target["label"].string, worktree: nil, topology: topology)
        }

        let workspace = conversation?["workspace"] ?? .null
        let hostID = workspace["hostId"].string
        let worktree = workspace["worktree"]
        let workPath = worktree["path"].string
        let rootPath = workspace["kind"].string == "project" ? workspace["path"].string : nil
        let worktrees = (hostID.map { topology.projects(for: $0) } ?? []).lazy.flatMap(\.worktrees)
        let matched = workPath.flatMap { path in worktrees.first { $0.path == path } }
        let tree = matched ?? rootPath.flatMap { path in worktrees.first { $0.path == path } }
        let projectName = tree?.projectName ?? rootPath.map { ($0 as NSString).lastPathComponent }
        let treeName = matched?.name ?? worktree["branch"].string
        return locationLabel(hostID: hostID, project: projectName, worktree: treeName, topology: topology)
    }

    private func locationLabel(
        hostID: String?, hostName: String? = nil, project: String?, worktree: String?, topology: WorkspaceTopology
    ) -> String {
        let host = topology.hosts.first { $0.id == hostID }
        let server = host.map { "\($0.name) (#\(topology.hostNumber(for: $0.id)))" } ?? hostName ?? "主机待确认"
        let directory = [project, worktree].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " / ")
        return directory.isEmpty ? server : "\(server) · \(directory)"
    }

    private func timeLabel(_ prefix: String, value: JSONValue) -> String? {
        guard let raw = value.string, let date = BotListTime.date(raw) else { return nil }
        return "\(prefix) \(date.formatted(.dateTime.month().day().hour().minute()))"
    }

    @concurrent private static func byID(_ conversations: [JSONValue]) async -> [String: JSONValue] {
        var result: [String: JSONValue] = [:]
        for conversation in conversations {
            if let id = conversation["id"].string, result[id] == nil { result[id] = conversation }
        }
        return result
    }

    private func load(_ source: Source) async {
        guard source == self.source else { return }
        let request = UUID()
        requestID = request
        defer { if requestID == request { requestID = nil } }

        var next = result.source == source ? result : SyncResult(source: source)
        var failures: [String] = []
        for command in source.commands {
            do {
                let payload = try await store.command(command.rawValue)
                switch command {
                case .schedules:
                    next.schedules = await Entry.prepare(payload.array)
                    if next.schedules.isEmpty { next.conversations = [:] }
                case .autopilot:
                    next.activeRuns = await Entry.prepare(payload["activeRuns"].array)
                    next.inboxRuns = await Entry.prepare(payload["inboxRuns"].array)
                }
            } catch {
                failures.append(error.localizedDescription)
            }
            guard requestID == request, source == self.source, !Task.isCancelled else { return }
        }
        if source.hasBotContext && !next.schedules.isEmpty {
            do {
                let conversations = try await store.command("mobile:bot-snapshot")["conversations"].array
                next.conversations = await Self.byID(conversations)
            } catch {
                failures.append(error.localizedDescription)
            }
        }
        guard requestID == request, source == self.source, !Task.isCancelled else { return }
        next.errors = failures
        result = next
    }
}

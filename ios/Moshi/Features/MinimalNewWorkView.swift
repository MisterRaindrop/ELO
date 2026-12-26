import SwiftUI
import MoshiCore
import struct MoshiCore.Host

/// Minimalist New Work screen following `HANDOVER-SPEC.md` §2.6 & §5 and
/// `docs/ios-ui-redesign/elo-ios-dual-world-minimal.html`.
///
/// Design invariants:
/// - Top bar: leading `×`, centered `新建 Work`, trailing empty balanced slot (never `Bot ›`).
/// - Center canvas: calm greeting + faint mono path subtitle only (no floating brand icon).
/// - Bottom dual-slim stack: compact 22pt context chips (Environment, Directory, conditional Git Branch)
///   above the unified 46pt `MinimalCapsuleComposer`.
struct MinimalNewWorkView: View {
    var prefill: SessionCreationPrefill? = nil
    let onCreated: (TerminalSession) -> Void
    let onDismiss: () -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    @State private var flow = NewWorkFlowModel()
    @State private var showDirPicker = false
    @State private var activeSheet: NewWorkSheet? = nil
    @State private var envSheetPage: EnvSheetPage = .root
    @State private var didBootstrap = false
    @State private var talkBar = VoiceSettings.shared.preferences.talkBar

    init(
        prefill: SessionCreationPrefill? = nil,
        onCreated: @escaping (TerminalSession) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.prefill = prefill
        self.onCreated = onCreated
        self.onDismiss = onDismiss
    }

    // MARK: Derived Choices

    private var envIconKind: EloLineIconKind {
        switch flow.env.kind {
        case .local: .laptop
        case .cloud: .cloud
        case .ssh: .server
        }
    }

    private var cloudChoices: [WorkEnvSelection] {
        var seen = Set<String>()
        var choices: [WorkEnvSelection] = []
        for env in flow.cloudEnvs where seen.insert(env.hostID).inserted {
            choices.append(env)
        }
        for host in store.snapshot.hosts where host.environmentKind == "cloud" && seen.insert(host.id).inserted {
            choices.append(WorkEnvSelection(kind: .cloud, label: host.name, hostID: host.id))
        }
        return choices
    }

    private var sshHostChoices: [Host] {
        flow.sshHosts(in: store).filter { $0.environmentKind != "cloud" }
    }

    // MARK: Body

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                topBar
                airyCanvas
                bottomDockStack
            }
            .background(palette.background.ignoresSafeArea())
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(isPresented: $showDirPicker) {
                MinimalHostDirectoryPickerView(
                    env: flow.env,
                    initialPath: flow.dir.path,
                    onSelect: { selected in
                        flow.applySelectedDirectory(selected, store: store)
                        showDirPicker = false
                    },
                    onBack: {
                        showDirPicker = false
                    }
                )
            }
        }
        .onAppear {
            talkBar = VoiceSettings.shared.preferences.talkBar
            guard !didBootstrap else { return }
            didBootstrap = true
            flow.bootstrap(store: store, prefill: prefill)
        }
        .onChange(of: VoiceSettings.shared.preferences.talkBar) { _, newValue in
            if talkBar != newValue { talkBar = newValue }
        }
        .sheet(item: $activeSheet) { sheet in
            sheetContent(for: sheet)
                .environment(\.moshiPalette, palette)
                .preferredColorScheme(palette.dark ? .dark : .light)
                .presentationDetents(detents(for: sheet))
                .presentationDragIndicator(.visible)
                .presentationCornerRadius(28)
                .presentationBackground(palette.background)
        }
    }

    // MARK: Top Bar

    private var topBar: some View {
        EloTopNavBar(showBorder: false) {
            EloNavIconButton(
                icon: .close,
                size: 17,
                lineWidth: 2.0,
                accessibilityLabel: "关闭",
                accessibilityIdentifier: "newWork.close"
            ) {
                Haptics.tap()
                onDismiss()
            }
        } center: {
            EloNavTitle(title: "新建 Work")
        }
    }

    // MARK: Airy Center Canvas

    private var airyCanvas: some View {
        VStack(spacing: 8) {
            Text("准备开始什么任务？")
                .font(EloTypography.greeting)
                .tracking(EloTypography.greetingTracking)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.center)

            Text(flow.subtitlePathLine)
                .font(EloTypography.monoMeta)
                .foregroundStyle(palette.muted)
                .lineLimit(1)
                .truncationMode(.middle)
                .padding(.horizontal, 12)

            if let errorMessage = flow.errorMessage, !errorMessage.isEmpty {
                Text(errorMessage)
                    .font(.system(size: 12.5, weight: .regular))
                    .foregroundStyle(palette.bad)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 16)
                    .padding(.top, 6)
                    .accessibilityLabel("错误：\(errorMessage)")
                    .accessibilityIdentifier("newWork.error")
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Bottom Dual-Slim Stack

    private var bottomDockStack: some View {
        VStack(alignment: .leading, spacing: 7) {
            contextChipRow
            composerRow
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private var contextChipRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                contextChip(
                    icon: envIconKind,
                    iconLineWidth: 2.0,
                    label: flow.env.label,
                    accessibilityLabel: "运行环境：\(flow.env.label)",
                    accessibilityID: "newWork.chip.env"
                ) {
                    Haptics.tap()
                    envSheetPage = .root
                    activeSheet = .env
                }

                contextChip(
                    icon: .folder,
                    iconLineWidth: 2.0,
                    label: flow.dir.name,
                    accessibilityLabel: "目录：\(flow.dir.name)",
                    accessibilityID: "newWork.chip.dir"
                ) {
                    Haptics.tap()
                    showDirPicker = true
                }

                if flow.showsBranchChip {
                    contextChip(
                        icon: .branch,
                        iconLineWidth: 2.1,
                        label: flow.branch,
                        accessibilityLabel: "分支：\(flow.branch)",
                        accessibilityID: "newWork.chip.branch"
                    ) {
                        Haptics.tap()
                        activeSheet = .branch
                    }
                    .transition(.opacity.combined(with: .scale(scale: 0.94)))
                }
            }
            .padding(.horizontal, 6)
        }
        .animation(.easeOut(duration: 0.16), value: flow.showsBranchChip)
    }

    private func contextChip(
        icon: EloLineIconKind,
        iconLineWidth: CGFloat,
        label: String,
        accessibilityLabel: String,
        accessibilityID: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 3.5) {
                EloLineIcon(kind: icon, size: 10.5, lineWidth: iconLineWidth)
                Text(label)
                    .font(EloTypography.compactChip)
                    .tracking(-0.1)
                    .lineLimit(1)
                EloLineIcon(kind: .chevronDown, size: 9, lineWidth: 2.4)
            }
            .padding(.horizontal, 7)
            .frame(height: 22)
        }
        .buttonStyle(NewWorkContextChipStyle(palette: palette))
        .accessibilityLabel(accessibilityLabel)
        .accessibilityIdentifier(accessibilityID)
    }

    private var voiceContext: VoiceContext {
        VoiceContext(
            names: [flow.env.label, flow.dir.name, flow.selectedAgent.displayName],
            recentText: flow.draftText,
            agentLine: nil
        )
    }

    private func handleVoiceFinished(_ spoken: String, _ zone: VoiceZone) {
        flow.draftText = SegmentedTranscript.join(flow.draftText, spoken)
        guard zone == .send,
              VoiceSettings.shared.preferences.afterRelease == .send,
              flow.canSubmit else { return }
        Task {
            if let session = await flow.submit(store: store) {
                Haptics.success()
                onCreated(session)
            }
        }
    }

    @ViewBuilder
    private var composerRow: some View {
        if talkBar {
            VStack(spacing: 6) {
                if !flow.draftText.isEmpty {
                    VoiceDraftPreview(
                        text: flow.draftText,
                        font: .subheadline,
                        foreground: palette.ink,
                        secondary: palette.secondary,
                        background: palette.dark ? palette.fill : palette.card,
                        edit: {
                            talkBar = false
                            VoiceSettings.shared.preferences.talkBar = false
                        }
                    )
                }
                HStack(spacing: 8) {
                    Button {
                        talkBar = false
                        VoiceSettings.shared.preferences.talkBar = false
                    } label: {
                        Image(systemName: "keyboard")
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(palette.ink)
                            .frame(width: 38, height: 38)
                            .background(palette.fill, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("切换到键盘")

                    HoldToTalkButton(
                        background: palette.dark ? palette.fill : palette.card,
                        foreground: palette.ink,
                        height: 40,
                        title: flow.draftText.isEmpty ? "按住 说话" : "按住 接着说",
                        canEdit: true,
                        releaseTitle: VoiceSettings.shared.preferences.afterRelease.title(terminal: false),
                        context: { voiceContext },
                        finished: handleVoiceFinished
                    )

                    if flow.canSubmit {
                        Button {
                            Haptics.tap()
                            Task {
                                if let session = await flow.submit(store: store) {
                                    Haptics.success()
                                    onCreated(session)
                                }
                            }
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(palette.invertedFg)
                                .frame(width: 38, height: 38)
                                .background(palette.invertedBg, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("发送")
                    }
                }
            }
        } else {
            MinimalCapsuleComposer(
                text: $flow.draftText,
                placeholder: "描述任务，直接开始…",
                context: .work,
                models: MinimalAgentOption.defaults,
                selectedModelID: $flow.selectedAgentID,
                effort: $flow.effort,
                permissionLabel: flow.permission.rawValue,
                canSend: flow.canSubmit,
                isSendingOrRunning: flow.isSubmitting,
                voice: MinimalCapsuleVoiceConfig(
                    canEdit: true,
                    releaseTitle: { VoiceSettings.shared.preferences.afterRelease.title(terminal: false) },
                    context: { voiceContext },
                    onFinished: handleVoiceFinished,
                    onSwitchToTalkBar: {
                        talkBar = true
                        VoiceSettings.shared.preferences.talkBar = true
                    }
                ),
                callbacks: MinimalCapsuleComposerCallbacks(
                    onVoice: {
                        talkBar = true
                        VoiceSettings.shared.preferences.talkBar = true
                    },
                    onPermission: {
                        activeSheet = .permission
                    }
                ),
                onSend: {
                    Task {
                        if let session = await flow.submit(store: store) {
                            Haptics.success()
                            onCreated(session)
                        }
                    }
                }
            )
        }
    }

    // MARK: Native Inset Sheets

    @ViewBuilder
    private func sheetContent(for sheet: NewWorkSheet) -> some View {
        switch sheet {
        case .env:
            environmentSheet
        case .branch:
            branchSheet
        case .permission:
            permissionSheet
        }
    }

    private func detents(for sheet: NewWorkSheet) -> Set<PresentationDetent> {
        switch sheet {
        case .env:
            [.height(320), .medium]
        case .branch:
            [.height(330), .medium, .large]
        case .permission:
            [.height(265), .medium]
        }
    }

    // MARK: Environment Sheet (2-Level Picker)

    private var envSheetTitle: String {
        switch envSheetPage {
        case .root: "运行环境"
        case .cloud: "云端环境"
        case .ssh: "SSH 远端主机"
        }
    }

    private var environmentSheet: some View {
        NewWorkInsetSheetContainer(
            title: envSheetTitle,
            showBack: envSheetPage != .root,
            onBack: {
                Haptics.tap()
                withAnimation(.easeOut(duration: 0.16)) {
                    envSheetPage = .root
                }
            },
            onClose: {
                Haptics.tap()
                activeSheet = nil
            }
        ) {
            switch envSheetPage {
            case .root:
                envRootRows
            case .cloud:
                envCloudRows
            case .ssh:
                envSSHRows
            }
        }
    }

    private var envRootRows: some View {
        let localSelection = WorkEnvSelection(
            kind: .local,
            label: "此计算机",
            hostID: flow.localHost(in: store)?.id ?? "local"
        )
        let sshCount = sshHostChoices.count
        let sshTitle = sshCount > 0 ? "SSH 远端主机（\(sshCount)）" : "SSH 远端主机"

        return NewWorkInsetGroup {
            NewWorkInsetRow(showDivider: true, accessibilityID: "newWork.env.local") {
                Haptics.select()
                flow.selectEnvironment(localSelection, store: store)
                activeSheet = nil
            } content: {
                Text("此计算机")
                    .font(.system(size: 14, weight: .medium))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                if flow.env.kind == .local {
                    Text("当前")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(palette.ink)
                }
            }

            NewWorkInsetRow(showDivider: true, accessibilityID: "newWork.env.cloud") {
                Haptics.tap()
                withAnimation(.easeOut(duration: 0.16)) {
                    envSheetPage = .cloud
                }
            } content: {
                Text("云端")
                    .font(.system(size: 14, weight: .medium))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    if flow.env.kind == .cloud {
                        Text(flow.env.label)
                            .font(.system(size: 12.5, weight: .regular))
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                    EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                        .foregroundStyle(palette.muted)
                }
            }

            NewWorkInsetRow(showDivider: false, accessibilityID: "newWork.env.ssh") {
                Haptics.tap()
                withAnimation(.easeOut(duration: 0.16)) {
                    envSheetPage = .ssh
                }
            } content: {
                Text(sshTitle)
                    .font(.system(size: 14, weight: .medium))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    if flow.env.kind == .ssh {
                        Text(flow.env.label)
                            .font(.system(size: 12.5, weight: .regular))
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                    EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                        .foregroundStyle(palette.muted)
                }
            }
        }
    }

    private var envCloudRows: some View {
        let choices = cloudChoices
        return NewWorkInsetGroup {
            if choices.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("暂无可用云端环境")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(palette.secondary)
                    Text("在 Mac 端启用云端沙箱或 Cloud VM 后将自动同步。")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.vertical, 14)
            } else {
                ForEach(Array(choices.enumerated()), id: \.element.hostID) { index, choice in
                    let isSelected = flow.env.kind == .cloud && flow.env.hostID == choice.hostID
                    NewWorkInsetRow(
                        showDivider: index < choices.count - 1,
                        accessibilityID: "newWork.env.cloud.\(choice.hostID)"
                    ) {
                        Haptics.select()
                        flow.selectEnvironment(choice, store: store)
                        activeSheet = nil
                    } content: {
                        HStack(spacing: 8) {
                            EloStatusDot(tone: .ok, size: 7.5)
                            Text(choice.label)
                                .font(.system(size: 14, weight: .medium))
                                .tracking(-0.15)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 8)
                        if isSelected {
                            Text("当前")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                        } else {
                            Text("云端")
                                .font(.system(size: 12))
                                .foregroundStyle(palette.secondary)
                        }
                    }
                }
            }
        }
    }

    private var envSSHRows: some View {
        let hosts = sshHostChoices
        return NewWorkInsetGroup {
            if hosts.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("暂无远端 SSH 主机")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(palette.secondary)
                    Text("可在设置 › 主机与 Mosh 连接中配置远端主机。")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.vertical, 14)
            } else {
                ForEach(Array(hosts.enumerated()), id: \.element.id) { index, host in
                    let isSelected = flow.env.kind == .ssh && flow.env.hostID == host.id
                    NewWorkInsetRow(
                        showDivider: index < hosts.count - 1,
                        disabled: !host.online,
                        accessibilityID: "newWork.env.ssh.\(host.id)"
                    ) {
                        guard host.online else { return }
                        Haptics.select()
                        flow.selectEnvironment(
                            WorkEnvSelection(kind: .ssh, label: host.name, hostID: host.id),
                            store: store
                        )
                        activeSheet = nil
                    } content: {
                        HStack(spacing: 8) {
                            EloStatusDot(tone: host.online ? .ok : .off, size: 7.5)
                            Text(host.name)
                                .font(.system(size: 14, weight: .medium))
                                .tracking(-0.15)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 8)
                        HStack(spacing: 6) {
                            Text(host.online ? sshHostMeta(host) : "离线")
                                .font(.system(size: 12, weight: .regular))
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            if isSelected {
                                EloLineIcon(kind: .check, size: 13.5, lineWidth: 2.2)
                                    .foregroundStyle(palette.ink)
                            }
                        }
                    }
                    .opacity(host.online ? 1.0 : 0.45)
                }
            }
        }
    }

    private func sshHostMeta(_ host: Host) -> String {
        let transport: String = {
            let raw = (host.preferredTransport ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            switch raw {
            case "mosh": return "Mosh"
            case "ssh", "": return "SSH"
            case "local": return "本地"
            default: return raw.uppercased()
            }
        }()
        let addr = host.address.trimmingCharacters(in: .whitespacesAndNewlines)
        return addr.isEmpty ? transport : "\(transport) · \(addr)"
    }

    // MARK: Branch & Worktree Sheet

    private var branchSheet: some View {
        NewWorkInsetSheetContainer(
            title: "分支与 Worktree",
            showBack: false,
            onBack: nil,
            onClose: {
                Haptics.tap()
                activeSheet = nil
            }
        ) {
            NewWorkInsetGroup {
                ForEach(Array(flow.availableBranches.enumerated()), id: \.element) { index, item in
                    let isSelected = flow.branch == item
                    NewWorkInsetRow(
                        showDivider: index < flow.availableBranches.count - 1,
                        accessibilityID: "newWork.branch.\(item)"
                    ) {
                        Haptics.select()
                        flow.branch = item
                        activeSheet = nil
                    } content: {
                        Text(item)
                            .font(.system(size: 14, weight: .medium))
                            .tracking(-0.15)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 8)
                        if isSelected {
                            Text("当前")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                        }
                    }
                }
            }
        }
        .task {
            if flow.availableBranches.count <= 2 {
                await flow.refreshBranches(store: store)
            }
        }
    }

    // MARK: Permission Sheet

    private var permissionSheet: some View {
        let modes = NewWorkPermissionMode.allCases
        return NewWorkInsetSheetContainer(
            title: "权限模式",
            showBack: false,
            onBack: nil,
            onClose: {
                Haptics.tap()
                activeSheet = nil
            }
        ) {
            NewWorkInsetGroup {
                ForEach(Array(modes.enumerated()), id: \.element.id) { index, mode in
                    let isSelected = flow.permission == mode
                    NewWorkInsetRow(
                        showDivider: index < modes.count - 1,
                        accessibilityID: "newWork.perm.\(mode.rawValue)"
                    ) {
                        Haptics.select()
                        flow.permission = mode
                        activeSheet = nil
                    } content: {
                        Text(mode.rawValue)
                            .font(.system(size: 14, weight: .medium))
                            .tracking(-0.15)
                            .foregroundStyle(palette.ink)
                        Spacer(minLength: 8)
                        if isSelected {
                            Text("当前")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(palette.ink)
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Private Supporting Types

private enum NewWorkSheet: String, Identifiable, Hashable {
    case env
    case branch
    case permission

    var id: String { rawValue }
}

private enum EnvSheetPage: Hashable {
    case root
    case cloud
    case ssh
}

private struct NewWorkContextChipStyle: ButtonStyle {
    let palette: Palette

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(configuration.isPressed ? palette.ink : palette.secondary)
            .background(
                Capsule()
                    .fill(configuration.isPressed ? palette.fill : palette.bgSoft)
            )
            .overlay(
                Capsule()
                    .strokeBorder(palette.subtleLine, lineWidth: 0.5)
            )
            .contentShape(Capsule())
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

private struct NewWorkInsetSheetContainer<Content: View>: View {
    let title: String
    let showBack: Bool
    let onBack: (() -> Void)?
    let onClose: () -> Void
    @ViewBuilder let content: () -> Content

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                if showBack, let onBack {
                    Button(action: onBack) {
                        EloLineIcon(kind: .back, size: 16, lineWidth: 2.1)
                            .foregroundStyle(palette.ink)
                            .frame(width: 28, height: 28)
                            .contentShape(Circle())
                    }
                    .buttonStyle(NewWorkSheetIconButtonStyle(fill: palette.fill))
                    .accessibilityLabel("返回上一级")
                    .accessibilityIdentifier("newWork.sheet.back")
                }

                Text(title)
                    .font(.system(size: 15, weight: .semibold))
                    .tracking(-0.2)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                Spacer(minLength: 8)

                Button(action: onClose) {
                    EloLineIcon(kind: .close, size: 14, lineWidth: 2.0)
                        .foregroundStyle(palette.ink)
                        .frame(width: 28, height: 28)
                        .contentShape(Circle())
                }
                .buttonStyle(NewWorkSheetIconButtonStyle(fill: palette.fill))
                .accessibilityLabel("关闭")
                .accessibilityIdentifier("newWork.sheet.close")
            }
            .padding(.top, 18)
            .padding(.bottom, 11)
            .padding(.horizontal, 18)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(palette.subtleLine)
                    .frame(height: 0.5)
                    .padding(.horizontal, 18)
            }

            ScrollView {
                content()
                    .padding(.horizontal, 18)
                    .padding(.top, 10)
                    .padding(.bottom, 20)
            }
            .scrollIndicators(.hidden)
        }
        .background(palette.background)
    }
}

private struct NewWorkInsetGroup<Content: View>: View {
    @ViewBuilder let content: () -> Content
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            content()
        }
        .background(palette.bgSoft, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
    }
}

private struct NewWorkInsetRow<Content: View>: View {
    let showDivider: Bool
    var disabled: Bool = false
    let accessibilityID: String
    let action: () -> Void
    @ViewBuilder let content: () -> Content

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(spacing: 0) {
            Button(action: action) {
                HStack(spacing: 10) {
                    content()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(NewWorkInsetRowButtonStyle(highlight: palette.fill))
            .disabled(disabled)
            .accessibilityIdentifier(accessibilityID)

            if showDivider {
                Rectangle()
                    .fill(palette.subtleLine)
                    .frame(height: 0.5)
            }
        }
    }
}

private struct NewWorkInsetRowButtonStyle: ButtonStyle {
    let highlight: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? highlight : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct NewWorkSheetIconButtonStyle: ButtonStyle {
    let fill: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(Circle().fill(configuration.isPressed ? fill : Color.clear))
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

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
    @State private var launch = NewWorkFlowModel.Launch()
    @State private var pickingPhotos = false
    @State private var modelRefreshID = 0
    @State private var lastModelRefreshID = 0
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

    private var isCloudAgent: Bool { flow.env.cloudProvider != nil }
    private var chatting: Bool { launch.mode == .chat && flow.supportsChat(in: store) }

    private struct ChatModelRequest: Equatable {
        let chatting: Bool
        let hostID: String
        let owner: ObjectIdentifier?
        let generation: UUID
        let refresh: Int
    }
    private var chatModelRequest: ChatModelRequest {
        ChatModelRequest(chatting: chatting, hostID: flow.env.hostID,
                         owner: store.client(forHostID: flow.env.hostID).map(ObjectIdentifier.init),
                         generation: store.connectionGeneration, refresh: modelRefreshID)
    }

    private var supportsPhotos: Bool {
        if chatting { return true }
        guard launch.mode == .terminal else { return false }
        switch flow.env.cloudProvider {
        case .agy: return false
        case .codex: return store.supportsCloudSessionStart
        case nil:
            return flow.selectedAgent.agentCLI != "shell" &&
                (!store.isRemote || store.supports(command: "mobile:session-start", forHostID: flow.env.hostID))
        }
    }

    private var canSubmit: Bool {
        guard !launch.importing, !flow.isSubmitting else { return false }
        if launch.mode == .terminal { return flow.canSubmit || (supportsPhotos && !launch.images.isEmpty) }
        return chatting && launch.selected != nil && (flow.canSubmit || !launch.images.isEmpty)
    }
    private var cloudProject: CloudProjectRecord? { flow.selectedCloudProject(in: store) }
    private var contextName: String {
        if !isCloudAgent { return flow.dir.name }
        return cloudProject?.name ?? (flow.cloudProjectID == nil ? "默认项目" : "重新选择项目")
    }

    private var envIconKind: EloLineIconKind {
        if isCloudAgent { return .cloud }
        return switch flow.env.kind {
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
        .onChange(of: store.hostsRevision) { _, _ in
            guard store.isFederated, !flow.isSubmitting,
                  flow.env.hostID.isEmpty || (flow.env.kind == .local && prefill == nil && !isCloudAgent),
                  let first = sshHostChoices.first(where: { store.supports(command: "mobile:session-start", forHostID: $0.id) })
                    ?? sshHostChoices.first else { return }
            flow.selectEnvironment(.init(kind: .ssh, label: first.name, hostID: first.id), store: store)
        }
        .onChange(of: VoiceSettings.shared.preferences.talkBar) { _, newValue in
            if talkBar != newValue { talkBar = newValue }
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            launch.reset()
            flow.cloudProjectID = nil
            flow.loadModels(store: store)
            guard let provider = flow.env.cloudProvider else { return }
            activeSheet = nil
            flow.selectCloudProvider(provider, store: store)
        }
        .onChange(of: flow.env) { _, _ in launch.reset() }
        .onChange(of: flow.supportsChat(in: store)) { _, supported in
            if !supported { launch.resetChat() }
        }
        .onChange(of: flow.terminalSelectionKey) { _, _ in
            if chatting { flow.syncChatSelection(launch) }
        }
        .task(id: chatModelRequest) {
            guard chatting else { return }
            let force = lastModelRefreshID != modelRefreshID
            lastModelRefreshID = modelRefreshID
            await flow.loadChatModels(launch, store: store, refresh: force)
        }
        .modifier(RemoteChatPhotos(isPresented: $pickingPhotos, images: $launch.images,
                                   importing: $launch.importing, error: $flow.errorMessage))
        .onChange(of: store.supportsCloudSessionStart) { _, supported in
            guard let provider = flow.env.cloudProvider else { return }
            if supported {
                flow.selectCloudProvider(provider, store: store)
            } else {
                activeSheet = nil
            }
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

            Text("\(flow.env.label) · \(isCloudAgent ? (cloudProject?.repo ?? contextName) : flow.dir.path)")
                .font(EloTypography.monoMeta)
                .foregroundStyle(palette.muted)
                .lineLimit(1)
                .truncationMode(.middle)
                .padding(.horizontal, 12)

            if let errorMessage = flow.errorMessage, !errorMessage.isEmpty {
                VStack(spacing: 8) {
                    Text(errorMessage)
                        .font(.system(.caption, weight: .regular))
                        .foregroundStyle(palette.bad)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 16)
                        .accessibilityLabel("错误：\(errorMessage)")
                        .accessibilityIdentifier("newWork.error")

                    if let createdSession = flow.createdSession {
                        Button {
                            Haptics.select()
                            onCreated(createdSession)
                        } label: {
                            Text("打开已创建的会话")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 34)
                                .background(palette.fill, in: Capsule())
                                .overlay(Capsule().strokeBorder(HoldToTalkButton.borderColor(for: palette), lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("newWork.openCreatedSession")
                    }
                }
                .padding(.top, 6)
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Bottom Dual-Slim Stack

    private var bottomDockStack: some View {
        VStack(alignment: .leading, spacing: 7) {
            if supportsPhotos { RemoteChatThumbnails(images: $launch.images) }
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

                if !isCloudAgent && flow.supportsChat(in: store) {
                    contextChip(
                        icon: chatting ? .chatBubble : .terminalPrompt,
                        iconLineWidth: 2.0,
                        label: chatting ? "聊天" : "终端",
                        accessibilityLabel: chatting ? "聊天，切换到终端" : "终端，切换到聊天",
                        accessibilityID: "newWork.chip.mode"
                    ) {
                        Haptics.select()
                        flow.errorMessage = nil
                        launch.mode = chatting ? .terminal : .chat
                        if launch.mode == .chat { flow.syncChatSelection(launch) }
                    }
                }

                contextChip(
                    icon: .folder,
                    iconLineWidth: 2.0,
                    label: contextName,
                    accessibilityLabel: isCloudAgent ? "云端项目：\(contextName)" : "目录：\(contextName)",
                    accessibilityID: isCloudAgent ? "newWork.chip.cloudProject" : "newWork.chip.dir"
                ) {
                    Haptics.tap()
                    if isCloudAgent {
                        if !flow.isLoadingCloudProjects { flow.refreshCloudProjects(store: store) }
                        activeSheet = .cloudProjects
                    } else {
                        showDirPicker = true
                    }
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
        .disabled(flow.isSubmitting || launch.importing)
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
            .frame(minHeight: 22)
        }
        .buttonStyle(NewWorkContextChipStyle(palette: palette))
        .accessibilityLabel(accessibilityLabel)
        .accessibilityIdentifier(accessibilityID)
    }

    private var voiceContext: VoiceContext {
        VoiceContext(
            names: [flow.env.label, contextName, flow.selectedAgent.displayName],
            recentText: flow.draftText,
            agentLine: nil
        )
    }

    private func handleVoiceFinished(_ spoken: String, _ zone: VoiceZone) {
        flow.draftText = SegmentedTranscript.join(flow.draftText, spoken)
        guard zone == .send,
              VoiceSettings.shared.preferences.afterRelease == .send,
              canSubmit else { return }
        submitWork()
    }

    private func submitWork() {
        Task {
            if let session = await flow.submit(store: store, launch: launch) {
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
                        background: palette.fill,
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
                            .font(.callout.weight(.medium))
                            .foregroundStyle(palette.ink)
                            .frame(width: 38, height: 38)
                            .background(palette.fill, in: Circle())
                            .controlHitTarget()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("切换到键盘")

                    HoldToTalkButton(
                        background: palette.fill,
                        foreground: palette.ink,
                        height: 40,
                        title: flow.draftText.isEmpty ? "按住 说话" : "按住 接着说",
                        canEdit: true,
                        releaseTitle: VoiceSettings.shared.preferences.afterRelease.title(terminal: false),
                        context: { voiceContext },
                        finished: handleVoiceFinished
                    )

                    if canSubmit {
                        Button(action: submitWork) {
                            Image(systemName: "arrow.up")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(palette.invertedFg)
                                .frame(width: 38, height: 38)
                                .background(palette.invertedBg, in: Circle())
                                .controlHitTarget()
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
                models: chatting ? launch.models : flow.selectableModels,
                selectedModelID: chatting ? $launch.modelID : $flow.selectedAgentID,
                effort: chatting ? Binding(get: { launch.selected?.validEffort(launch.effort) ?? .auto },
                                            set: { launch.effort = $0 }) : $flow.effort,
                permissionLabel: isCloudAgent ? nil : flow.permission.rawValue,
                hasAttachments: supportsPhotos && !launch.images.isEmpty,
                playsSendHaptic: false,
                canSend: canSubmit,
                isSendingOrRunning: flow.isSubmitting,
                isLoadingModels: chatting ? launch.loading : flow.isLoadingModels,
                onRefreshModels: store.isRemote ? {
                    if chatting { modelRefreshID += 1 }
                    else { flow.loadModels(store: store, refresh: true) }
                } : nil,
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
                    onPhotos: supportsPhotos && !launch.importing && launch.images.count < RemoteChatPhotos.limit
                        ? { pickingPhotos = true } : nil,
                    onVoice: {
                        talkBar = true
                        VoiceSettings.shared.preferences.talkBar = true
                    },
                    onPermission: isCloudAgent ? nil : { activeSheet = .permission }
                ),
                onSend: submitWork
            )
        }
    }

    // MARK: Native Inset Sheets

    @ViewBuilder
    private func sheetContent(for sheet: NewWorkSheet) -> some View {
        switch sheet {
        case .env:
            environmentSheet
        case .cloudProjects:
            NewWorkCloudProjectPicker(flow: flow) { activeSheet = nil }
        case .branch:
            branchSheet
        case .permission:
            permissionSheet
        }
    }

    private func detents(for sheet: NewWorkSheet) -> Set<PresentationDetent> {
        switch sheet {
        case .env:
            [.height(360), .medium, .large]
        case .cloudProjects:
            [.medium, .large]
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
        case .cloud: "Cloud VM"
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
                if store.isFederated { envSSHRows } else { envRootRows }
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
                    .font(.system(.subheadline, weight: .medium))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                if flow.env.kind == .local && !isCloudAgent {
                    Text("当前")
                        .font(.system(.footnote, weight: .semibold))
                        .foregroundStyle(palette.ink)
                }
            }

            ForEach(store.supportsCloudSessionStart ? WorkCloudProvider.allCases : []) { provider in
                NewWorkInsetRow(showDivider: true, accessibilityID: "newWork.env.\(provider.id)Cloud") {
                    Haptics.select()
                    flow.selectCloudProvider(provider, store: store)
                    activeSheet = nil
                } content: {
                    Text(provider.label)
                        .font(.system(.subheadline, weight: .medium))
                        .foregroundStyle(palette.ink)
                    Spacer(minLength: 8)
                    if flow.env.cloudProvider == provider {
                        Text("当前")
                            .font(.system(.footnote, weight: .semibold))
                            .foregroundStyle(palette.ink)
                    }
                }
            }

            NewWorkInsetRow(showDivider: true, accessibilityID: "newWork.env.cloud") {
                Haptics.tap()
                withAnimation(.easeOut(duration: 0.16)) {
                    envSheetPage = .cloud
                }
            } content: {
                Text("Cloud VM")
                    .font(.system(.subheadline, weight: .medium))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    if flow.env.kind == .cloud {
                        Text(flow.env.label)
                            .font(.system(.caption, weight: .regular))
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
                    .font(.system(.subheadline, weight: .medium))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    if flow.env.kind == .ssh {
                        Text(flow.env.label)
                            .font(.system(.caption, weight: .regular))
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
                    Text("暂无可用 Cloud VM")
                        .font(.system(.subheadline, weight: .medium))
                        .foregroundStyle(palette.secondary)
                    Text("在 Mac 端启用 Cloud VM 后将自动同步。")
                        .font(.caption)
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
                                .font(.system(.subheadline, weight: .medium))
                                .tracking(-0.15)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 8)
                        if isSelected {
                            Text("当前")
                                .font(.system(.footnote, weight: .semibold))
                                .foregroundStyle(palette.ink)
                        } else {
                            Text("Cloud VM")
                                .font(.caption)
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
                    Text(store.isFederated ? "暂无在线直连主机" : "暂无远端 SSH 主机")
                        .font(.system(.subheadline, weight: .medium))
                        .foregroundStyle(palette.secondary)
                    Text(store.isFederated ? "可在连接与设备中查看主机状态。" : "可在设置 › 主机与 Mosh 连接中配置远端主机。")
                        .font(.caption)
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
                                .font(.system(.subheadline, weight: .medium))
                                .tracking(-0.15)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 8)
                        HStack(spacing: 6) {
                            Text(store.isFederated ? "中继直连" : host.online ? sshHostMeta(host) : "离线")
                                .font(.system(.caption, weight: .regular))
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
                            .font(.system(.subheadline, weight: .medium))
                            .tracking(-0.15)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 8)
                        if isSelected {
                            Text("当前")
                                .font(.system(.footnote, weight: .semibold))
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
                            .font(.system(.subheadline, weight: .medium))
                            .tracking(-0.15)
                            .foregroundStyle(palette.ink)
                        Spacer(minLength: 8)
                        if isSelected {
                            Text("当前")
                                .font(.system(.footnote, weight: .semibold))
                                .foregroundStyle(palette.ink)
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Shared Cloud Projects

private struct NewWorkCloudProjectPicker: View {
    let flow: NewWorkFlowModel
    let close: () -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var adding = false
    @State private var repository = ""
    @State private var name = ""
    @State private var codexEnvId = ""
    @State private var agyProject = ""
    @State private var saving = false
    @State private var saveError: String?

    var body: some View {
        NewWorkInsetSheetContainer(
            title: adding ? "添加项目" : "云端项目", showBack: adding,
            onBack: { adding = false }, onClose: close
        ) {
            if adding { form } else { projectList }
        }
        .disabled(saving)
        .interactiveDismissDisabled(saving)
    }

    private var projectList: some View {
        VStack(spacing: 12) {
            NewWorkInsetGroup {
                NewWorkInsetRow(showDivider: true, accessibilityID: "newWork.cloudProject.add") {
                    adding = true
                } content: {
                    Label("添加项目", systemImage: "plus")
                        .foregroundStyle(palette.link)
                    Spacer()
                    if flow.isLoadingCloudProjects { ProgressView().controlSize(.small) }
                }
                projectRow(nil)
                ForEach(store.cloudProjects) { project in
                    projectRow(project)
                }
            }
            if let message = flow.cloudProjectsError {
                Text(message).font(.caption).foregroundStyle(palette.bad)
                Button("重试") { flow.refreshCloudProjects(store: store) }
            }
        }
        .font(.subheadline)
    }

    private func projectRow(_ project: CloudProjectRecord?) -> some View {
        NewWorkInsetRow(
            showDivider: project?.id != store.cloudProjects.last?.id,
            accessibilityID: "newWork.cloudProject.\(project?.id ?? "default")"
        ) {
            select(project)
        } content: {
            VStack(alignment: .leading, spacing: 3) {
                Text(project?.name ?? "默认项目")
                    .fontWeight(.medium).foregroundStyle(palette.ink)
                if let project {
                    Text(project.repo).font(.caption).foregroundStyle(palette.secondary)
                }
            }
            .lineLimit(1)
            .truncationMode(.middle)
            Spacer(minLength: 8)
            if flow.cloudProjectID == project?.id {
                EloLineIcon(kind: .check, size: 14, lineWidth: 2.2).foregroundStyle(palette.ink)
            }
        }
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("GitHub 仓库").font(.caption).foregroundStyle(palette.secondary)
            TextField("owner/repo", text: $repository)
                .keyboardType(.asciiCapable)
                .accessibilityIdentifier("newWork.cloudProject.repo")
            TextField("项目名称（可选）", text: $name)
            DisclosureGroup("云端配置（可选）") {
                TextField("Codex 环境 ID", text: $codexEnvId).padding(.top, 8)
                TextField("AGY 项目名称或 ID", text: $agyProject).padding(.top, 8)
            }
            if let saveError {
                Text(saveError).font(.caption).foregroundStyle(palette.bad)
            }
            Button {
                Task { await save() }
            } label: {
                HStack {
                    if saving { ProgressView().controlSize(.small) }
                    Text("保存并选择").fontWeight(.medium)
                }
                .frame(maxWidth: .infinity, minHeight: 34)
            }
            .buttonStyle(.borderedProminent)
            .disabled(repository.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || flow.isLoadingCloudProjects)
            .accessibilityIdentifier("newWork.cloudProject.save")
        }
        .font(.subheadline)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .textFieldStyle(.roundedBorder)
        .padding(.vertical, 6)
    }

    private func select(_ project: CloudProjectRecord?) {
        flow.cloudProjectID = project?.id
        flow.errorMessage = nil
        Haptics.select()
        close()
    }

    private func save() async {
        guard !saving else { return }
        var repo = repository.trimmingCharacters(in: .whitespacesAndNewlines)
        if repo.lowercased().hasSuffix(".git") { repo.removeLast(4) }
        guard repo.range(of: #"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$"#, options: .regularExpression) != nil,
              !repo.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) else {
            saveError = "请输入 owner/repo 格式的 GitHub 仓库。"
            return
        }
        // Saving the same repository again would replace the Mac's existing provider settings.
        if let existing = store.cloudProjects.first(where: { $0.repo.caseInsensitiveCompare(repo) == .orderedSame }) {
            select(existing)
            return
        }
        saving = true
        defer { saving = false }
        saveError = nil
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let project = try await store.saveCloudProject(
                name: title.isEmpty ? (repo as NSString).lastPathComponent : title, repo: repo,
                codexEnvId: codexEnvId.trimmingCharacters(in: .whitespacesAndNewlines),
                agyProject: agyProject.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            select(project)
        } catch {
            saveError = error.localizedDescription
        }
    }
}

// MARK: - Private Supporting Types

private enum NewWorkSheet: String, Identifiable, Hashable {
    case env
    case cloudProjects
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
            .controlHitTarget()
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
                    .font(.system(.subheadline, weight: .semibold))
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
            .controlHitTarget()
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

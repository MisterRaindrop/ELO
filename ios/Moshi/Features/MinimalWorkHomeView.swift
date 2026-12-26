import SwiftUI
import MoshiCore

/// Minimalist Work Home screen — airy active/idle overview with zero filter bar,
/// zero host list, and zero bottom composer.
struct MinimalWorkHomeView: View {
    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var injectedDiscovery: NodeDiscoveryCoordinator?
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var discovery: NodeDiscoveryCoordinator { injectedDiscovery ?? .shared }

    @State private var idleExpanded = false
    @State private var archivedIDs: Set<String> = SessionArchiveStore.archivedIDs()

    init(coordinator: NavigationCoordinator) {
        self.coordinator = coordinator
    }

    var body: some View {
        let topology = store.topology
        let projection = WorkHomeEngine.build(
            topology: topology,
            isRemote: store.isRemote,
            macName: store.macName,
            botSnapshot: BotMonitor.shared.snapshot,
            localBots: store.snapshot.bots,
            localMessages: store.snapshot.messages,
            archivedSessionIDs: archivedIDs
        )

        VStack(spacing: 0) {
            EloTopNavBar(showBorder: false) {
                EloNavIconButton(
                    icon: .menu,
                    size: 19,
                    lineWidth: 1.9,
                    accessibilityLabel: "打开侧边栏",
                    accessibilityIdentifier: "workHome.menu"
                ) {
                    coordinator.openDrawer()
                }
            } center: {
                EloNavTitle(title: "Work")
            } trailing: {
                EloNavIconButton(
                    icon: .plus,
                    size: 18,
                    lineWidth: 2.0,
                    accessibilityLabel: "新建 Work",
                    accessibilityIdentifier: "workHome.newWork"
                ) {
                    coordinator.openNewWork()
                }
            }

            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 0) {
                    if let notice = discovery.autoSwitchedNotice {
                        autoSwitchedBanner(notice)
                            .padding(.bottom, 12)
                    }

                    if store.isRemote, let connectionError = store.connectionError {
                        connectionWarningBanner(errorText: connectionError)
                            .padding(.bottom, 16)
                    }

                    Text("进行中 · \(projection.active.count)")
                        .font(EloTypography.sectionKicker)
                        .tracking(-0.1)
                        .foregroundStyle(palette.secondary)
                        .padding(.bottom, 8)
                        .accessibilityAddTraits(.isHeader)

                    if projection.active.isEmpty {
                        emptyActiveState
                    } else {
                        LazyVStack(spacing: 0) {
                            ForEach(Array(projection.active.enumerated()), id: \.element.id) { index, item in
                                if index > 0 {
                                    Rectangle()
                                        .fill(palette.subtleLine)
                                        .frame(height: 0.5)
                                }
                                activeRow(item, topology: topology)
                            }
                        }
                    }

                    Rectangle()
                        .fill(palette.subtleLine)
                        .frame(height: 0.5)
                        .padding(.vertical, 16)

                    idleToggleRow(count: projection.idle.count)

                    if idleExpanded {
                        idleSection(projection.idle, topology: topology)
                            .padding(.top, 4)
                    }
                }
                .padding(.horizontal, 22)
                .padding(.top, 16)
                .padding(.bottom, 28)
            }
            .scrollIndicators(.hidden)
            .refreshable {
                await store.refreshRemote()
                await BotMonitor.shared.poll(store)
                archivedIDs = SessionArchiveStore.archivedIDs()
            }
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onAppear {
            archivedIDs = SessionArchiveStore.archivedIDs()
        }
    }

    // MARK: - Subviews

    private func autoSwitchedBanner(_ notice: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 9) {
                EloLineIcon(kind: .branch, size: 14, lineWidth: 1.8)
                    .foregroundStyle(palette.ink)
                    .padding(.top, 2)
                Text(notice)
                    .font(.system(size: 12.5, weight: .regular))
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    discovery.dismissAutoSwitchedNotice()
                } label: {
                    EloLineIcon(kind: .close, size: 12, lineWidth: 2.0)
                        .foregroundStyle(palette.secondary)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
            }

            if let macNode = discovery.catalog?.macNode, !discovery.isNodeActive(macNode, in: store) {
                HStack {
                    Spacer(minLength: 0)
                    Button {
                        Task { _ = await discovery.switchToNode(macNode, store: store, verifyFirst: true) }
                    } label: {
                        HStack(spacing: 4) {
                            if discovery.switchingNodeID == macNode.id {
                                ProgressView().controlSize(.mini)
                            }
                            Text(lang.t("Try Mac", zh: "切回 Mac"))
                                .font(.system(size: 12, weight: .semibold))
                        }
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 11)
                        .frame(height: 26)
                        .background(palette.fill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(discovery.switchingNodeID != nil)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.bgSoft, in: shape)
        .overlay(shape.strokeBorder(palette.subtleLine, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workHome.autoSwitchedBanner")
    }

    private func connectionWarningBanner(errorText: String) -> some View {
        let diagnosis = store.localizedConnectionDiagnosis(in: lang)
        let headline = diagnosis?.cause ?? "与 \(store.macName) 断开连接"
        let detail = diagnosis?.check ?? errorText
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let relayCandidate = !store.isUplink ? discovery.onlineCoreReadyUplinkNodes.first : nil

        return VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 10) {
                Button {
                    coordinator.openFullSettings(initialRoute: .connection)
                } label: {
                    HStack(alignment: .top, spacing: 9) {
                        EloStatusDot(tone: .waiting, size: 7.5)
                            .padding(.top, 5)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(headline)
                                .font(.system(size: 13, weight: .medium))
                                .tracking(-0.15)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                            Text(detail)
                                .font(.system(size: 11.5, weight: .regular))
                                .foregroundStyle(palette.secondary)
                                .lineLimit(2)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Button {
                    Task {
                        await store.refreshRemote()
                        await BotMonitor.shared.poll(store)
                    }
                } label: {
                    Text(lang.t("Retry", zh: "重试"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 10)
                        .frame(height: 26)
                        .background(palette.fill, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("workHome.connectionRetry")
            }

            if let onlineNode = relayCandidate {
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    Button {
                        coordinator.openFullSettings(initialRoute: .connection)
                    } label: {
                        Text(lang.t("Settings", zh: "连接设置"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(palette.secondary)
                            .padding(.horizontal, 10)
                            .frame(height: 26)
                            .background(palette.fill, in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Button {
                        Task { _ = await discovery.switchToNode(onlineNode, store: store, verifyFirst: true) }
                    } label: {
                        HStack(spacing: 4) {
                            if discovery.switchingNodeID == onlineNode.id {
                                ProgressView().controlSize(.mini).tint(palette.invertedFg)
                            }
                            Text(lang.t("Relay: \(onlineNode.name)", zh: "经中继直连：\(onlineNode.name)"))
                                .font(.system(size: 12, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(palette.invertedFg)
                        .padding(.horizontal, 11)
                        .frame(height: 26)
                        .background(palette.invertedBg, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(discovery.switchingNodeID != nil)
                    .accessibilityIdentifier("workHome.connectRelay")
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(palette.bgSoft, in: shape)
        .overlay(shape.strokeBorder(palette.subtleLine, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workHome.connectionBanner")
    }

    private var emptyActiveState: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("当前没有进行中的任务")
                .font(.system(size: 14.5, weight: .regular))
                .tracking(-0.15)
                .foregroundStyle(palette.secondary)

            Button {
                Haptics.tap()
                coordinator.openNewWork()
            } label: {
                HStack(spacing: 5) {
                    EloLineIcon(kind: .plus, size: 13, lineWidth: 2.0)
                    Text("新建 Work")
                        .font(.system(size: 13, weight: .medium))
                        .tracking(-0.15)
                }
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 13)
                .frame(height: 32)
                .background(palette.fill, in: Capsule())
            }
            .buttonStyle(WorkHomePressOpacityStyle())
            .accessibilityIdentifier("workHome.emptyNewWork")
        }
        .padding(.vertical, 20)
    }

    private func activeRow(_ item: MinimalWorkHomeItem, topology: WorkspaceTopology) -> some View {
        Button {
            openItem(item, topology: topology)
        } label: {
            HStack(alignment: .top, spacing: 12) {
                EloStatusDot(status: item.status, size: 7.5)
                    .padding(.top, 6)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(item.title)
                            .font(.system(size: 15, weight: .semibold))
                            .tracking(-0.25)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        Text(item.status.label)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(item.status == .waiting ? palette.dotWait : palette.secondary)
                            .fixedSize()
                    }

                    HStack(alignment: .center, spacing: 8) {
                        Text(item.metaMonoText)
                            .font(EloTypography.monoMeta)
                            .foregroundStyle(palette.muted)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        if !item.timeText.isEmpty {
                            Text(item.timeText)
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
        .buttonStyle(WorkHomePressOpacityStyle())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("workHome.row.\(item.id)")
    }

    private func idleToggleRow(count: Int) -> some View {
        Button {
            Haptics.select()
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.16)) {
                idleExpanded.toggle()
            }
        } label: {
            HStack(spacing: 8) {
                Text("已暂停 / 空闲 · \(count)")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.secondary)
                Spacer(minLength: 8)
                EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                    .foregroundStyle(palette.secondary)
                    .rotationEffect(.degrees(idleExpanded ? 90 : 0))
            }
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(idleExpanded ? "已展开" : "已收起")
        .accessibilityIdentifier("workHome.idleToggle")
    }

    @ViewBuilder
    private func idleSection(_ items: [MinimalWorkHomeItem], topology: WorkspaceTopology) -> some View {
        if items.isEmpty {
            Text("暂无已暂停或空闲任务")
                .font(.system(size: 13, weight: .regular))
                .foregroundStyle(palette.muted)
                .padding(.vertical, 10)
        } else {
            LazyVStack(spacing: 0) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    if index > 0 {
                        Rectangle()
                            .fill(palette.subtleLine)
                            .frame(height: 0.5)
                    }
                    idleRow(item, topology: topology)
                }
            }
        }
    }

    private func idleRow(_ item: MinimalWorkHomeItem, topology: WorkspaceTopology) -> some View {
        Button {
            openItem(item, topology: topology)
        } label: {
            HStack(alignment: .top, spacing: 12) {
                EloStatusDot(tone: .off, size: 7.5)
                    .padding(.top, 6)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(item.title)
                            .font(.system(size: 15, weight: .medium))
                            .tracking(-0.25)
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        if !item.timeText.isEmpty {
                            Text(item.timeText)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(palette.muted)
                                .fixedSize()
                        }
                    }

                    HStack(alignment: .center, spacing: 8) {
                        Text(item.metaMonoText)
                            .font(EloTypography.monoMeta)
                            .foregroundStyle(palette.muted)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        Text("空闲")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(palette.muted)
                            .fixedSize()
                    }
                }
            }
            .padding(.vertical, 14)
            .opacity(0.68)
            .contentShape(Rectangle())
        }
        .buttonStyle(WorkHomePressOpacityStyle())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("workHome.idleRow.\(item.id)")
    }

    // MARK: - Navigation

    private func openItem(_ item: MinimalWorkHomeItem, topology: WorkspaceTopology) {
        switch item.target {
        case .session(let id):
            if let resolved = topology.sessionsByID[id] {
                coordinator.openSession(resolved, topology: topology)
            } else {
                coordinator.openSessionDetail(id)
            }
        case .botConversation(let id):
            coordinator.openBotConversation(id)
        }
    }
}

private struct WorkHomePressOpacityStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.5 : 1.0)
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

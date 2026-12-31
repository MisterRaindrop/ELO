import SwiftUI
import MoshiCore

// MARK: - Minimalist Dual-World Sidebar Drawer

/// Signature slide-in Dual-World Minimalist Sidebar Drawer for ELO iOS.
///
/// Enforces every architectural redline from `HANDOVER-SPEC.md` (§2.1 & §5):
/// - Houses the ONLY `[ Chat | Work ]` world switcher in the entire app.
/// - Work sidebar strictly presents `搜索 / 主页 / 看板 / Bots`, hairline divider,
///   grouping settings popover, and collapsible Project/Host/Status folder tree
///   with host micro-badges and concise session summary titles (no `总预览` or trailing worktree icon).
/// - Chat sidebar is 100% isolated (`搜索 / 新对话`, `置顶`, `最近` — zero hosts, bots, or worktrees).
/// - Minimalist dual-anchor footer (`54pt`): far-left mechanical gear -> full-screen Settings,
///   far-right concentric dual quota ring -> lightweight Quota Sheet (no host status pill).
struct MinimalSidebarDrawerView<Content: View>: View {
    let coordinator: NavigationCoordinator
    let dailyChats: DailyChatStore
    let quotaModel: DualQuotaRingModel
    let cache: WorkProjectionCache
    let canOpenFromEdge: Bool
    var protectsListRowSwipes: Bool = false
    @ViewBuilder let content: Content

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var showPrefsPopover = false
    @State private var interactiveProgress: CGFloat?

    private var transition: Animation {
        reduceMotion ? .easeOut(duration: 0.14) : .spring(response: 0.28, dampingFraction: 0.90)
    }

    var body: some View {
        GeometryReader { geometry in
            let width = typeSize.isAccessibilitySize
                ? geometry.size.width * 0.94 : min(geometry.size.width * 0.84, 326)
            let open = coordinator.drawerOpen
            let progress = interactiveProgress ?? (open ? 1 : 0)
            ZStack(alignment: .leading) {
                content
                    .accessibilityHidden(open)
                if open || interactiveProgress != nil {
                    Color.black.opacity(0.28 * progress)
                        .ignoresSafeArea()
                        .onTapGesture { coordinator.closeDrawer() }
                        .allowsHitTesting(open)
                        .accessibilityHidden(true)
                        .transition(.opacity)
                }

                // Keep the scroll view mounted and its content independent of
                // progress. Only the shade and this simple panel move.
                MinimalSidebarDrawerPanel(
                    coordinator: coordinator, dailyChats: dailyChats, quotaModel: quotaModel,
                    cache: cache, showPrefsPopover: $showPrefsPopover
                )
                .frame(width: width)
                .frame(maxHeight: .infinity)
                .background {
                    palette.drawerBackground
                        .ignoresSafeArea(.container, edges: [.top, .leading, .bottom])
                        .shadow(color: Color.black.opacity((palette.dark ? 0.34 : 0.12) * progress),
                                radius: 12, x: 4)
                }
                .overlay(alignment: .trailing) {
                    Rectangle().fill(palette.subtleLine).frame(width: 0.5)
                        .ignoresSafeArea(.container, edges: [.top, .bottom])
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
                .offset(x: reduceMotion ? 0 : width * (progress - 1))
                .opacity(reduceMotion ? progress : 1)
                .allowsHitTesting(open)
                .accessibilityElement(children: open ? .contain : .ignore)
                .accessibilityAddTraits(open ? .isModal : [])
                .accessibilityAction(.escape) { coordinator.closeDrawer() }
                .accessibilityHidden(!open)
            }
            .animation(transition, value: open)
            .gesture(DrawerPan(open: open, canOpen: canOpenFromEdge, protectsListRowSwipes: protectsListRowSwipes, width: width) { progress in
                interactiveProgress = progress
            } finish: { target in
                withAnimation(transition) {
                    interactiveProgress = nil
                    if let target { coordinator.drawerOpen = target }
                }
            })
        }
        .onChange(of: coordinator.drawerOpen) { _, isOpen in
            interactiveProgress = nil
            if !isOpen { showPrefsPopover = false }
        }
        .onChange(of: canOpenFromEdge) { _, allowed in
            if !allowed && !coordinator.drawerOpen { interactiveProgress = nil }
        }
        .task(id: DrawerRefreshKey(isOpen: coordinator.drawerOpen, world: coordinator.world, topologyRevision: store.topologyRevision, connection: store.connectionGeneration)) {
            guard coordinator.drawerOpen else { return }
            await quotaModel.refreshIfNeeded(store: store)
            if coordinator.world == .chat, DailyChatStore.supported(store) {
                await dailyChats.refresh(store)
            } else if coordinator.world == .work,
                      let topology = await store.topology(for: store.topologyRevision) {
                await SessionTitleStore.shared.prefetch(sessions: topology.sessions, store: store)
            }
        }
    }

    private struct DrawerRefreshKey: Equatable {
        let isOpen: Bool
        let world: AppWorld
        let topologyRevision: UInt64
        let connection: UUID
    }
}

enum DrawerInteraction {
    static let openingEdgeWidth: CGFloat = 32

    static func accepts(
        open: Bool,
        root: Bool,
        startX: CGFloat,
        velocity: CGPoint,
        startsInProtectedRow: Bool = false
    ) -> Bool {
        if !open && startsInProtectedRow { return false }
        guard open || (root && startX >= 0 && startX < openingEdgeWidth) else { return false }
        let towardTarget = open ? -velocity.x : velocity.x
        return towardTarget > abs(velocity.y) * 1.4
    }

    static func progress(open: Bool, translation: CGFloat, width: CGFloat) -> CGFloat {
        min(1, max(0, (open ? 1 : 0) + translation / max(1, width)))
    }

    static func target(open: Bool, translation: CGFloat, velocity: CGFloat, width: CGFloat) -> Bool {
        let projected = translation + velocity * 0.16
        return progress(open: open, translation: projected, width: width) >= 0.5
    }
}

/// Negotiate with UIKit before recognition so horizontal code, tables,
/// swipeable list rows, and interactive back navigation keep their own pan gestures.
private struct DrawerPan: UIGestureRecognizerRepresentable {
    let open: Bool
    let canOpen: Bool
    let protectsListRowSwipes: Bool
    let width: CGFloat
    let update: (CGFloat) -> Void
    let finish: (Bool?) -> Void

    @MainActor final class Delegate: NSObject, UIGestureRecognizerDelegate {
        var open = false
        var canOpen = false
        var protectsListRowSwipes = false
        private var startX: CGFloat = 0
        private var startedInProtectedRow = false

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            startX = touch.location(in: gestureRecognizer.view).x
            startedInProtectedRow = false
            guard open || (canOpen && startX >= 0 && startX < DrawerInteraction.openingEdgeWidth) else { return false }
            var view = touch.view
            while let candidate = view {
                if !open && protectsListRowSwipes {
                    if candidate is UICollectionViewCell || candidate is UITableViewCell {
                        startedInProtectedRow = true
                        return false
                    }
                    if let collectionView = candidate as? UICollectionView,
                       collectionView.indexPathForItem(at: touch.location(in: collectionView)) != nil {
                        startedInProtectedRow = true
                        return false
                    }
                    if let tableView = candidate as? UITableView,
                       tableView.indexPathForRow(at: touch.location(in: tableView)) != nil {
                        startedInProtectedRow = true
                        return false
                    }
                }
                if let scroll = candidate as? UIScrollView, scroll.isScrollEnabled,
                   scroll.alwaysBounceHorizontal || scroll.contentSize.width > scroll.bounds.width + 1 {
                    return false
                }
                if candidate === gestureRecognizer.view { break }
                view = candidate.superview
            }
            return true
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            return DrawerInteraction.accepts(
                open: open,
                root: canOpen,
                startX: startX,
                velocity: pan.velocity(in: pan.view),
                startsInProtectedRow: startedInProtectedRow
            )
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRequireFailureOf other: UIGestureRecognizer) -> Bool {
            other is UIScreenEdgePanGestureRecognizer
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            other === (other.view as? UIScrollView)?.panGestureRecognizer
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Delegate { Delegate() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.maximumNumberOfTouches = 1
        pan.delegate = context.coordinator
        updateUIGestureRecognizer(pan, context: context)
        return pan
    }

    func updateUIGestureRecognizer(_ pan: UIPanGestureRecognizer, context: Context) {
        context.coordinator.open = open
        context.coordinator.canOpen = canOpen
        context.coordinator.protectsListRowSwipes = protectsListRowSwipes
        pan.isEnabled = open || canOpen
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        let translation = pan.translation(in: pan.view).x
        switch pan.state {
        case .began, .changed:
            update(DrawerInteraction.progress(open: open, translation: translation, width: width))
        case .ended:
            finish(DrawerInteraction.target(open: open, translation: translation,
                                            velocity: pan.velocity(in: pan.view).x, width: width))
        case .cancelled, .failed:
            finish(nil)
        default:
            break
        }
    }
}

// MARK: - Drawer Panel Content

private struct MinimalSidebarDrawerPanel: View {
    let coordinator: NavigationCoordinator
    let dailyChats: DailyChatStore
    let quotaModel: DualQuotaRingModel
    let cache: WorkProjectionCache
    private var prefs: SidebarPreferencesStore { cache.preferences }
    @Binding var showPrefsPopover: Bool

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    private var largeText: Bool { typeSize >= .xxLarge }
    @Namespace private var worldSegmentNamespace

    var body: some View {
        VStack(spacing: 0) {
            worldSegmentedControl
                .padding(.top, 8)
                .padding(.horizontal, 16)
                .padding(.bottom, 12)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    switch coordinator.world {
                    case .work:
                        workSidebarContent
                    case .chat:
                        chatSidebarContent
                    }
                }
                .padding(.top, 2)
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
            }
            .scrollIndicators(.hidden)

            dualAnchorFooter
        }
    }

    // MARK: Top [ Chat | Work ] Segmented Control

    private var worldSegmentedControl: some View {
        HStack(spacing: 0) {
            ForEach(AppWorld.allCases, id: \.self) { candidate in
                let isActive = coordinator.world == candidate
                Button {
                    MoshiHaptics.play(.selection)
                    showPrefsPopover = false
                    withAnimation(reduceMotion ? nil : .spring(response: 0.24, dampingFraction: 0.88)) {
                        coordinator.switchWorld(candidate, keepDrawer: true)
                    }
                } label: {
                    Text(candidate.title)
                        .font(.footnote.weight(isActive ? .semibold : .medium))
                        .tracking(-0.15)
                        .foregroundStyle(isActive ? palette.ink : palette.secondary)
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                        .background {
                            if isActive {
                                RoundedRectangle(cornerRadius: 8.5, style: .continuous)
                                    .fill(palette.background)
                                    .shadow(
                                        color: Color.black.opacity(palette.dark ? 0.28 : 0.08),
                                        radius: 4,
                                        x: 0,
                                        y: 1
                                    )
                                    .matchedGeometryEffect(
                                        id: "activeWorldSegment",
                                        in: worldSegmentNamespace
                                    )
                            }
                        }
                        .contentShape(RoundedRectangle(cornerRadius: 8.5, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(candidate.title)
                .accessibilityAddTraits(isActive ? .isSelected : [])
                .accessibilityIdentifier("drawer.world.\(candidate.rawValue)")
            }
        }
        .padding(3)
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(palette.fill)
        )
    }

    // MARK: Work Sidebar Content

    private var activeWorkSessionID: String? {
        guard coordinator.world == .work else { return nil }
        for route in coordinator.feedPath.reversed() {
            switch route {
            case .terminal(let sessionID, _, _, _):
                return sessionID
            case .sessionDetail(let sessionID):
                return sessionID
            default:
                continue
            }
        }
        return nil
    }

    @ViewBuilder
    private var workSidebarContent: some View {
        let drawer = cache.visibleDrawer(store)
        let groups = drawer?.groups ?? []
        let waitingCount = drawer?.waitingCount ?? 0
        let botCount = cache.visibleBotCount(store)
        let isHomeActive = coordinator.workRootPage == .home && coordinator.feedPath.isEmpty
        let isBoardActive = coordinator.workRootPage == .board && coordinator.feedPath.isEmpty
        let isBotsActive = coordinator.workRootPage == .bots && coordinator.botPath.isEmpty && coordinator.feedPath.isEmpty
        let currentSessionID = activeWorkSessionID

        // Row 1: 搜索
        drawerNavigationRow(
            title: "搜索",
            isActive: false,
            accessibilityID: "drawer.work.search"
        ) {
            EloLineIcon(kind: .search, size: 16, lineWidth: 1.9)
                .foregroundStyle(palette.secondary)
        } trailing: {
            EmptyView()
        } action: {
            coordinator.openFullSearch()
        }

        // Row 2: 主页
        drawerNavigationRow(
            title: "主页",
            isActive: isHomeActive,
            accessibilityID: "drawer.work.home"
        ) {
            EloLineIcon(kind: .home, size: 16, lineWidth: 1.8)
                .foregroundStyle(palette.secondary)
        } trailing: {
            EmptyView()
        } action: {
            coordinator.openWorkHome()
        }

        // Row 3: 看板
        drawerNavigationRow(
            title: "看板",
            isActive: isBoardActive,
            accessibilityID: "drawer.work.board"
        ) {
            EloLineIcon(kind: .board, size: 16, lineWidth: 1.8)
                .foregroundStyle(palette.secondary)
        } trailing: {
            HStack(spacing: 5) {
                if waitingCount > 0 {
                    Circle()
                        .fill(palette.dotWait)
                        .frame(width: 6, height: 6)
                        .accessibilityHidden(true)
                    Text("\(waitingCount)")
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(palette.muted)
                }
                EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                    .foregroundStyle(palette.muted)
            }
        } action: {
            coordinator.openWorkBoard()
        }

        // Row 4: Bots
        drawerNavigationRow(
            title: "Bots",
            isActive: isBotsActive,
            accessibilityID: "drawer.work.bots"
        ) {
            EloBotCompanionIcon(size: 17, lineWidth: 1.75)
                .foregroundStyle(palette.secondary)
        } trailing: {
            HStack(spacing: 4) {
                Text("\(botCount)")
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(palette.muted)
                EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                    .foregroundStyle(palette.muted)
            }
        } action: {
            coordinator.openBotsList()
        }

        hairlineDivider

        // Project / Host / Status Section Header Bar
        HStack(spacing: 8) {
            Text(prefs.hideIdle ? "\(prefs.groupBy.sectionTitle) · 仅活跃" : prefs.groupBy.sectionTitle)
                .font(.caption.weight(.semibold))
                .tracking(-0.1)
                .foregroundStyle(palette.muted)
                .lineLimit(largeText ? nil : 1)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: 4)
            if !store.federation.nodes.isEmpty {
                FederationStatusButton(coordinator: coordinator, compact: true)
            }

            Button {
                MoshiHaptics.play(.selection)
                showPrefsPopover.toggle()
            } label: {
                EloLineIcon(kind: .sliders, size: 14, lineWidth: 1.85)
                    .foregroundStyle(showPrefsPopover ? palette.ink : palette.secondary)
                    .frame(width: 26, height: 26)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(showPrefsPopover ? palette.fill : Color.clear)
                    )
                    .controlHitTarget()
            }
            .buttonStyle(.plain)
            .accessibilityLabel("分组与显示设置")
            .accessibilityIdentifier("drawer.work.prefsButton")
            .popover(isPresented: $showPrefsPopover, attachmentAnchor: .rect(.bounds), arrowEdge: .top) {
                let controls = SidebarGroupingPrefsPopover(
                    prefs: prefs,
                    groups: groups,
                    onDismiss: { showPrefsPopover = false }
                )
                Group {
                    if largeText {
                        ScrollView { controls.padding(.vertical) }
                    } else {
                        controls
                    }
                }
                .presentationCompactAdaptation(largeText ? .sheet : .popover)
                .presentationBackground(palette.popoverSurface)
            }
        }
        .padding(.top, 2)
        .padding(.bottom, 6)
        .padding(.leading, 10)
        .padding(.trailing, 8)

        if store.isFederated {
            ForEach(store.hosts.filter { host in
                host.uplinkHostID != nil && !groups.contains { $0.items.contains { $0.hostID == host.id } }
            }) { host in
                Button {
                    coordinator.closeDrawer()
                    coordinator.openFullSettings(initialRoute: .connection)
                } label: {
                    HStack(spacing: 8) {
                        EloLineIcon(kind: .server, size: 14)
                        Text(host.name).lineLimit(1)
                        Spacer()
                        EloStatusDot(tone: host.online ? .ok : .off, size: 6)
                    }
                    .foregroundStyle(palette.secondary).font(.footnote)
                    .frame(minHeight: 40).padding(.horizontal, 10)
                }
                .buttonStyle(.plain)
            }
        }

        // Collapsible Folder Tree
        if drawer == nil {
            ProgressView().padding()
        } else if groups.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text(prefs.hideIdle ? "暂无活跃会话" : "暂无项目会话")
                    .font(.footnote)
                    .foregroundStyle(palette.muted)

                if prefs.hideIdle {
                    Button {
                        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.16)) {
                            prefs.hideIdle = false
                        }
                    } label: {
                        Text("显示空闲会话")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 10)
        } else {
            ForEach(groups) { group in
                folderGroupView(group, currentSessionID: currentSessionID)
            }
        }
    }

    @ViewBuilder
    private func folderGroupView(
        _ group: SidebarGroupModel,
        currentSessionID: String?
    ) -> some View {
        let isCollapsed = prefs.isCollapsed(group.id)
        let layout = largeText ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(spacing: 8))

        Button {
            MoshiHaptics.play(.selection)
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.16)) {
                prefs.toggleCollapsed(group.id)
            }
        } label: {
            layout {
                HStack(spacing: 6) {
                    EloLineIcon(kind: .chevronRight, size: 10.5, lineWidth: 2.3)
                        .foregroundStyle(palette.muted)
                        .rotationEffect(.degrees(isCollapsed ? 0 : 90))
                        .animation(reduceMotion ? nil : .easeInOut(duration: 0.15), value: isCollapsed)

                    EloLineIcon(kind: prefs.groupBy == .host && group.hostKind == .ssh ? .server : isCollapsed ? .folderClosed : .folderOpen, size: 14, lineWidth: 1.8)
                        .foregroundStyle(palette.secondary)

                    Text(group.title)
                        .font(.footnote.weight(.semibold))
                        .tracking(-0.15)
                        .foregroundStyle(palette.ink)
                        .lineLimit(largeText ? nil : 1)

                    if isCollapsed && (group.hasWaiting || group.hasRunning) {
                        EloStatusDot(tone: group.hasWaiting ? .waiting : .running, size: 5.5, canPulse: coordinator.drawerOpen)
                            .padding(.leading, 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if let hostKind = group.hostKind {
                    hostMicroBadge(
                        kind: hostKind,
                        label: group.hostLabel,
                        showLabel: prefs.groupBy != .host
                    )
                } else {
                    Text("\(group.items.count)")
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(palette.muted)
                }
            }
            .padding(.vertical, 7.5)
            .padding(.horizontal, 8)
        }
        .buttonStyle(DrawerRowButtonStyle(isActive: false, cornerRadius: 9, fill: palette.fill))
        .padding(.top, 2)
        .accessibilityLabel(group.hostLabel.isEmpty || prefs.groupBy == .host ? group.title : "\(group.title)，\(group.hostLabel)")
        .accessibilityValue(isCollapsed ? "已收起" : "已展开")

        if !isCollapsed {
            ForEach(group.items) { item in
                sessionSubRow(item, isActive: currentSessionID == item.id)
            }
        }
    }

    private func hostMicroBadge(kind: WorkHostKind, label: String, showLabel: Bool) -> some View {
        let iconKind: EloLineIconKind = switch kind {
        case .local: .laptop
        case .cloud: .cloud
        case .ssh: .server
        }
        let resolvedText = kind == .local ? "本机" : (label.isEmpty ? kind.shortDefaultLabel : label)

        return HStack(spacing: 3.5) {
            EloLineIcon(kind: iconKind, size: 10.5, lineWidth: 2.0)
            if showLabel {
                Text(resolvedText)
                    .font(.caption2.weight(.medium))
                    .lineLimit(largeText ? nil : 1)
            }
        }
        .foregroundStyle(palette.muted)
        .frame(maxWidth: largeText ? .infinity : 92, alignment: largeText ? .leading : .trailing)
        .accessibilityLabel(resolvedText)
    }

    private func sessionSubRow(
        _ item: SidebarSessionRowItem,
        isActive: Bool
    ) -> some View {
        let connection = store.connectionGeneration
        return Button {
            MoshiHaptics.play(.selection)
            coordinator.openProjectedSession(item.id, hostID: item.hostID, connection: connection, store: store)
        } label: {
            HStack(spacing: 9) {
                EloStatusDot(column: item.column, size: 7.5, canPulse: coordinator.drawerOpen)

                Text(item.title)
                    .font(.subheadline.weight(isActive ? .semibold : .medium))
                    .tracking(-0.2)
                    .foregroundStyle(palette.ink)
                    .lineLimit(largeText ? nil : 1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 7.5)
            .padding(.bottom, 7.5)
            .padding(.leading, 26)
            .padding(.trailing, 10)
        }
        .buttonStyle(DrawerRowButtonStyle(isActive: isActive, cornerRadius: 9, fill: palette.fill))
        .accessibilityLabel("\(item.title)，\(item.column.statusLabel)")
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    // MARK: Chat Sidebar Content (Strictly Isolated)

    @ViewBuilder
    private var chatSidebarContent: some View {
        let partitioned = cache.chats
        let isNewChatActive = coordinator.world == .chat && coordinator.activeDailyChatID == nil

        // Row 1: 搜索
        drawerNavigationRow(
            title: "搜索",
            isActive: false,
            accessibilityID: "drawer.chat.search"
        ) {
            EloLineIcon(kind: .search, size: 16, lineWidth: 1.9)
                .foregroundStyle(palette.secondary)
        } trailing: {
            EmptyView()
        } action: {
            coordinator.openFullSearch()
        }

        // Row 2: 新对话
        drawerNavigationRow(
            title: "新对话",
            isActive: isNewChatActive,
            accessibilityID: "drawer.chat.newChat"
        ) {
            EloLineIcon(kind: .plus, size: 16, lineWidth: 2.0)
                .foregroundStyle(palette.secondary)
        } trailing: {
            EmptyView()
        } action: {
            coordinator.openDailyChat(nil)
        }

        hairlineDivider

        if let partitioned, partitioned.key == cache.chatsKey(store, dailyChats) {
            if partitioned.pinned.isEmpty && partitioned.recent.isEmpty { chatEmptyState }
            if !partitioned.pinned.isEmpty {
                chatSectionHeader("置顶")
                ForEach(partitioned.pinned) { chat in
                    dailyChatRow(chat)
                }
            }

            if !partitioned.recent.isEmpty {
                chatSectionHeader("最近")
                ForEach(partitioned.recent) { chat in
                    dailyChatRow(chat)
                }
            }
        } else {
            ProgressView().padding()
        }
    }

    private func chatSectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.caption.weight(.semibold))
            .tracking(-0.1)
            .foregroundStyle(palette.muted)
            .padding(.top, 10)
            .padding(.bottom, 4)
            .padding(.horizontal, 10)
            .accessibilityAddTraits(.isHeader)
    }

    private func dailyChatRow(_ chat: DailyChatSummary) -> some View {
        let isActive = coordinator.activeDailyChatID == chat.id
        let key = cache.chatsKey(store, dailyChats)
        return Button {
            guard key == cache.chatsKey(store, dailyChats) else { return }
            MoshiHaptics.play(.selection)
            coordinator.openDailyChat(chat.id)
        } label: {
            Text(chat.title)
                .font(.subheadline.weight(isActive ? .semibold : .medium))
                .tracking(EloTypography.sidebarItemTracking)
                .foregroundStyle(palette.ink)
                .lineLimit(largeText ? nil : 1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 9.5)
                .padding(.horizontal, 10)
        }
        .buttonStyle(DrawerRowButtonStyle(isActive: isActive, cornerRadius: 11, fill: palette.fill))
        .accessibilityLabel(chat.title)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    @ViewBuilder
    private var chatEmptyState: some View {
        if !DailyChatStore.supported(store) {
            Text("连接 Mac 后同步日常对话")
                .font(.footnote)
                .foregroundStyle(palette.muted)
                .padding(.horizontal, 10)
                .padding(.vertical, 12)
        } else if let error = dailyChats.error {
            VStack(alignment: .leading, spacing: 6) {
                Text(error).font(.footnote).foregroundStyle(palette.secondary)
                Button("重试") { Task { await dailyChats.refresh(store, force: true) } }
            }
            .padding(10)
        } else if !dailyChats.loaded {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.mini)
                    .tint(palette.muted)
                Text("同步对话中…")
                    .font(.footnote)
                    .foregroundStyle(palette.muted)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 12)
        } else {
            Text("暂无历史对话")
                .font(.footnote)
                .foregroundStyle(palette.muted)
                .padding(.horizontal, 10)
                .padding(.vertical, 12)
        }
    }

    // MARK: Minimalist Dual-Anchor Footer

    private var dualAnchorFooter: some View {
        HStack {
            // Far-left: Mechanical gear -> Full-Screen Settings (NEVER a half sheet)
            Button {
                MoshiHaptics.play(.selection)
                showPrefsPopover = false
                coordinator.openFullSettings()
            } label: {
                EloLineIcon(kind: .gear, size: 20, lineWidth: 1.75)
                    .foregroundStyle(palette.secondary)
            }
            .buttonStyle(DrawerCircleIconButtonStyle(fill: palette.fill, size: 36))
            .accessibilityLabel("设置")
            .accessibilityIdentifier("drawer.footer.settings")

            Spacer(minLength: 16)

            // Far-right: Concentric Dual Quota Ring -> Lightweight Quota Sheet
            Button {
                MoshiHaptics.play(.selection)
                showPrefsPopover = false
                coordinator.showQuotaSheet = true
            } label: {
                EloDualQuotaRingView(data: quotaModel.data, size: 24)
            }
            .buttonStyle(DrawerCircleIconButtonStyle(fill: palette.fill, size: 36))
            .accessibilityLabel("额度与配额")
            .accessibilityValue("Claude \(quotaModel.data.claudePercentText)，Codex \(quotaModel.data.codexPercentText)")
            .accessibilityIdentifier("drawer.footer.quota")
        }
        .padding(.horizontal, 16)
        .frame(height: 54)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(palette.subtleLine)
                .frame(height: 0.5)
                .accessibilityHidden(true)
        }
    }

    // MARK: Shared Row & Divider Primitives

    private var hairlineDivider: some View {
        Rectangle()
            .fill(palette.subtleLine)
            .frame(height: 0.5)
            .padding(.horizontal, 8)
            .padding(.vertical, 10)
            .accessibilityHidden(true)
    }

    private func drawerNavigationRow<Leading: View, Trailing: View>(
        title: String,
        isActive: Bool,
        accessibilityID: String,
        @ViewBuilder leading: () -> Leading,
        @ViewBuilder trailing: () -> Trailing,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            MoshiHaptics.play(.selection)
            showPrefsPopover = false
            action()
        } label: {
            HStack(spacing: 10) {
                HStack(spacing: 10) {
                    leading()
                        .frame(width: 18, alignment: .center)
                    Text(title)
                        .font(.subheadline.weight(isActive ? .semibold : .medium))
                        .tracking(EloTypography.sidebarItemTracking)
                        .foregroundStyle(palette.ink)
                        .lineLimit(largeText ? nil : 1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                trailing()
            }
            .padding(.vertical, 9.5)
            .padding(.horizontal, 10)
        }
        .buttonStyle(DrawerRowButtonStyle(isActive: isActive, cornerRadius: 11, fill: palette.fill))
        .accessibilityAddTraits(isActive ? .isSelected : [])
        .accessibilityIdentifier(accessibilityID)
    }
}

// MARK: - Sidebar Grouping & Display Preferences Popover

private struct SidebarGroupingPrefsPopover: View {
    let prefs: SidebarPreferencesStore
    let groups: [SidebarGroupModel]
    let onDismiss: () -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Environment(\.dynamicTypeSize) private var typeSize
    private var largeText: Bool { typeSize >= .xxLarge }

    private var allCollapsed: Bool {
        !groups.isEmpty && prefs.areAllCollapsed(in: groups)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            sectionHeading("分组方式")
            segmentedControl(
                options: SidebarGroupBy.allCases,
                selected: prefs.groupBy,
                label: \.label
            ) { next in
                MoshiHaptics.play(.selection)
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.16)) {
                    prefs.setGroupBy(next)
                }
            }

            popoverDivider

            sectionHeading("排序方式")
            segmentedControl(
                options: SidebarSortBy.allCases,
                selected: prefs.sortBy,
                label: \.label
            ) { next in
                MoshiHaptics.play(.selection)
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.16)) {
                    prefs.sortBy = next
                }
            }

            popoverDivider

            Button {
                MoshiHaptics.play(.selection)
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.16)) {
                    prefs.hideIdle.toggle()
                }
            } label: {
                HStack(spacing: 10) {
                    Text("隐藏空闲会话")
                        .font(.subheadline.weight(.medium))
                        .tracking(-0.15)
                        .foregroundStyle(palette.ink)
                    Spacer(minLength: 8)
                    if prefs.hideIdle {
                        EloLineIcon(kind: .check, size: 15, lineWidth: 2.3)
                            .foregroundStyle(palette.ink)
                    }
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(PopoverActionRowButtonStyle(fill: palette.fill))
            .accessibilityValue(prefs.hideIdle ? "已开启" : "已关闭")
            .accessibilityIdentifier("drawer.prefs.hideIdle")

            popoverDivider

            Button {
                MoshiHaptics.play(.selection)
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.16)) {
                    prefs.setAllCollapsed(!allCollapsed, in: groups)
                }
                onDismiss()
            } label: {
                HStack {
                    Text(allCollapsed ? "展开全部文件夹" : "折叠全部文件夹")
                        .font(.subheadline.weight(.medium))
                        .tracking(-0.15)
                        .foregroundStyle(groups.isEmpty ? palette.muted : palette.ink)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(PopoverActionRowButtonStyle(fill: palette.fill))
            .disabled(groups.isEmpty)
            .accessibilityIdentifier("drawer.prefs.toggleAllFolders")
        }
        .frame(width: 244)
    }

    private func sectionHeading(_ title: String) -> some View {
        Text(title)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(palette.secondary)
            .padding(.top, 10)
            .padding(.horizontal, 14)
            .padding(.bottom, 6)
    }

    private func segmentedControl<Option: Identifiable & Hashable>(
        options: [Option],
        selected: Option,
        label: KeyPath<Option, String>,
        onSelect: @escaping (Option) -> Void
    ) -> some View {
        let layout = largeText ? AnyLayout(VStackLayout(spacing: 2)) : AnyLayout(HStackLayout(spacing: 2))
        return layout {
            ForEach(options) { option in
                let isSelected = option == selected
                Button {
                    onSelect(option)
                } label: {
                    Text(option[keyPath: label])
                        .font(.caption.weight(isSelected ? .semibold : .medium))
                        .foregroundStyle(isSelected ? palette.ink : palette.secondary)
                        .lineLimit(largeText ? nil : 1)
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                        .background {
                            if isSelected {
                                RoundedRectangle(cornerRadius: 7.5, style: .continuous)
                                    .fill(palette.settingsCard)
                                    .shadow(
                                        color: Color.black.opacity(palette.dark ? 0.30 : 0.09),
                                        radius: 3,
                                        x: 0,
                                        y: 1
                                    )
                            }
                        }
                        .contentShape(RoundedRectangle(cornerRadius: 7.5, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
        .padding(2.5)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(palette.fill)
        )
        .padding(.horizontal, 12)
        .padding(.bottom, 11)
    }

    private var popoverDivider: some View {
        Rectangle()
            .fill(palette.subtleLine)
            .frame(height: 0.5)
            .accessibilityHidden(true)
    }
}

// MARK: - Lightweight Quota Detail Sheet

/// Compact `.height(230)` sheet opened from the sidebar footer's dual quota ring.
/// Displays Claude (outer ring) and Codex (inner ring) progress bars with an optional
/// link directly into full-screen Settings -> Usage & Accounts.
struct MinimalQuotaDetailSheet: View {
    let quotaModel: DualQuotaRingModel
    let coordinator: NavigationCoordinator
    var showFullUsageLink: Bool = true

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    private var largeText: Bool { typeSize >= .xxLarge }

    var body: some View {
        let data = quotaModel.data

        ScrollView {
            VStack(spacing: 0) {
                header

                VStack(spacing: 12) {
                    quotaBarRow(
                        title: data.claudeTitle,
                        percentText: data.claudePercentText,
                        fraction: data.claudeFraction,
                        subtitle: data.claudeSubtitle,
                        fillColor: palette.ink
                    )

                    quotaBarRow(
                        title: data.codexTitle,
                        percentText: data.codexPercentText,
                        fraction: data.codexFraction,
                        subtitle: data.codexSubtitle,
                        fillColor: palette.ink.opacity(0.68)
                    )
                }
                .padding(13)
                .background(
                    RoundedRectangle(cornerRadius: 15, style: .continuous)
                        .fill(palette.bgSoft)
                )
                .padding(.top, 10)

                if showFullUsageLink {
                    Button {
                        MoshiHaptics.play(.selection)
                        coordinator.showQuotaSheet = false
                        dismiss()
                        coordinator.openFullSettings(initialRoute: .usage)
                    } label: {
                        HStack(spacing: 4) {
                            Text("查看完整用量与账号")
                                .font(.footnote.weight(.medium))
                                .tracking(-0.15)
                            EloLineIcon(kind: .chevronRight, size: 12, lineWidth: 2.0)
                        }
                        .foregroundStyle(palette.secondary)
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 4)
                    .accessibilityIdentifier("quotaSheet.openFullUsage")
                }
            }
            .padding(.top, 14)
            .padding(.horizontal, 18)
            .padding(.bottom, 12)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollIndicators(.hidden)
        .presentationDetents(largeText ? [.large] : [.height(260), .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(28)
        .presentationBackground(palette.background)
        .task {
            await quotaModel.refreshIfNeeded(store: store)
        }
    }

    private var header: some View {
        HStack {
            Text("额度与配额")
                .font(.subheadline.weight(.semibold))
                .tracking(-0.2)
                .foregroundStyle(palette.ink)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: 8)

            Button {
                coordinator.showQuotaSheet = false
                dismiss()
            } label: {
                EloLineIcon(kind: .close, size: 15, lineWidth: 2.0)
                    .foregroundStyle(palette.ink)
            }
            .buttonStyle(DrawerCircleIconButtonStyle(fill: palette.fill, size: 28))
            .accessibilityLabel("关闭")
            .accessibilityIdentifier("quotaSheet.close")
        }
        .padding(.bottom, 10)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.subtleLine)
                .frame(height: 0.5)
                .accessibilityHidden(true)
        }
    }

    private func quotaBarRow(
        title: String,
        percentText: String,
        fraction: Double?,
        subtitle: String?,
        fillColor: Color
    ) -> some View {
        let clamped = CGFloat(max(0, min(1, fraction ?? 0)))

        let layout = largeText ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
        return VStack(alignment: .leading, spacing: 5) {
            layout {
                Text(title)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(largeText ? nil : 1)

                if !largeText { Spacer(minLength: 8) }

                Text(percentText)
                    .font(.system(.footnote, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(palette.secondary)
            }

            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(palette.fill2)
                    if clamped > 0.001 {
                        Capsule()
                            .fill(fillColor)
                            .frame(width: max(4, proxy.size.width * clamped))
                    }
                }
            }
            .frame(height: 4)
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.30), value: fraction)

            if let subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(palette.muted)
                    .lineLimit(largeText ? nil : 1)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Private Minimalist Button Styles

private struct DrawerRowButtonStyle: ButtonStyle {
    let isActive: Bool
    let cornerRadius: CGFloat
    let fill: Color

    func makeBody(configuration: Configuration) -> some View {
        let highlighted = isActive || configuration.isPressed
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        configuration.label
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .frame(minHeight: 44)
            .background(highlighted ? fill : Color.clear, in: shape)
            .contentShape(shape)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct DrawerCircleIconButtonStyle: ButtonStyle {
    let fill: Color
    let size: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(width: size, height: size)
            .background(
                Circle()
                    .fill(configuration.isPressed ? fill : Color.clear)
            )
            .contentShape(Circle())
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct PopoverActionRowButtonStyle: ButtonStyle {
    let fill: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? fill : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

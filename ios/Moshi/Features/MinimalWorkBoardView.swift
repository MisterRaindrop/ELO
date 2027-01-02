import SwiftUI
import MoshiCore

struct MinimalWorkBoardView: View {
    private struct ScopeKey: Equatable {
        let isRemote: Bool
        let pairingKey: String
    }

    let coordinator: NavigationCoordinator

    @Environment(WorkspaceStore.self) private var store
    @Environment(WorkProjectionCache.self) private var cache
    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize

    @State private var showPicker = false
    @State private var showColumnEditor = false
    @State private var editingColumn: WorkBoardColumn?
    @State private var columnTitle = ""

    private var boardStore: WorkBoardStore { cache.boardStore }
    private var activeColumn: WorkBoardColumn {
        boardStore.columns.first { $0.id == coordinator.boardColumnID } ?? boardStore.state.defaultColumn
    }

    var body: some View {
        let scope = ScopeKey(isRemote: store.isRemote, pairingKey: store.workspaceCacheKey)
        VStack(spacing: 0) {
            navigationBar
            if boardStore.matchesScope(store) {
                boardContent
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: scope, initial: true) { _, _ in
            boardStore.syncScopeIfNeeded(store)
        }
    }

    private var boardContent: some View {
        let key = cache.boardRowsKey(store)
        let board = cache.visibleBoard(store)
        let column = activeColumn
        let visibleRows = board?.rowsByColumn[column.id] ?? []

        return VStack(spacing: 0) {
            columnPillsBar(board: board, selectedID: column.id)

            List {
                if let board {
                    if visibleRows.isEmpty {
                        emptyColumnRow(column, canAdd: !board.addableRows.isEmpty)
                    } else {
                        ForEach(visibleRows) { item in
                            sessionRow(item, connection: key.workspace.connection,
                                       showDivider: item.id != visibleRows.last?.id)
                        }
                    }
                } else {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .listRowSeparator(.hidden)
                        .listRowBackground(palette.background)
                }
            }
            .workInboxListStyle(background: palette.background)
            .modifier(WorkInboxLoader(cache: cache))
        }
        .task(id: key) { await cache.prepareBoard(key, store: store) }
        .sheet(isPresented: $showPicker) {
            BoardSessionPickerSheet(cache: cache, column: column, connection: key.workspace.connection)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .tint(palette.link)
        }
        .alert(editingColumn == nil ? "新增看板栏" : "重命名", isPresented: $showColumnEditor) {
            TextField("栏名称", text: $columnTitle)
            Button("取消", role: .cancel) {}
            Button(editingColumn == nil ? "新增" : "保存") {
                if let editingColumn {
                    boardStore.renameColumn(id: editingColumn.id, title: columnTitle)
                } else if let added = boardStore.addColumn(title: columnTitle) {
                    coordinator.boardColumnID = added.id
                }
            }
            .disabled(!boardStore.canUseTitle(columnTitle, excluding: editingColumn?.id))
        }
    }

    private var navigationBar: some View {
        EloTopNavBar(showBorder: false) {
            EloNavIconButton(
                icon: .menu, size: 19, lineWidth: 1.9,
                accessibilityLabel: "打开侧边栏", accessibilityIdentifier: "workBoard.menu"
            ) {
                coordinator.openDrawer()
            }
        } center: {
            EloNavTitle(title: "看板")
        } trailing: {
            Menu {
                Button("添加已有会话", systemImage: "plus.rectangle.on.rectangle") { showPicker = true }
                Button("新建会话", systemImage: "plus.bubble") {
                    coordinator.openNewWork(targetBoardColumnID: activeColumn.id)
                }
                Divider()
                Button("新增看板栏", systemImage: "rectangle.stack.badge.plus") { editColumn(nil) }
                    .disabled(boardStore.columns.count >= WorkBoardColumn.maxColumns)
            } label: {
                EloLineIcon(kind: .plus, size: 18, lineWidth: 2.0)
                    .foregroundStyle(palette.ink)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!boardStore.matchesScope(store))
            .accessibilityLabel("添加")
            .accessibilityIdentifier("workBoard.addMenu")
        }
    }

    private func editColumn(_ column: WorkBoardColumn?) {
        editingColumn = column
        columnTitle = column?.title ?? ""
        showColumnEditor = true
    }

    private func columnPillsBar(board: WorkBoardProjection?, selectedID: String) -> some View {
        let columns = boardStore.columns
        return ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    ForEach(Array(columns.enumerated()), id: \.element.id) { index, column in
                        let rows = board?.rowsByColumn[column.id] ?? []
                        columnPill(column, count: rows.count, selected: column.id == selectedID)
                            .id(column.id)
                            .contextMenu {
                                Button("重命名", systemImage: "pencil") { editColumn(column) }
                                if index > 0 {
                                    Button("向左移动", systemImage: "arrow.left") {
                                        boardStore.moveColumn(id: column.id, direction: -1)
                                    }
                                }
                                if index < columns.count - 1 {
                                    Button("向右移动", systemImage: "arrow.right") {
                                        boardStore.moveColumn(id: column.id, direction: 1)
                                    }
                                }
                                Divider()
                                if !rows.isEmpty {
                                    Button("清空此列", systemImage: "archivebox", role: .destructive) {
                                        boardStore.clearColumn(column.id, visibleSessionIDs: Set(rows.compactMap(\.sessionID)))
                                    }
                                }
                                Button("删除列", systemImage: "trash", role: .destructive) {
                                    boardStore.removeColumn(id: column.id)
                                }
                                .disabled(columns.count <= 1)
                            }
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 10)
                .padding(.bottom, 8)
            }
            .scrollIndicators(.hidden)
            .onChange(of: selectedID, initial: true) { _, id in
                coordinator.boardColumnID = id
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) {
                    proxy.scrollTo(id, anchor: .center)
                }
            }
        }
    }

    private func columnPill(_ column: WorkBoardColumn, count: Int, selected: Bool) -> some View {
        Button {
            Haptics.select()
            coordinator.boardColumnID = column.id
        } label: {
            HStack(spacing: 5) {
                Text(column.title)
                    .font(.footnote.weight(.semibold))
                    .tracking(-0.1)
                Text("\(count)")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .opacity(0.72)
            }
            .foregroundStyle(selected ? palette.invertedFg : palette.secondary)
            .fixedSize()
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background(selected ? palette.invertedBg : palette.fill, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(column.title)
        .accessibilityValue("\(count) 条会话")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("workBoard.pill.\(column.id)")
    }

    private func sessionRow(_ item: WorkInboxRowItem, connection: UUID, showDivider: Bool) -> some View {
        WorkInboxCompactRow(item: item, dimmed: false, showBottomDivider: showDivider,
                            accessibilityIDPrefix: "workBoard.row") {
            item.activate(coordinator: coordinator, connection: connection, store: store)
        }
        .contextMenu {
            if let sid = item.sessionID {
                Menu("移动到列") {
                    ForEach(boardStore.columns) { column in
                        Button {
                            guard connection == store.connectionGeneration, boardStore.matchesScope(store) else { return }
                            boardStore.moveSession(sid, toColumn: column.id)
                        } label: {
                            if column.id == boardStore.resolvedColumnID(for: sid) {
                                Label(column.title, systemImage: "checkmark")
                            } else {
                                Text(column.title)
                            }
                        }
                    }
                }
                Button("归档（移出看板）", systemImage: "archivebox", role: .destructive) {
                    archive(sid, connection: connection)
                }
            }
        }
        // Keep swipe actions outside the context menu so iOS 18 can reveal them.
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            if let sid = item.sessionID {
                Button {
                    archive(sid, connection: connection)
                } label: {
                    Label("归档", systemImage: "archivebox")
                }
                .tint(palette.bad)
            }
        }
    }

    private func archive(_ sessionID: String, connection: UUID) {
        guard connection == store.connectionGeneration, boardStore.matchesScope(store) else { return }
        Haptics.select()
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) {
            boardStore.archiveFromBoard(sessionID)
        }
    }

    private func emptyColumnRow(_ column: WorkBoardColumn, canAdd: Bool) -> some View {
        let layout = typeSize >= .xxLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(spacing: 10))
        return VStack(alignment: .leading, spacing: 12) {
            Text("「\(column.title)」暂无会话")
                .font(.subheadline)
                .tracking(-0.15)
                .foregroundStyle(palette.muted)
            layout {
                if canAdd {
                    capsuleButton("添加已有会话") { showPicker = true }
                }
                capsuleButton("新建会话") {
                    coordinator.openNewWork(targetBoardColumnID: column.id)
                }
            }
        }
        .padding(.vertical, 10)
        .listRowInsets(EdgeInsets(top: 4, leading: 22, bottom: 8, trailing: 22))
        .listRowSeparator(.hidden)
        .listRowBackground(palette.background)
    }

    private func capsuleButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button {
            Haptics.tap()
            action()
        } label: {
            HStack(spacing: 5) {
                EloLineIcon(kind: .plus, size: 13, lineWidth: 2.0)
                Text(title).font(.subheadline.weight(.medium)).tracking(-0.15)
            }
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 13)
            .frame(minHeight: 44)
            .background(palette.fill, in: Capsule())
        }
        .buttonStyle(WorkHomePressOpacityStyle())
    }
}

private struct BoardSessionPickerSheet: View {
    let cache: WorkProjectionCache
    let column: WorkBoardColumn
    let connection: UUID
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    var body: some View {
        let board = cache.visibleBoard(store)
        let available = board?.addableRows ?? []
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let rows = needle.isEmpty ? available : available.filter { $0.matches(search: needle) }

        NavigationStack {
            List {
                ForEach(rows) { item in
                    Button {
                        add([item])
                    } label: {
                        HStack(spacing: 12) {
                            WorkHomeRowLabel(item: item, dimmed: false).equatable()
                            EloLineIcon(kind: .plus, size: 15, lineWidth: 1.8)
                                .foregroundStyle(palette.muted)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(WorkHomePressOpacityStyle())
                    .accessibilityIdentifier("workBoard.picker.\(item.id)")
                    .overlay(alignment: .bottom) {
                        if item.id != rows.last?.id {
                            Rectangle().fill(palette.subtleLine).frame(height: 0.5)
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 22))
                    .listRowSeparator(.hidden)
                    .listRowBackground(palette.background)
                }
            }
            .workInboxListStyle(background: palette.background)
            .scrollDismissesKeyboard(.interactively)
            .overlay {
                if board == nil {
                    ProgressView()
                } else if available.isEmpty {
                    ContentUnavailableView("全部会话已在看板中", systemImage: "checkmark.circle")
                } else if rows.isEmpty {
                    ContentUnavailableView("没有匹配的会话", systemImage: "magnifyingglass")
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always),
                        prompt: "搜索会话、项目、主机或状态")
            .navigationTitle("添加已有会话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("完成") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("全部加入") {
                        add(rows)
                        dismiss()
                    }
                    .disabled(rows.isEmpty)
                }
            }
        }
    }

    private func add(_ rows: [WorkInboxRowItem]) {
        guard connection == store.connectionGeneration, cache.boardStore.matchesScope(store) else { return }
        Haptics.select()
        cache.boardStore.addSessions(rows.compactMap(\.sessionID), toColumn: column.id)
    }
}

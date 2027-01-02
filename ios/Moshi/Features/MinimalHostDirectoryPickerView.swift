import SwiftUI
import MoshiCore

/// One path field for browsing, pasting and searching on the selected host.
/// Cloud environments keep their repository picker.
struct MinimalHostDirectoryPickerView: View {
    let env: WorkEnvSelection
    let onSelect: (WorkDirSelection) -> Void
    let onBack: () -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var browser: HostDirectoryBrowserModel
    @FocusState private var pathFocused: Bool
    @State private var navigationTask: Task<Void, Never>?
    @State private var listPosition = ScrollPosition(edge: .top)

    init(
        env: WorkEnvSelection,
        initialPath: String,
        onSelect: @escaping (WorkDirSelection) -> Void,
        onBack: @escaping () -> Void
    ) {
        self.env = env
        self.onSelect = onSelect
        self.onBack = onBack
        self._browser = State(initialValue: HostDirectoryBrowserModel(env: env, initialPath: initialPath))
    }

    // MARK: Body

    var body: some View {
        VStack(spacing: 0) {
            if browser.isCloud {
                cloudTopBar
                cloudRepoList
            } else {
                explorerTopBar
                pathBar
                explorerList
                    .task(id: browser.completionParent) {
                        await browser.loadCompletions(store: store)
                    }
            }
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task(id: store.connectionGeneration) {
            navigationTask?.cancel()
            await browser.load(path: browser.currentPath, store: store)
        }
        .onDisappear { navigationTask?.cancel() }
    }

    // MARK: Shared Top Bar Back Button

    private var backButton: some View {
        Button {
            Haptics.tap()
            onBack()
        } label: {
            HStack(spacing: 2) {
                EloLineIcon(kind: .back, size: 18, lineWidth: 2.1)
                Text("返回")
                    .font(.system(size: 14.5, weight: .medium))
                    .tracking(-0.2)
            }
            .foregroundStyle(palette.ink)
            .padding(.leading, 2)
            .padding(.trailing, 6)
            .frame(height: 36)
            .contentShape(Rectangle())
        }
        .buttonStyle(DirBackPressButtonStyle())
        .accessibilityLabel("返回")
        .accessibilityIdentifier("dirPicker.back")
    }

    // MARK: Cloud Mode

    private var cloudTopBar: some View {
        EloTopNavBar(showBorder: true) {
            backButton
        } center: {
            VStack(spacing: 1) {
                Text("选择云端仓库")
                    .font(.system(size: 15, weight: .semibold))
                    .tracking(EloTypography.navTitleTracking)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text(env.label)
                    .font(EloTypography.navSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
            }
            .multilineTextAlignment(.center)
        }
    }

    private var cloudRepoList: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                Text("可用仓库")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.muted)
                    .padding(.horizontal, 20)
                    .padding(.top, 12)
                    .padding(.bottom, 6)

                if browser.cloudRepos.isEmpty {
                    VStack(spacing: 8) {
                        EloLineIcon(kind: .cloud, size: 22, lineWidth: 1.6)
                            .foregroundStyle(palette.muted)
                        Text("暂无可用云端仓库")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(palette.secondary)
                        Text("在 Mac 上关联 Git 仓库后会自动同步到这里。")
                            .font(.system(size: 12.5))
                            .foregroundStyle(palette.muted)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 24)
                    .padding(.vertical, 52)
                } else {
                    ForEach(Array(browser.cloudRepos.enumerated()), id: \.element.id) { index, repo in
                        Button {
                            Haptics.select()
                            onSelect(browser.confirmBookmark(repo))
                        } label: {
                            HStack(alignment: .top, spacing: 12) {
                                EloLineIcon(kind: .folder, size: 16, lineWidth: 1.75)
                                    .foregroundStyle(palette.secondary)
                                    .frame(width: 18, height: 20)
                                    .padding(.top, 1)

                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                                        Text(repo.label)
                                            .font(.system(size: 14.5, weight: .medium))
                                            .tracking(-0.2)
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)

                                        Spacer(minLength: 8)

                                        Text(repo.branch ?? "main")
                                            .font(.system(size: 12, weight: .regular))
                                            .foregroundStyle(palette.muted)
                                            .lineLimit(1)
                                    }

                                    Text(repo.path)
                                        .font(EloTypography.monoMeta)
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                            }
                            .padding(.horizontal, 20)
                            .padding(.vertical, 13)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(DirListRowButtonStyle(highlight: palette.bgSoft))
                        .accessibilityIdentifier("dirPicker.cloud.\(repo.id)")

                        if index < browser.cloudRepos.count - 1 {
                            rowHairline(leading: 50)
                        }
                    }
                }
            }
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
    }

    // MARK: Local / SSH Explorer Mode

    private var explorerTopBar: some View {
        EloTopNavBar(showBorder: false) {
            backButton
        } center: {
            VStack(spacing: 1) {
                Text("选择目录")
                    .font(.system(size: 15, weight: .semibold))
                    .tracking(EloTypography.navTitleTracking)
                    .foregroundStyle(palette.ink)
                Text(subtitle)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(palette.secondary)
            }
            .lineLimit(1)
            .multilineTextAlignment(.center)
        } trailing: {
            if browser.inputMode == .bookmarks {
                Button("取消", action: cancelEditing)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(palette.secondary)
                    .padding(.horizontal, 4)
                    .buttonStyle(DirBackPressButtonStyle())
                    .accessibilityIdentifier("dirPicker.cancel")
            } else {
                let browsing = browser.inputMode == .browse
                Button {
                    if browsing {
                        guard browser.canConfirm(in: store) else { return }
                        Haptics.select()
                        onSelect(browser.confirmCurrentDirectory())
                    } else {
                        navigate()
                    }
                } label: {
                    Text(browsing ? "选用" : "前往")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(palette.invertedFg)
                        .padding(.horizontal, 13)
                        .frame(height: 30)
                        .background(palette.invertedBg, in: Capsule())
                }
                .buttonStyle(DirConfirmButtonStyle())
                .disabled(browsing && !browser.canConfirm(in: store))
                .accessibilityIdentifier(browsing ? "dirPicker.confirm" : "dirPicker.go")
            }
        }
    }

    private var subtitle: String {
        guard browser.currentIsGit else { return env.label }
        let branch = browser.currentGitBranch?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return "\(env.label) · \(branch.isEmpty ? "git" : branch)"
    }

    private var pathBar: some View {
        @Bindable var browser = browser
        let shape = RoundedRectangle(cornerRadius: 11, style: .continuous)
        let border = pathFocused ? palette.ink.opacity(palette.dark ? 0.28 : 0.22) : palette.subtleLine
        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                TextField("输入路径或搜索目录…", text: $browser.pathInput)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13, design: .monospaced))
                    .tracking(-0.15)
                    .foregroundStyle(palette.ink)
                    .tint(palette.ink)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .submitLabel(.go)
                    .focused($pathFocused)
                    .onSubmit { navigate() }
                    .accessibilityIdentifier("dirPicker.pathInput")

                if browser.isLoading || browser.isCompleting {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(palette.secondary)
                        .accessibilityLabel("正在读取目录")
                        .accessibilityIdentifier("dirPicker.loading")
                }
                if !browser.pathInput.isEmpty {
                    Button {
                        navigationTask?.cancel()
                        browser.pathInput = ""
                        pathFocused = true
                    } label: {
                        EloLineIcon(kind: .close, size: 14, lineWidth: 2.1)
                            .foregroundStyle(palette.muted)
                            .frame(width: 24, height: 38)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(DirBackPressButtonStyle())
                    .accessibilityLabel("清空路径")
                    .accessibilityIdentifier("dirPicker.clear")
                }
            }
            .padding(.leading, 11)
            .padding(.trailing, 6)
            .frame(height: 38)
            .background(pathFocused ? palette.background : palette.bgSoft, in: shape)
            .overlay(shape.strokeBorder(browser.errorMessage == nil ? border : palette.bad.opacity(0.65), lineWidth: 1))
            .background(shape.inset(by: -3).fill(palette.ink.opacity(pathFocused ? 0.06 : 0)))
            .animation(.easeOut(duration: 0.15), value: pathFocused)

            if let message = browser.errorMessage {
                HStack(spacing: 5) {
                    Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
                    Text(message).lineLimit(1)
                }
                .font(.system(size: 12))
                .foregroundStyle(palette.bad)
                .padding(.horizontal, 2)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("dirPicker.error")
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, 10)
        .overlay(alignment: .bottom) { Rectangle().fill(palette.subtleLine).frame(height: 0.5) }
    }

    private var explorerList: some View {
        let mode = browser.inputMode
        let directories = browser.matchingDirectories
        let bookmarks = browser.matchingBookmarks(excluding: directories)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if mode == .browse, let parent = browser.parentPath {
                    Button { navigate(to: parent) } label: {
                        HStack(spacing: 12) {
                            EloLineIcon(kind: .arrowUp, size: 15, lineWidth: 1.9)
                                .frame(width: 18, height: 18)
                            Text("..")
                                .font(.system(size: 14.5, weight: .medium))
                            Spacer(minLength: 0)
                        }
                        .foregroundStyle(palette.secondary)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 12.5)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(DirListRowButtonStyle(highlight: palette.bgSoft))
                    .accessibilityLabel("返回上级目录")
                    .accessibilityIdentifier("dirPicker.parent")
                    if !directories.isEmpty { rowHairline(leading: 50) }
                }

                ForEach(directories) { directory in
                    directoryRow(name: directory.name, path: directory.path, branch: directory.gitBranch, query: mode.query)
                        .accessibilityIdentifier("dirPicker.dir.\(directory.name)")
                    if directory.id != directories.last?.id { rowHairline(leading: 50) }
                }

                if !directories.isEmpty && !bookmarks.isEmpty {
                    rowHairline(leading: 20).padding(.vertical, 6)
                }
                ForEach(bookmarks) { bookmark in
                    let root = bookmark.isRootShortcut
                    let rootTitle = env.kind == .local ? "主目录" : "根目录"
                    directoryRow(name: root ? rootTitle : bookmark.label, path: bookmark.path,
                                 branch: bookmark.branch, query: mode.query,
                                 subtitle: root ? bookmark.path : browser.displayPath(for: bookmark.path), root: root)
                        .accessibilityIdentifier("dirPicker.bookmark.\(bookmark.id)")
                    if bookmark.id != bookmarks.last?.id { rowHairline(leading: 50) }
                }

                if directories.isEmpty && bookmarks.isEmpty && browser.errorMessage == nil
                    && !browser.isLoading && !browser.isCompleting {
                    Text(emptyMessage(for: mode))
                        .font(.system(size: 13))
                        .foregroundStyle(palette.muted)
                        .lineSpacing(4)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 28)
                        .padding(.vertical, 56)
                }
            }
            .padding(.top, 4)
            .padding(.bottom, 28)
        }
        .scrollPosition($listPosition)
        .onChange(of: mode) { listPosition.scrollTo(edge: .top) }
        .onChange(of: browser.currentPath) { listPosition.scrollTo(edge: .top) }
        .scrollDismissesKeyboard(.interactively)
        .scrollIndicators(.hidden)
    }

    private func directoryRow(name: String, path: String, branch: String?, query: String,
                              subtitle: String? = nil, root: Bool = false) -> some View {
        Button { navigate(to: path) } label: {
            HStack(spacing: 12) {
                EloLineIcon(kind: root ? .home : .folder, size: root ? 15 : 16, lineWidth: 1.75)
                    .foregroundStyle(palette.secondary)
                    .frame(width: 18, height: 18)
                VStack(alignment: .leading, spacing: 2) {
                    Text(highlighted(name, query: query))
                        .font(.system(size: 14.5, weight: .medium))
                        .tracking(-0.2)
                        .foregroundStyle(palette.ink)
                    if let subtitle {
                        Text(highlighted(subtitle, query: query, mono: true))
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(palette.muted)
                            .truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 6) {
                    if let branch, !branch.isEmpty {
                        Text(branch)
                            .font(.system(size: 11.5, design: .monospaced))
                            .truncationMode(.middle)
                    }
                    EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                }
                .foregroundStyle(palette.muted)
            }
            .lineLimit(1)
            .padding(.horizontal, 20)
            .padding(.vertical, 12.5)
            .contentShape(Rectangle())
        }
        .buttonStyle(DirListRowButtonStyle(highlight: palette.bgSoft))
    }

    private func highlighted(_ text: String, query: String, mono: Bool = false) -> AttributedString {
        var result = AttributedString(text)
        if !query.isEmpty, let range = result.range(of: query, options: .caseInsensitive) {
            result[range].swiftUI.font = .system(size: mono ? 11.5 : 14.5, weight: .bold, design: mono ? .monospaced : .default)
            result[range].swiftUI.foregroundColor = palette.ink
            result[range].swiftUI.backgroundColor = palette.ink.opacity(palette.dark ? 0.14 : 0.09)
        }
        return result
    }

    private func emptyMessage(for mode: HostDirectoryBrowserModel.InputMode) -> String {
        switch mode {
        case .browse: "该目录下没有子文件夹\n点击右上角「选用」即可使用当前目录"
        case .path: "未匹配到目录\n可修改路径或点击右上角「前往」校验"
        case .keyword(let query): "没有包含「\(query)」的目录"
        case .bookmarks: ""
        }
    }

    private func cancelEditing() {
        navigationTask?.cancel()
        browser.cancelEditing()
        pathFocused = false
    }

    private func navigate(to path: String? = nil) {
        if path == nil, browser.inputMode == .bookmarks {
            cancelEditing()
            return
        }
        Haptics.tap()
        navigationTask?.cancel()
        navigationTask = Task {
            let success = if let path {
                await browser.load(path: path, store: store)
            } else {
                await browser.submit(store: store)
            }
            if success && !Task.isCancelled { pathFocused = false }
        }
    }

    // MARK: Helpers

    private func rowHairline(leading: CGFloat) -> some View {
        Rectangle()
            .fill(palette.subtleLine)
            .frame(height: 0.5)
            .padding(.leading, leading)
            .padding(.trailing, 20)
    }
}

// MARK: - Private Button Styles

private struct DirBackPressButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.55 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct DirListRowButtonStyle: ButtonStyle {
    let highlight: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? highlight : Color.clear)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct DirConfirmButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1.0)
            .opacity(configuration.isPressed ? 0.85 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

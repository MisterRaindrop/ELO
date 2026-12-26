import SwiftUI
import MoshiCore

/// Finder / iOS Files style Host Directory Browser following `HANDOVER-SPEC.md` §2.6 & §5
/// and `docs/ios-ui-redesign/elo-ios-dual-world-minimal.html`.
///
/// Redline invariants:
/// - Strictly browses the `env` selected in chip #1 — NEVER shows a host-switching bar.
/// - Never uses a manual path "Go to" text box as the primary entry.
struct MinimalHostDirectoryPickerView: View {
    let env: WorkEnvSelection
    let initialPath: String
    let onSelect: (WorkDirSelection) -> Void
    let onBack: () -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var browser: HostDirectoryBrowserModel

    init(
        env: WorkEnvSelection,
        initialPath: String,
        onSelect: @escaping (WorkDirSelection) -> Void,
        onBack: @escaping () -> Void
    ) {
        self.env = env
        self.initialPath = initialPath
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
                bookmarksStrip
                breadcrumbBar
                explorerList
                footerBar
            }
        }
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task {
            browser.buildBookmarks(topology: store.topology)
            await browser.load(path: browser.currentPath, store: store)
        }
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
        EloTopNavBar(showBorder: true) {
            backButton
        } center: {
            VStack(spacing: 1) {
                Text("选择目录")
                    .font(.system(size: 15, weight: .semibold))
                    .tracking(EloTypography.navTitleTracking)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text(env.label)
                    .font(EloTypography.navSubtitleMono)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
            }
            .multilineTextAlignment(.center)
        }
    }

    private var bookmarksStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Text("快捷")
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(palette.muted)

                ForEach(browser.bookmarks) { bookmark in
                    let isActive = browser.currentPath == bookmark.path
                    Button {
                        Haptics.select()
                        Task {
                            await browser.load(path: bookmark.path, store: store)
                        }
                    } label: {
                        HStack(spacing: 4) {
                            if !bookmark.isRootShortcut {
                                EloLineIcon(kind: .folder, size: 10.5, lineWidth: 2.0)
                            }
                            Text(bookmark.label)
                                .font(.system(size: 11.5, weight: .medium))
                                .lineLimit(1)
                        }
                        .foregroundStyle(isActive ? palette.background : palette.ink)
                        .padding(.horizontal, 9)
                        .frame(height: 25)
                        .background(
                            Capsule().fill(isActive ? palette.ink : palette.fill)
                        )
                        .contentShape(Capsule())
                    }
                    .buttonStyle(DirChipPressButtonStyle())
                    .accessibilityIdentifier("dirPicker.bookmark.\(bookmark.id)")
                    .accessibilityAddTraits(isActive ? [.isSelected] : [])
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.subtleLine)
                .frame(height: 0.5)
        }
    }

    private var breadcrumbBar: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 3) {
                    let crumbs = browser.breadcrumbs
                    ForEach(Array(crumbs.enumerated()), id: \.element.id) { index, crumb in
                        let isCurrent = index == crumbs.count - 1

                        if index > 0 {
                            Text("›")
                                .font(EloTypography.monoMeta)
                                .foregroundStyle(palette.secondary.opacity(0.45))
                                .accessibilityHidden(true)
                        }

                        Button {
                            guard !isCurrent else { return }
                            Haptics.tap()
                            Task {
                                await browser.load(path: crumb.path, store: store)
                            }
                        } label: {
                            Text(crumb.label)
                                .font(.system(size: 11.5, weight: isCurrent ? .semibold : .regular, design: .monospaced))
                                .foregroundStyle(isCurrent ? palette.ink : palette.secondary)
                                .lineLimit(1)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 2)
                                .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                        }
                        .buttonStyle(DirCrumbButtonStyle(highlight: palette.fill))
                        .id(crumb.id)
                        .accessibilityIdentifier("dirPicker.crumb.\(crumb.id)")
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 7)
            }
            .onChange(of: browser.currentPath) { _, _ in
                if let lastID = browser.breadcrumbs.last?.id {
                    withAnimation(.easeOut(duration: 0.16)) {
                        proxy.scrollTo(lastID, anchor: .trailing)
                    }
                }
            }
        }
        .background(palette.bgSoft)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.subtleLine)
                .frame(height: 0.5)
        }
    }

    private var explorerList: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if browser.isLoading {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(palette.secondary)
                        Text("正在读取目录…")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(palette.muted)
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 10)
                    .accessibilityIdentifier("dirPicker.loading")
                }

                if let errorMessage = browser.errorMessage, !errorMessage.isEmpty {
                    HStack(spacing: 10) {
                        Text(errorMessage)
                            .font(.system(size: 12.5, weight: .regular))
                            .foregroundStyle(palette.bad)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        Button {
                            Haptics.tap()
                            Task {
                                await browser.load(path: browser.currentPath, store: store)
                            }
                        } label: {
                            Text("重试")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 10)
                                .frame(height: 26)
                                .background(palette.fill, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 20)
                    .padding(.vertical, 10)
                    .accessibilityIdentifier("dirPicker.error")
                }

                if browser.canGoUp {
                    Button {
                        Haptics.tap()
                        Task {
                            await browser.goParent(store: store)
                        }
                    } label: {
                        HStack(spacing: 12) {
                            EloLineIcon(kind: .folderUp, size: 15, lineWidth: 1.85)
                                .foregroundStyle(palette.secondary)
                                .frame(width: 18, height: 20)

                            Text(".. 返回上级目录")
                                .font(.system(size: 14.5, weight: .medium))
                                .tracking(-0.2)
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)

                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 20)
                        .padding(.vertical, 13)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(DirListRowButtonStyle(highlight: palette.bgSoft))
                    .accessibilityIdentifier("dirPicker.parent")

                    if !browser.directories.isEmpty {
                        rowHairline(leading: 50)
                    }
                }

                ForEach(Array(browser.directories.enumerated()), id: \.element.id) { index, dir in
                    Button {
                        Haptics.tap()
                        Task {
                            await browser.enterDirectory(dir, store: store)
                        }
                    } label: {
                        HStack(spacing: 12) {
                            EloLineIcon(kind: .folder, size: 16, lineWidth: 1.75)
                                .foregroundStyle(palette.secondary)
                                .frame(width: 18, height: 20)

                            Text(dir.name)
                                .font(.system(size: 14.5, weight: .medium))
                                .tracking(-0.2)
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                                .truncationMode(.middle)

                            Spacer(minLength: 8)

                            HStack(spacing: 6) {
                                if dir.isGit {
                                    Text(dir.gitBranch ?? "git")
                                        .font(EloTypography.monoMeta)
                                        .foregroundStyle(palette.muted)
                                        .lineLimit(1)
                                } else if let itemCount = dir.itemCount, itemCount > 0 {
                                    Text("\(itemCount) 项")
                                        .font(.system(size: 11.5, weight: .regular))
                                        .foregroundStyle(palette.muted)
                                }

                                EloLineIcon(kind: .chevronRight, size: 13, lineWidth: 2.1)
                                    .foregroundStyle(palette.muted)
                            }
                            .layoutPriority(1)
                        }
                        .padding(.horizontal, 20)
                        .padding(.vertical, 13)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(DirListRowButtonStyle(highlight: palette.bgSoft))
                    .accessibilityIdentifier("dirPicker.dir.\(dir.name)")

                    if index < browser.directories.count - 1 {
                        rowHairline(leading: 50)
                    }
                }

                if !browser.files.isEmpty {
                    Text("当前目录文件预览")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.muted)
                        .padding(.horizontal, 20)
                        .padding(.top, browser.directories.isEmpty && !browser.canGoUp ? 12 : 14)
                        .padding(.bottom, 4)

                    ForEach(Array(browser.files.enumerated()), id: \.element.id) { index, file in
                        HStack(spacing: 11) {
                            EloLineIcon(kind: .file, size: 14, lineWidth: 1.7)
                                .foregroundStyle(palette.muted)
                                .frame(width: 16, height: 18)

                            Text(file.name)
                                .font(.system(size: 12, weight: .regular, design: .monospaced))
                                .foregroundStyle(palette.muted)
                                .lineLimit(1)
                                .truncationMode(.middle)

                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 20)
                        .padding(.vertical, 9)
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("文件预览：\(file.name)")

                        if index < browser.files.count - 1 {
                            Rectangle()
                                .fill(palette.subtleLine.opacity(0.55))
                                .frame(height: 0.5)
                                .padding(.leading, 47)
                                .padding(.trailing, 20)
                        }
                    }
                }

                if !browser.isLoading && browser.errorMessage == nil && browser.directories.isEmpty && browser.files.isEmpty {
                    Text("该目录暂无子文件夹，可直接点击下方按钮选用。")
                        .font(.system(size: 13, weight: .regular))
                        .foregroundStyle(palette.muted)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 28)
                }
            }
            .padding(.top, 4)
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
    }

    // MARK: Fixed Footer Bar

    private var footerStatusLine: String {
        if browser.currentIsGit {
            let branchLabel: String
            if let branch = browser.currentGitBranch, !branch.isEmpty {
                branchLabel = branch
            } else {
                branchLabel = "git"
            }
            return "\(env.label) · Git (\(branchLabel))"
        }
        return "\(env.label) · 普通目录"
    }

    private var footerBar: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(footerStatusLine)
                    .font(.system(size: 11, weight: .regular))
                    .foregroundStyle(palette.muted)
                    .lineLimit(1)

                Text(browser.currentPath)
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                Haptics.select()
                onSelect(browser.confirmCurrentDirectory())
            } label: {
                Text("选用「\(browser.currentFolderName)」")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(palette.invertedFg)
                    .lineLimit(1)
                    .padding(.horizontal, 14)
                    .frame(height: 32)
                    .background(palette.invertedBg, in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(DirConfirmButtonStyle())
            .layoutPriority(1)
            .accessibilityIdentifier("dirPicker.confirm")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(palette.background)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(palette.subtleLine)
                .frame(height: 0.5)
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

private struct DirChipPressButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1.0)
            .opacity(configuration.isPressed ? 0.8 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

private struct DirCrumbButtonStyle: ButtonStyle {
    let highlight: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .fill(configuration.isPressed ? highlight : Color.clear)
            )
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

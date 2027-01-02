import Foundation
import MoshiCore
import Observation

/// These paths belong to the selected host. Never expand ~ on the phone.
enum DirectoryPathHelpers {
    static func breadcrumbs(for path: String) -> [MinimalDirBreadcrumb] {
        var result: [MinimalDirBreadcrumb] = []
        var prefix = path.hasPrefix("/") ? "/" : ""
        if prefix == "/" {
            result.append(.init(id: "/", label: "/", path: "/"))
        }
        for component in path.split(separator: "/") {
            let name = String(component)
            prefix = join(base: prefix, child: name)
            result.append(.init(id: prefix, label: name, path: prefix))
        }
        return result
    }

    static func parentPath(of path: String) -> String? {
        breadcrumbs(for: path).dropLast().last?.path
    }

    static func join(base: String, child: String) -> String {
        let name = child.drop(while: { $0 == "/" })
        guard !name.isEmpty else { return base }
        let separator = base.isEmpty || base.hasSuffix("/") ? "" : "/"
        return base + separator + name
    }

    static func folderName(of path: String) -> String {
        path.split(separator: "/").last.map(String.init) ?? (path.hasPrefix("/") ? "/" : path)
    }

    static func cleaned(_ input: String) -> String {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.count >= 2, let first = text.first, first == text.last, first == "\"" || first == "'" else {
            return text
        }
        return text.dropFirst().dropLast().trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func normalized(_ path: String, home: String? = nil) -> String {
        let relativeToHome = path == "~" || path.hasPrefix("~/")
        guard relativeToHome || path.hasPrefix("/") else { return path }
        var components: [Substring] = []
        for part in path.dropFirst().split(separator: "/") {
            switch part {
            case ".": continue
            case "..":
                if let last = components.last, last != ".." {
                    components.removeLast()
                } else if relativeToHome {
                    // Keep ascents above ~ until the host tells us its real home.
                    components.append(part)
                }
            default: components.append(part)
            }
        }
        let suffix = components.joined(separator: "/")
        if relativeToHome, components.first == "..", let home {
            return normalized(join(base: home, child: suffix))
        }
        return join(base: relativeToHome ? "~" : "/", child: suffix)
    }

    /// Split before normalizing so a trailing slash and a leading dot in the query survive.
    static func splitPath(_ input: String) -> (parentDir: String, query: String)? {
        let path = cleaned(input)
        if path == "~" { return ("~", "") }
        guard path.hasPrefix("/") || path.hasPrefix("~/"), let slash = path.lastIndex(of: "/") else { return nil }
        return (normalized(String(path[...slash])), String(path[path.index(after: slash)...]))
    }
}

@Observable @MainActor final class HostDirectoryBrowserModel {
    enum InputMode: Equatable {
        case bookmarks, browse
        case path(parent: String, query: String)
        case keyword(String)

        var query: String {
            switch self {
            case .bookmarks, .browse: ""
            case .path(_, let query), .keyword(let query): query
            }
        }
    }

    let env: WorkEnvSelection
    private(set) var currentPath: String
    private(set) var parentPathFromServer: String?
    private(set) var directories: [MinimalDirEntry] = []
    private(set) var files: [MinimalDirEntry] = []
    private(set) var bookmarks: [MinimalDirBookmark] = []
    private(set) var cloudRepos: [MinimalDirBookmark] = []
    private(set) var currentIsGit = false
    private(set) var currentGitBranch: String?
    private(set) var isLoading = false
    private(set) var isCompleting = false
    private(set) var errorMessage: String?

    private var draft: String?
    private var remoteHome: String?
    private var completion: (parent: String, entries: [MinimalDirEntry])?
    private var hasLoadedDirectory = false
    @ObservationIgnored private var connection: UUID?
    @ObservationIgnored private var probedHome = false
    @ObservationIgnored private var editRevision = 0
    @ObservationIgnored private var loadID = UUID()
    @ObservationIgnored private var completionID = UUID()

    init(env: WorkEnvSelection, initialPath: String?) {
        self.env = env
        let path = DirectoryPathHelpers.cleaned(initialPath ?? "")
        currentPath = path.isEmpty ? (env.kind == .local ? "~" : "/") : DirectoryPathHelpers.normalized(path)
    }

    var breadcrumbs: [MinimalDirBreadcrumb] { DirectoryPathHelpers.breadcrumbs(for: currentPath) }
    var canGoUp: Bool { parentPath != nil }
    var currentFolderName: String { DirectoryPathHelpers.folderName(of: currentPath) }
    var isCloud: Bool { env.kind == .cloud }

    var parentPath: String? {
        guard !isCloud, currentPath != "~", currentPath != "/" else { return nil }
        if !currentPath.hasPrefix("~/"), let parentPathFromServer { return parentPathFromServer }
        return DirectoryPathHelpers.parentPath(of: currentPath)
    }

    var currentDisplayPath: String { displayPath(for: currentPath) }

    func displayPath(for path: String) -> String {
        guard let home = remoteHome else { return path }
        if path == home { return "~" }
        let prefix = home == "/" ? "/" : home + "/"
        guard path.hasPrefix(prefix) else { return path }
        return "~/" + path.dropFirst(prefix.count)
    }

    /// A late home lookup can shorten the displayed path, but never replace an edit.
    var pathInput: String {
        get { draft ?? currentDisplayPath }
        set {
            draft = newValue
            editRevision += 1
            errorMessage = nil
        }
    }

    func cancelEditing() {
        draft = nil
        editRevision += 1
        errorMessage = nil
    }

    var inputMode: InputMode {
        let text = DirectoryPathHelpers.cleaned(pathInput)
        guard !text.isEmpty else { return .bookmarks }
        if (hasLoadedDirectory || isLoading || connection == nil), resolvedPath(text) == resolvedPath(currentPath) {
            return .browse
        }
        guard let parts = DirectoryPathHelpers.splitPath(text) else { return .keyword(text) }
        return .path(parent: parts.parentDir, query: parts.query)
    }

    func canConfirm(in store: WorkspaceStore) -> Bool {
        hasLoadedDirectory && connection == store.connectionGeneration && !isLoading && inputMode == .browse
    }

    var completionParent: String? {
        guard !isCloud, !isLoading, errorMessage == nil, case .path(let parent, _) = inputMode,
              !hasLoadedDirectory || resolvedPath(parent) != resolvedPath(currentPath) else { return nil }
        return parent
    }

    var matchingDirectories: [MinimalDirEntry] {
        let mode = inputMode
        let entries: [MinimalDirEntry]
        switch mode {
        case .bookmarks: return []
        case .browse, .keyword: entries = directories
        case .path(let parent, _):
            if hasLoadedDirectory && resolvedPath(parent) == resolvedPath(currentPath) {
                entries = directories
            } else if let completion, completion.parent == parent {
                entries = completion.entries
            } else {
                return []
            }
        }
        let query = mode.query
        let showHidden = query.hasPrefix(".")
        var prefix: [MinimalDirEntry] = []
        var other: [MinimalDirEntry] = []
        for entry in entries where showHidden || !entry.name.hasPrefix(".") {
            if query.isEmpty {
                prefix.append(entry)
            } else if let range = entry.name.range(of: query, options: .caseInsensitive) {
                if range.lowerBound == entry.name.startIndex { prefix.append(entry) }
                else { other.append(entry) }
            }
        }
        return prefix + other
    }

    func matchingBookmarks(excluding entries: [MinimalDirEntry]) -> [MinimalDirBookmark] {
        let mode = inputMode
        guard mode != .browse, mode == .bookmarks || bookmarks.count > 1 else { return [] }
        let query = mode.query
        let text = DirectoryPathHelpers.cleaned(pathInput)
        let pathQuery: String
        if case .path(let parent, _) = mode {
            let base = resolvedPath(parent)
            pathQuery = (base == "/" ? "/" : base + "/") + query
        } else {
            pathQuery = text
        }
        var seen = Set(entries.map { resolvedPath($0.path) })
        var prefix: [MinimalDirBookmark] = []
        var other: [MinimalDirBookmark] = []
        for bookmark in bookmarks {
            let path = resolvedPath(bookmark.path)
            let folder = DirectoryPathHelpers.folderName(of: path)
            if mode != .bookmarks {
                guard !bookmark.isRootShortcut, query.hasPrefix(".") || !folder.hasPrefix("."),
                      (!query.isEmpty && bookmark.label.localizedCaseInsensitiveContains(query))
                        || displayPath(for: bookmark.path).localizedCaseInsensitiveContains(text)
                        || path.localizedCaseInsensitiveContains(pathQuery) else { continue }
            }
            guard seen.insert(path).inserted else { continue }
            if query.isEmpty || bookmark.label.range(of: query, options: [.anchored, .caseInsensitive]) != nil
                || folder.range(of: query, options: [.anchored, .caseInsensitive]) != nil {
                prefix.append(bookmark)
            } else {
                other.append(bookmark)
            }
        }
        return prefix + other
    }

    func buildBookmarks(topology: WorkspaceTopology) {
        let local = env.kind == .local
        let root = local ? "~" : "/"
        let shortcut = MinimalDirBookmark(
            id: root, label: local ? "主目录 ~" : "根目录 /", path: root,
            isRootShortcut: true, isGit: false, branch: nil
        )
        let saved = Self.projectBookmarks(topology.projects(for: env.hostID))
        bookmarks = [shortcut] + saved
        guard isCloud else { return }
        if saved.isEmpty {
            // Fallback candidates are selections only. They never change the browsing host.
            let projects = topology.hosts.flatMap { topology.projects(for: $0.id) }
            cloudRepos = Self.projectBookmarks(projects, gitOnly: true)
        } else {
            cloudRepos = saved
        }
    }

    private static func projectBookmarks(_ projects: [DerivedProject], gitOnly: Bool = false) -> [MinimalDirBookmark] {
        var seen: Set<String> = ["~", "/"]
        var result: [MinimalDirBookmark] = []
        for project in projects {
            for worktree in project.worktrees {
                let path = DirectoryPathHelpers.normalized(worktree.path.trimmingCharacters(in: .whitespacesAndNewlines))
                let branch = worktree.branch.trimmingCharacters(in: .whitespacesAndNewlines)
                let isGit = !branch.isEmpty && branch != "未上报"
                guard !path.isEmpty, !gitOnly || isGit, seen.insert(path).inserted else { continue }
                let showWorktree = project.worktrees.count > 1 && worktree.name != "主工作区"
                result.append(.init(
                    id: path, label: showWorktree ? "\(project.name) · \(worktree.name)" : project.name,
                    path: path, isRootShortcut: false, isGit: isGit, branch: isGit ? branch : nil
                ))
            }
        }
        return result
    }

    private func prepareConnection(_ store: WorkspaceStore) {
        guard connection != store.connectionGeneration else { return }
        connection = store.connectionGeneration
        remoteHome = nil
        probedHome = false
        completion = nil
        hasLoadedDirectory = false
        directories = []
        files = []
        parentPathFromServer = nil
        currentIsGit = false
        currentGitBranch = nil
    }

    /// SwiftUI cancels this task when the parent changes. Typing within a listed
    /// parent only changes the local filter, never the committed directory.
    func loadCompletions(store: WorkspaceStore) async {
        guard !Task.isCancelled, !isCloud else { return }
        let id = UUID()
        completionID = id
        isCompleting = false
        guard case .path = inputMode else { return }
        prepareConnection(store)
        guard let parent = completionParent, completion?.parent != parent else { return }
        let generation = store.connectionGeneration
        isCompleting = true
        defer { if completionID == id { isCompleting = false } }
        func isCurrent() -> Bool {
            !Task.isCancelled && completionID == id && generation == store.connectionGeneration && completionParent == parent
        }
        do {
            if store.isRemote { try await Task.sleep(for: .milliseconds(200)) }
            guard isCurrent() else { return }
            let requested = try await preparePath(parent, store: store)
            // Learning the SSH home can reveal that the current listing already matches.
            guard isCurrent() else { return }
            let listing = try await fetchListing(at: requested, store: store)
            guard isCurrent() else { return }
            completion = (parent, entries(in: listing, requested: requested).filter(\.isDirectory))
        } catch {
            // Incomplete paths are normal while typing. Only submission reports errors.
        }
    }

    @discardableResult
    func submit(store: WorkspaceStore) async -> Bool {
        guard !Task.isCancelled, !isCloud else { return false }
        prepareConnection(store)
        switch inputMode {
        case .bookmarks:
            cancelEditing()
            return false
        case .browse, .path:
            return await load(path: DirectoryPathHelpers.cleaned(pathInput), store: store)
        case .keyword(let text):
            guard let child = directories.first(where: { $0.name.caseInsensitiveCompare(text) == .orderedSame }) else {
                errorMessage = "请输入以 / 或 ~ 开头的完整路径"
                return false
            }
            return await load(path: child.path, store: store)
        }
    }

    @discardableResult
    func load(path: String, store: WorkspaceStore) async -> Bool {
        guard !Task.isCancelled else { return false }
        buildBookmarks(topology: store.topology)
        guard !isCloud else { return false }
        prepareConnection(store)
        let id = UUID()
        loadID = id
        let generation = store.connectionGeneration
        let revision = editRevision
        let initialLoad = !hasLoadedDirectory && draft == nil && path == currentPath
        func isCurrent() -> Bool {
            !Task.isCancelled && loadID == id && generation == store.connectionGeneration
        }

        errorMessage = nil
        isLoading = true
        defer { if loadID == id { isLoading = false } }

        // An initial absolute path does not reveal which prefix belongs to this Mac.
        let probe = store.isRemote && env.kind == .local && path.hasPrefix("/") && remoteHome == nil && !probedHome
        if probe { probedHome = true }
        async let home: Void = probe ? discoverHome(store: store) : ()
        let requested: String
        let listing: Listing
        do {
            requested = try await preparePath(path.isEmpty ? "~" : path, store: store)
            guard isCurrent(), initialLoad || revision == editRevision else { return false }
            listing = try await fetchListing(at: requested, store: store)
        } catch {
            if isCurrent(), revision == editRevision { errorMessage = Self.directoryError(error) }
            return false
        }
        // Resolve bookmark aliases before looking up the saved Git branch.
        _ = try? await home
        guard isCurrent(), initialLoad || revision == editRevision else { return false }
        show(listing, requested: requested)
        hasLoadedDirectory = true
        completion = nil
        if revision == editRevision { draft = nil }

        // A failed Git inspection leaves the saved worktree hint and listing usable.
        if store.isRemote, store.supports(command: "remote-git:inspect", forHostID: env.hostID),
           let status = try? await store.command(
               "remote-git:inspect",
               input: ["hostId": .string(env.hostID), "directory": .string(listing.path)],
               as: GitStatus.self
           ), isCurrent() {
            currentIsGit = status.repositoryPath?.isEmpty == false
            currentGitBranch = currentIsGit && status.detached != true ? status.branch : nil
        }
        return isCurrent() && revision == editRevision
    }

    // Home discovery, navigation and debounced completions must all use the selected host.
    private func listDirectory<Result: Decodable & Sendable>(
        at path: String, store: WorkspaceStore, as type: Result.Type
    ) async throws -> Result {
        try Task.checkCancellation()
        guard store.supports(command: "remote-directory:list", forHostID: env.hostID) else {
            throw MacError.server("所选主机当前不支持浏览目录。")
        }
        let generation = store.connectionGeneration
        var input: [String: JSONValue] = ["hostId": .string(env.hostID)]
        if path != "~" { input["path"] = .string(resolvedPath(path)) }
        let result = try await store.command("remote-directory:list", input: .object(input), as: type)
        try Task.checkCancellation()
        guard generation == store.connectionGeneration else { throw MacError.disconnected }
        return result
    }

    private func discoverHome(store: WorkspaceStore) async throws {
        struct Home: Decodable, Sendable { let path: String }
        let result = try await listDirectory(at: "~", store: store, as: Home.self)
        guard result.path.hasPrefix("/") else { throw MacError.invalidResponse }
        remoteHome = DirectoryPathHelpers.normalized(result.path)
    }

    private func preparePath(_ path: String, store: WorkspaceStore) async throws -> String {
        if store.isRemote, path.hasPrefix("~/"), remoteHome == nil {
            try await discoverHome(store: store)
        }
        return DirectoryPathHelpers.normalized(path, home: remoteHome)
    }

    private func fetchListing(at path: String, store: WorkspaceStore) async throws -> Listing {
        guard store.isRemote else { return try previewListing(at: path) }
        let listing = try await listDirectory(at: path, store: store, as: Listing.self)
        guard listing.path.hasPrefix("/") else { throw MacError.invalidResponse }
        if path == "~" { remoteHome = DirectoryPathHelpers.normalized(listing.path) }
        return listing
    }

    private static func directoryError(_ error: Error) -> String {
        let message = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = message.lowercased()
        if lower.contains("eacces") || lower.contains("permission denied") || lower.contains("eperm") {
            return "无权访问该目录，请检查权限"
        }
        if lower.contains("enoent") || lower.contains("enotdir") || lower.contains("no such file")
            || lower.contains("does not exist") || lower.contains("not found") {
            return "未找到该目录，请检查路径或访问权限"
        }
        if message.isEmpty || lower.contains("directory listing failed") {
            return "无法读取目录，请检查路径或访问权限"
        }
        return message
    }

    func enterDirectory(_ entry: MinimalDirEntry, store: WorkspaceStore) async {
        guard entry.isDirectory, !isCloud else { return }
        await load(path: entry.path, store: store)
    }

    func goParent(store: WorkspaceStore) async {
        guard let parentPath else { return }
        await load(path: parentPath, store: store)
    }

    func confirmCurrentDirectory() -> WorkDirSelection {
        .init(name: currentFolderName, path: resolvedPath(currentPath), isGit: currentIsGit, branch: currentGitBranch)
    }

    func confirmBookmark(_ bookmark: MinimalDirBookmark) -> WorkDirSelection {
        let path = resolvedPath(DirectoryPathHelpers.cleaned(bookmark.path))
        let isCurrent = hasLoadedDirectory && path == resolvedPath(currentPath)
        return .init(name: bookmark.isRootShortcut ? DirectoryPathHelpers.folderName(of: bookmark.path) : bookmark.label,
                     path: path, isGit: isCurrent ? currentIsGit : bookmark.isGit,
                     branch: isCurrent ? currentGitBranch : bookmark.branch)
    }

    // Keep ~ in the browser. The Mac requires absolute paths for session and branch commands.
    private func resolvedPath(_ path: String) -> String {
        if let home = remoteHome {
            if path == "~" { return home }
            if path.hasPrefix("~/") {
                return DirectoryPathHelpers.normalized(DirectoryPathHelpers.join(base: home, child: String(path.dropFirst(2))))
            }
        }
        return DirectoryPathHelpers.normalized(path)
    }

    private struct Listing: Decodable, Sendable {
        struct Entry: Decodable, Sendable {
            let name: String
            let path: String
            let kind: String
            let size: Int64?
            let itemCount: Int?
        }

        let path: String
        let parentPath: String?
        let entries: [Entry]
    }

    private struct GitStatus: Decodable, Sendable {
        let repositoryPath: String?
        let branch: String?
        let detached: Bool?
    }

    private func show(_ listing: Listing, requested: String) {
        currentPath = requested == "~" || requested.hasPrefix("~/") ? requested : listing.path
        parentPathFromServer = listing.parentPath
        let current = resolvedPath(currentPath)
        currentGitBranch = bookmarks.first { $0.isGit && resolvedPath($0.path) == current }?.branch
        currentIsGit = currentGitBranch != nil
        let items = entries(in: listing, requested: requested)
        directories = items.filter(\.isDirectory)
        files = items.filter { !$0.isDirectory }
    }

    private func entries(in listing: Listing, requested: String) -> [MinimalDirEntry] {
        let homeRelative = requested == "~" || requested.hasPrefix("~/")
        var branches: [String: String] = [:]
        for bookmark in bookmarks where bookmark.isGit {
            branches[resolvedPath(bookmark.path)] = bookmark.branch
        }
        return listing.entries.map { entry -> MinimalDirEntry in
            let directory = entry.kind == "directory"
            let path = homeRelative && directory
                ? DirectoryPathHelpers.join(base: requested, child: entry.name)
                : entry.path
            let branch = directory ? (branches[entry.path] ?? branches[resolvedPath(path)]) : nil
            return MinimalDirEntry(
                id: path, name: entry.name, path: path, isDirectory: directory,
                isGit: branch != nil, gitBranch: branch, itemCount: entry.itemCount,
                sizeBytes: directory ? nil : entry.size
            )
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    private func previewListing(at path: String) throws -> Listing {
        // Preview mode only knows the seeded location and paths in the workspace.
        guard path == "/" || path == "~" || path == currentPath || currentPath.hasPrefix(path + "/")
                || bookmarks.contains(where: { $0.path == path || $0.path.hasPrefix(path + "/") }) else {
            throw MacError.server("未找到该目录，请检查路径")
        }
        var children: [String: Set<String>] = [:]
        for bookmark in bookmarks where !bookmark.isRootShortcut {
            let crumbs = DirectoryPathHelpers.breadcrumbs(for: bookmark.path)
            let descendants: ArraySlice<MinimalDirBreadcrumb>
            if let index = crumbs.firstIndex(where: { $0.path == path }) {
                descendants = crumbs.dropFirst(index + 1)
            } else if path == "/", crumbs.first?.path == "~" {
                // SSH preview sessions often report only home-relative paths.
                descendants = crumbs[...]
            } else {
                continue
            }
            guard let child = descendants.first else { continue }
            if let nested = descendants.dropFirst().first {
                children[child.path, default: []].insert(nested.path)
            } else if children[child.path] == nil {
                children[child.path] = []
            }
        }
        let entries = children.map { child, nested in
            Listing.Entry(name: DirectoryPathHelpers.folderName(of: child), path: child, kind: "directory",
                          size: nil, itemCount: nested.isEmpty ? nil : nested.count)
        }
        return Listing(path: path, parentPath: nil, entries: entries)
    }
}

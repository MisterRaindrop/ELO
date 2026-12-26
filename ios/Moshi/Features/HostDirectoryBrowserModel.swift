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

    fileprivate static func normalized(_ path: String) -> String {
        guard path.hasPrefix("/") || path.hasPrefix("~/") else { return path }
        return (path.hasPrefix("/") ? "/" : "") + path.split(separator: "/").joined(separator: "/")
    }
}

@Observable @MainActor final class HostDirectoryBrowserModel {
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
    private(set) var errorMessage: String?

    @ObservationIgnored private var loadID = UUID()
    @ObservationIgnored private var remoteHome: (connection: UUID, path: String)?

    init(env: WorkEnvSelection, initialPath: String?) {
        self.env = env
        let path = initialPath?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        currentPath = path.isEmpty ? (env.kind == .local ? "~" : "/") : DirectoryPathHelpers.normalized(path)
    }

    var breadcrumbs: [MinimalDirBreadcrumb] { DirectoryPathHelpers.breadcrumbs(for: currentPath) }
    var canGoUp: Bool { parentPath != nil }
    var currentFolderName: String { DirectoryPathHelpers.folderName(of: currentPath) }
    var isCloud: Bool { env.kind == .cloud }

    private var parentPath: String? {
        guard !isCloud, currentPath != "~", currentPath != "/" else { return nil }
        if !currentPath.hasPrefix("~/"), let parentPathFromServer { return parentPathFromServer }
        return DirectoryPathHelpers.parentPath(of: currentPath)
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

    func load(path: String, store: WorkspaceStore) async {
        guard !Task.isCancelled else { return }
        buildBookmarks(topology: store.topology)
        guard !isCloud else { return }

        let id = UUID()
        loadID = id
        let connection = store.connectionGeneration
        if remoteHome?.connection != connection { remoteHome = nil }
        func isCurrent() -> Bool {
            !Task.isCancelled && loadID == id && store.connectionGeneration == connection
        }

        let requested = path.isEmpty ? "~" : DirectoryPathHelpers.normalized(path)
        errorMessage = nil
        isLoading = store.isRemote
        defer { if loadID == id { isLoading = false } }

        let listing: Listing
        if store.isRemote {
            do {
                var input: [String: JSONValue] = ["hostId": .string(env.hostID)]
                if requested.hasPrefix("~/"), remoteHome == nil {
                    // RemoteFilesView's remoteHomeDirectory extension is file-private.
                    let result = try await store.command("remote-directory:list", input: .object(input))
                    guard isCurrent() else { return }
                    guard let home = result["path"].string, home.hasPrefix("/") else { throw MacError.invalidResponse }
                    remoteHome = (connection, home)
                }
                if requested != "~" { input["path"] = .string(resolvedPath(requested)) }
                listing = try await store.command("remote-directory:list", input: .object(input), as: Listing.self)
                guard isCurrent() else { return }
                guard listing.path.hasPrefix("/") else { throw MacError.invalidResponse }
                if requested == "~" { remoteHome = (connection, listing.path) }
            } catch {
                if isCurrent() { errorMessage = error.localizedDescription }
                return
            }
        } else {
            listing = previewListing(at: requested)
        }

        show(listing, requested: requested)

        // A successful inspection without repositoryPath is a plain folder. A failed
        // probe leaves the saved worktree hint and the directory listing usable.
        guard store.isRemote, store.capabilities.contains("remote-git:inspect") else { return }
        let status = try? await store.command(
            "remote-git:inspect",
            input: ["hostId": .string(env.hostID), "directory": .string(listing.path)],
            as: GitStatus.self
        )
        guard isCurrent(), let status else { return }
        currentIsGit = status.repositoryPath?.isEmpty == false
        currentGitBranch = currentIsGit && status.detached != true ? status.branch : nil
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
        .init(name: bookmark.isRootShortcut ? DirectoryPathHelpers.folderName(of: bookmark.path) : bookmark.label,
              path: resolvedPath(bookmark.path), isGit: bookmark.isGit, branch: bookmark.branch)
    }

    // Keep ~ in the browser. The Mac requires absolute paths for session and branch commands.
    private func resolvedPath(_ path: String) -> String {
        guard let home = remoteHome?.path else { return path }
        if path == "~" { return home }
        guard path.hasPrefix("~/") else { return path }
        return DirectoryPathHelpers.join(base: home, child: String(path.dropFirst(2)))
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
        let homeRelative = requested == "~" || requested.hasPrefix("~/")
        currentPath = homeRelative ? requested : listing.path
        parentPathFromServer = listing.parentPath
        let saved = Dictionary(uniqueKeysWithValues: bookmarks.map { ($0.path, $0) })
        currentGitBranch = saved[currentPath]?.branch ?? saved[listing.path]?.branch
        currentIsGit = currentGitBranch != nil

        let entries = listing.entries.map { entry -> MinimalDirEntry in
            let directory = entry.kind == "directory"
            let path = homeRelative && directory
                ? DirectoryPathHelpers.join(base: currentPath, child: entry.name)
                : entry.path
            let branch = directory ? (saved[path]?.branch ?? saved[entry.path]?.branch) : nil
            return MinimalDirEntry(
                id: path, name: entry.name, path: path, isDirectory: directory,
                isGit: branch != nil, gitBranch: branch, itemCount: entry.itemCount,
                sizeBytes: directory ? nil : entry.size
            )
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        directories = entries.filter(\.isDirectory)
        files = entries.filter { !$0.isDirectory }
    }

    private func previewListing(at path: String) -> Listing {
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

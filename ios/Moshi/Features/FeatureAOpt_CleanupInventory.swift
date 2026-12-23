import Foundation
import MoshiCore

extension MobileWorktreeCleanupItem {
    var cleanupLocked: Bool { isMain || activeSessionCount > 0 || blocked == true }
    var requiresForceCleanup: Bool { !safeToDelete || dirtyCount > 0 || unpushedCount > 0 }

    var cleanupRepoName: String {
        let trimmed = repoName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        let component = ((repoPath.isEmpty ? path : repoPath) as NSString).lastPathComponent
        return component.isEmpty ? path : component
    }
}

// The three filters share rows. Sort per host once when the scan arrives,
// and keep selection updates proportional to the batch size (at most 50).
struct CleanupInventory: Sendable {
    typealias Item = MobileWorktreeCleanupItem
    static let batchLimit = 50

    final class Row: Identifiable, Sendable {
        let item: Item
        let repo: String
        let rank: Int
        let order: Int
        var id: String { item.id }

        init(item: Item, order: Int) {
            self.item = item
            self.order = order
            repo = item.cleanupRepoName
            if item.cleanupLocked { rank = 3 }
            else if !item.requiresForceCleanup { rank = 0 }
            else { rank = item.isOrphan ? 1 : 2 }
        }

        static func precedes(_ lhs: Row, _ rhs: Row) -> Bool {
            if lhs.rank != rhs.rank { return lhs.rank < rhs.rank }
            let repo = lhs.repo.localizedCaseInsensitiveCompare(rhs.repo)
            if repo != .orderedSame { return repo == .orderedAscending }
            let branch = lhs.item.branch.localizedCaseInsensitiveCompare(rhs.item.branch)
            if branch != .orderedSame { return branch == .orderedAscending }
            return lhs.item.path < rhs.item.path
        }
    }

    struct HostGroup: Identifiable, Sendable {
        let id: String
        let hostName: String
        let items: [Row]
        let totalBytes: Int64
    }

    struct Bucket: Sendable {
        private(set) var groups: [HostGroup] = []
        private(set) var count = 0
        private(set) var reclaimableBytes: Int64 = 0

        fileprivate mutating func append(_ items: [Row], host: String, name: String) {
            guard !items.isEmpty else { return }
            var total: Int64 = 0
            for row in items {
                total += row.item.sizeBytes ?? 0
                if !row.item.cleanupLocked { reclaimableBytes += row.item.sizeBytes ?? 0 }
            }
            count += items.count
            groups.append(HostGroup(id: host, hostName: name, items: items, totalBytes: total))
        }
    }

    struct Selection: Sendable {
        var ids: Set<String> = []
        var items: [Item] = []
        var risky: [Item] = []
        var bytes: Int64 = 0
        var allSafeSelected = false
    }

    private(set) var scannedAt: String?
    private(set) var all = Bucket()
    private(set) var safe = Bucket()
    private(set) var orphan = Bucket()
    private(set) var safeIDs: [String] = []
    private var selectable: [String: Row] = [:]

    @concurrent static func prepare(_ scan: MobileWorktreeCleanupScan) async throws -> Self {
        var index = Self()
        index.scannedAt = scan.scannedAt
        var hosts: [String: [Row]] = [:]
        var names: [String: String] = [:]
        for (order, item) in scan.worktrees.enumerated() {
            let row = Row(item: item, order: order)
            if !item.cleanupLocked { index.selectable[row.id] = row }
            if row.rank == 0 { index.safeIDs.append(row.id) }
            if names[item.hostId] == nil {
                names[item.hostId] = item.hostName.isEmpty ? item.hostId : item.hostName
            }
            hosts[item.hostId, default: []].append(row)
        }
        for (host, name) in names.sorted(by: { $0.value.localizedCaseInsensitiveCompare($1.value) == .orderedAscending }) {
            try Task.checkCancellation()
            let rows = (hosts.removeValue(forKey: host) ?? []).sorted(by: Row.precedes)
            index.all.append(rows, host: host, name: name)
            index.safe.append(rows.filter { $0.rank == 0 }, host: host, name: name)
            index.orphan.append(rows.filter { $0.item.isOrphan }, host: host, name: name)
        }
        return index
    }

    func selection(_ ids: Set<String>) -> Selection {
        var result = Selection()
        var safeCount = 0
        for row in ids.compactMap({ selectable[$0] }).sorted(by: { $0.order < $1.order }).prefix(Self.batchLimit) {
            result.ids.insert(row.id)
            result.items.append(row.item)
            if row.item.requiresForceCleanup { result.risky.append(row.item) } else { safeCount += 1 }
            result.bytes += row.item.sizeBytes ?? 0
        }
        result.allSafeSelected = !safeIDs.isEmpty && (safeCount == safeIDs.count || result.ids.count >= Self.batchLimit)
        return result
    }

    func addingSafe(to ids: Set<String>) -> Selection {
        var updated = ids
        for id in safeIDs {
            if updated.count >= Self.batchLimit { break }
            updated.insert(id)
        }
        return selection(updated)
    }
}

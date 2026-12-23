import Foundation
import MoshiCore

struct PRWatchList: Sendable {
    typealias Watch = MobilePrWatchRecord
    private(set) var current: [Watch] = []
    private(set) var others: [Watch] = []
    private(set) var activeCount = 0

    @concurrent static func prepare(_ watches: [Watch], host: String, path: String) async -> Self {
        let host = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let path = normalizePath(path)
        var result = Self()
        for watch in watches {
            if belongs(watch, host: host, path: path) {
                result.current.append(watch)
                if watch.enabled { result.activeCount += 1 }
            } else {
                result.others.append(watch)
            }
        }
        result.current.sort(by: currentOrder)
        result.others.sort(by: otherOrder)
        return result
    }

    mutating func remove(id: String) {
        if let index = current.firstIndex(where: { $0.id == id }) {
            if current.remove(at: index).enabled { activeCount -= 1 }
        } else {
            others.removeAll { $0.id == id }
        }
    }

    mutating func upsert(_ watch: Watch, host: String, path: String) {
        remove(id: watch.id)
        if Self.belongs(watch, host: host.trimmingCharacters(in: .whitespacesAndNewlines), path: Self.normalizePath(path)) {
            let position = current.firstIndex { Self.currentOrder(watch, $0) } ?? current.endIndex
            current.insert(watch, at: position)
            if watch.enabled { activeCount += 1 }
        } else {
            let position = others.firstIndex { Self.otherOrder(watch, $0) } ?? others.endIndex
            others.insert(watch, at: position)
        }
    }

    private static func currentOrder(_ a: Watch, _ b: Watch) -> Bool {
        if a.enabled != b.enabled { return a.enabled }
        return a.prNumber > b.prNumber
    }

    private static func otherOrder(_ a: Watch, _ b: Watch) -> Bool {
        if a.repositoryPath != b.repositoryPath {
            return a.repositoryPath.localizedCaseInsensitiveCompare(b.repositoryPath) == .orderedAscending
        }
        return a.prNumber > b.prNumber
    }

    private static func belongs(_ watch: Watch, host: String, path: String) -> Bool {
        guard !path.isEmpty, path == normalizePath(watch.repositoryPath) else { return false }
        let watchHost = watch.hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        return host.isEmpty || watchHost.isEmpty || host == watchHost
    }

    static func normalizePath(_ raw: String) -> String {
        var path = raw.trimmingCharacters(in: .whitespacesAndNewlines)[...]
        while path.last == "/" && path.startIndex != path.index(before: path.endIndex) { path.removeLast() }
        return String(path)
    }
}

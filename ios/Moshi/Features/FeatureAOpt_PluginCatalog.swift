import Foundation
import MoshiCore

enum WorkerVisualState: Equatable, Sendable {
    case noWorker
    case running
    case starting
    case errored
    case stopped
}

struct PluginCatalog: Sendable {
    struct Row: Identifiable, Sendable {
        let plugin: MobilePluginStatus
        let state: WorkerVisualState
        let error: String?
        var id: String { plugin.id }
        private var rank: Int {
            switch state {
            case .errored: 0
            case .starting: 1
            case .running: 2
            case .stopped: plugin.enabled ? 3 : 4
            case .noWorker: plugin.enabled ? 0 : 1
            }
        }

        init(_ plugin: MobilePluginStatus) {
            self.plugin = plugin
            state = visualState(for: plugin)
            error = sanitizeWorkerError(plugin.workerError)
        }

        static func precedes(_ a: Self, _ b: Self) -> Bool {
            if a.rank != b.rank { return a.rank < b.rank }
            let names = a.plugin.name.localizedCaseInsensitiveCompare(b.plugin.name)
            return names == .orderedSame ? a.id < b.id : names == .orderedAscending
        }
    }

    private(set) var workers: [Row] = []
    private(set) var standalone: [Row] = []
    private(set) var enabledCount = 0
    private(set) var runningWorkerCount = 0
    private(set) var startingWorkerCount = 0
    private(set) var erroredWorkerCount = 0
    private(set) var stoppedWorkerCount = 0
    var count: Int { workers.count + standalone.count }

    @concurrent static func prepare(_ plugin: MobilePluginStatus) async -> Row { Row(plugin) }

    @concurrent static func prepare(_ plugins: [MobilePluginStatus]) async -> Self {
        var catalog = Self()
        for plugin in plugins {
            let row = Row(plugin)
            catalog.count(row, delta: 1)
            if plugin.hasWorker { catalog.workers.append(row) } else { catalog.standalone.append(row) }
        }
        catalog.workers.sort(by: Row.precedes)
        catalog.standalone.sort(by: Row.precedes)
        return catalog
    }

    // Apply a single reply to the latest catalog, preserving concurrent
    // operations on other workers that may already have completed.
    mutating func replace(_ row: Row) {
        if let index = workers.firstIndex(where: { $0.id == row.id }) {
            let old = workers.remove(at: index)
            count(old, delta: -1)
        } else if let index = standalone.firstIndex(where: { $0.id == row.id }) {
            let old = standalone.remove(at: index)
            count(old, delta: -1)
        }
        count(row, delta: 1)
        if row.plugin.hasWorker {
            let index = workers.firstIndex { Row.precedes(row, $0) } ?? workers.endIndex
            workers.insert(row, at: index)
        } else {
            let index = standalone.firstIndex { Row.precedes(row, $0) } ?? standalone.endIndex
            standalone.insert(row, at: index)
        }
    }

    private mutating func count(_ row: Row, delta: Int) {
        if row.plugin.enabled { enabledCount += delta }
        switch row.state {
        case .running: runningWorkerCount += delta
        case .starting: startingWorkerCount += delta
        case .errored: erroredWorkerCount += delta
        case .stopped: stoppedWorkerCount += delta
        case .noWorker: break
        }
    }

    private static func visualState(for plugin: MobilePluginStatus) -> WorkerVisualState {
        guard plugin.hasWorker else { return .noWorker }
        switch plugin.workerState.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "running":
            return .running
        case "starting", "restarting":
            return .starting
        case "errored", "error", "failed", "crashed":
            return .errored
        default:
            return .stopped
        }
    }

    private static let controlCodes = try! NSRegularExpression(pattern: #"\x1B\[[0-9;]*[A-Za-z]|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]"#)
    private static let home = try! NSRegularExpression(pattern: #"/(Users|home)/[^/\s]+"#)
    private static let whitespace = try! NSRegularExpression(pattern: #"\s+"#)

    static func sanitizeWorkerError(_ raw: String?) -> String? {
        guard let raw else { return nil }
        func replace(_ expression: NSRegularExpression, in value: String, with replacement: String) -> String {
            expression.stringByReplacingMatches(in: value, range: NSRange(value.startIndex..., in: value), withTemplate: replacement)
        }
        let stripped = replace(controlCodes, in: raw, with: "")
        var first: String?
        var meaningful: [String] = []
        stripped.enumerateLines { line, stop in
            let clean = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty else { return }
            if first == nil { first = clean }
            guard !clean.hasPrefix("at "), !clean.hasPrefix("node:") else { return }
            meaningful.append(clean)
            stop = meaningful.count == 2
        }
        guard let first else { return nil }
        let chosen = meaningful.isEmpty ? first : meaningful.joined(separator: " · ")
        let redacted = replace(home, in: chosen, with: "~")
        let collapsed = replace(whitespace, in: redacted, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        if collapsed.prefix(221).count > 220 { return String(collapsed.prefix(219)) + "…" }
        return collapsed
    }
}

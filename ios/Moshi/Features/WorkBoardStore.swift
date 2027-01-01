import Foundation
import MoshiCore
import Observation

struct WorkBoardColumn: Identifiable, Codable, Equatable, Hashable, Sendable {
    let id: String
    var title: String

    static let defaults: [WorkBoardColumn] = [
        .init(id: "todo", title: "待办"),
        .init(id: "in-progress", title: "进行中"),
        .init(id: "in-review", title: "审核中"),
        .init(id: "completed", title: "已完成")
    ]
    static let maxColumns = 24
}

struct WorkBoardState: Codable, Equatable, Sendable {
    var columns = WorkBoardColumn.defaults
    var boardSessionIDs: [String] = []
    var columnBySessionID: [String: String] = [:]

    var defaultColumn: WorkBoardColumn {
        columns.first { $0.id == "in-progress" } ?? columns[0]
    }

    func resolvedColumnID(for sessionID: String) -> String {
        guard let id = columnBySessionID[sessionID], columns.contains(where: { $0.id == id }) else {
            return defaultColumn.id
        }
        return id
    }
}

/// Membership is local to a pairing and independent of inbox and terminal lifetimes.
@Observable @MainActor
final class WorkBoardStore {
    static let shared = WorkBoardStore()

    private let defaults: UserDefaults
    private var scope = "local"
    private(set) var state: WorkBoardState
    private(set) var revision: UInt64 = 0

    var columns: [WorkBoardColumn] { state.columns }
    var boardSessionIDs: [String] { state.boardSessionIDs }
    var columnBySessionID: [String: String] { state.columnBySessionID }
    var defaultColumnID: String { state.defaultColumn.id }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        state = Self.load(defaults: defaults, scope: "local")
    }

    private static func scope(for store: WorkspaceStore) -> String? {
        guard store.isRemote else { return "local" }
        // A direct space can have a workspace key without a primary Mac client.
        // Wait for the key during restoration instead of loading the local board.
        let key = store.workspaceCacheKey
        return key.isEmpty ? nil : key
    }

    func syncScopeIfNeeded(_ store: WorkspaceStore) {
        guard let next = Self.scope(for: store), scope != next else { return }
        scope = next
        state = Self.load(defaults: defaults, scope: next)
        revision &+= 1
    }

    func matchesScope(_ store: WorkspaceStore) -> Bool {
        scope == Self.scope(for: store)
    }

    func resolvedColumnID(for sessionID: String) -> String {
        state.resolvedColumnID(for: sessionID)
    }

    func canUseTitle(_ title: String, excluding id: String? = nil) -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && !columns.contains {
            $0.id != id && $0.title.caseInsensitiveCompare(trimmed) == .orderedSame
        }
    }

    @discardableResult
    func addColumn(title: String) -> WorkBoardColumn? {
        guard columns.count < WorkBoardColumn.maxColumns, canUseTitle(title) else { return nil }
        let column = WorkBoardColumn(id: "custom-\(UUID().uuidString.lowercased())",
                                     title: title.trimmingCharacters(in: .whitespacesAndNewlines))
        update { $0.columns.append(column) }
        return column
    }

    @discardableResult
    func renameColumn(id: String, title: String) -> Bool {
        guard let index = columns.firstIndex(where: { $0.id == id }),
              canUseTitle(title, excluding: id) else { return false }
        update { $0.columns[index].title = title.trimmingCharacters(in: .whitespacesAndNewlines) }
        return true
    }

    func moveColumn(id: String, direction: Int) {
        guard direction == -1 || direction == 1,
              let index = columns.firstIndex(where: { $0.id == id }),
              columns.indices.contains(index + direction) else { return }
        update { $0.columns.swapAt(index, index + direction) }
    }

    @discardableResult
    func removeColumn(id: String) -> Bool {
        guard columns.count > 1, let index = columns.firstIndex(where: { $0.id == id }) else { return false }
        update { board in
            board.columns.remove(at: index)
            let fallback = board.defaultColumn.id
            board.columnBySessionID = board.columnBySessionID.mapValues { $0 == id ? fallback : $0 }
        }
        return true
    }

    func addSessions(_ sessionIDs: [String], toColumn columnID: String) {
        let target = columns.contains { $0.id == columnID } ? columnID : defaultColumnID
        update { board in
            var members = Set(board.boardSessionIDs)
            for id in sessionIDs where !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if members.insert(id).inserted { board.boardSessionIDs.append(id) }
                board.columnBySessionID[id] = target
            }
        }
    }

    func moveSession(_ sessionID: String, toColumn columnID: String) {
        guard boardSessionIDs.contains(sessionID) else { return }
        addSessions([sessionID], toColumn: columnID)
    }

    func archiveFromBoard(_ sessionID: String) {
        update { board in
            board.boardSessionIDs.removeAll { $0 == sessionID }
            board.columnBySessionID.removeValue(forKey: sessionID)
        }
    }

    func clearColumn(_ columnID: String, visibleSessionIDs: Set<String>? = nil) {
        let removed = Set(boardSessionIDs.filter { id in
            (visibleSessionIDs?.contains(id) ?? true) && resolvedColumnID(for: id) == columnID
        })
        guard !removed.isEmpty else { return }
        update { board in
            board.boardSessionIDs.removeAll { removed.contains($0) }
            for id in removed { board.columnBySessionID.removeValue(forKey: id) }
        }
    }

    private static func key(_ scope: String) -> String { "elo.workBoard.v1.\(scope)" }

    private static func load(defaults: UserDefaults, scope: String) -> WorkBoardState {
        guard let data = defaults.data(forKey: key(scope)),
              let board = try? JSONDecoder().decode(WorkBoardState.self, from: data),
              (1...WorkBoardColumn.maxColumns).contains(board.columns.count),
              Set(board.columns.map(\.id)).count == board.columns.count else {
            return WorkBoardState()
        }
        return board
    }

    private func update(_ change: (inout WorkBoardState) -> Void) {
        var next = state
        change(&next)
        guard next != state, let data = try? JSONEncoder().encode(next) else { return }
        defaults.set(data, forKey: Self.key(scope))
        state = next
        revision &+= 1
    }
}

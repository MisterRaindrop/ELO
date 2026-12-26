import Foundation

public struct SessionArchiveStore: Sendable {
    public static let didChange = Notification.Name("moshi.session-archive.changed")
    private static let key = "moshi.archivedSessionIDs.v1"

    public static func archivedIDs(defaults: UserDefaults = .standard) -> Set<String> {
        StoredSessionIDs.load(key: key, defaults: defaults)
    }

    public static func isArchived(_ sessionID: String, defaults: UserDefaults = .standard) -> Bool {
        archivedIDs(defaults: defaults).contains(sessionID)
    }

    @discardableResult
    public static func setArchived(_ archived: Bool, sessionID: String, defaults: UserDefaults = .standard) -> Set<String> {
        var changed = false
        let result = StoredSessionIDs.update(key: key, defaults: defaults) { ids in
            guard !sessionID.isEmpty else { return }
            if archived { changed = ids.insert(sessionID).inserted }
            else { changed = ids.remove(sessionID) != nil }
        }
        // Post outside the lock so readers can immediately reload their own suite.
        if changed { NotificationCenter.default.post(name: didChange, object: defaults) }
        return result
    }
}

enum StoredSessionIDs {
    // Serialize read/modify/write operations, including calls made with
    // different UserDefaults instances for the same suite.
    private static let lock = NSLock()

    static func load(key: String, defaults: UserDefaults) -> Set<String> {
        lock.withLock { read(key: key, defaults: defaults) }
    }

    static func update(key: String, defaults: UserDefaults, change: (inout Set<String>) -> Void) -> Set<String> {
        lock.withLock {
            let previous = read(key: key, defaults: defaults)
            var ids = previous
            change(&ids)
            guard ids != previous else { return previous }
            if ids.isEmpty { defaults.removeObject(forKey: key) }
            else { defaults.set(ids.sorted(), forKey: key) }
            return ids
        }
    }

    private static func read(key: String, defaults: UserDefaults) -> Set<String> {
        Set((defaults.stringArray(forKey: key) ?? []).lazy.filter { !$0.isEmpty })
    }
}

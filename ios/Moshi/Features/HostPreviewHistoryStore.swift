import Foundation
import Observation

/// The most recently opened preview addresses, newest first.
@Observable @MainActor final class HostPreviewHistoryStore {
    static let shared = HostPreviewHistoryStore()
    static let maxEntries = 5
    private static let maxAddressBytes = 4096

    private(set) var entries: [String] = []
    private let defaults: UserDefaults
    private let key: String

    init(defaults: UserDefaults = .standard, key: String = "moshi.hostPreview.recentURLs.v1") {
        self.defaults = defaults
        self.key = key
        for raw in defaults.stringArray(forKey: key) ?? [] {
            guard let address = Self.valid(raw), !entries.contains(address) else { continue }
            entries.append(address)
            if entries.count == Self.maxEntries { break }
        }
    }

    func record(_ rawAddress: String) {
        guard let address = Self.valid(rawAddress), entries.first != address else { return }

        entries = Array(([address] + entries.filter { $0 != address }).prefix(Self.maxEntries))
        defaults.set(entries, forKey: key)
    }

    func remove(_ address: String) {
        let trimmedAddress = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let index = entries.firstIndex(of: trimmedAddress) else { return }
        entries.remove(at: index)
        defaults.set(entries, forKey: key)
    }

    private static func valid(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && trimmed.utf8.count <= maxAddressBytes ? trimmed : nil
    }

    func clear() {
        guard !entries.isEmpty || defaults.object(forKey: key) != nil else { return }
        entries = []
        defaults.removeObject(forKey: key)
    }
}

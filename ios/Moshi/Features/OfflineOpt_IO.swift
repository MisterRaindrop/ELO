import Foundation
import UIKit

/// Submit in main-actor order, even when a caller suspends to await the result.
final class OfflineIO: Sendable {
    let queue: DispatchQueue

    init(_ label: String) {
        queue = DispatchQueue(label: "com.moshi.\(label)", qos: .userInitiated, autoreleaseFrequency: .workItem)
    }

    nonisolated func perform<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T {
        await withCheckedContinuation { continuation in
            queue.async { continuation.resume(returning: work()) }
        }
    }

    /// A few older callers need an immediate cold snapshot or a durable receipt.
    /// DispatchQueue.sync can execute the closure on the calling thread.
    nonisolated func immediate<T: Sendable>(_ work: @escaping @Sendable () -> T) -> T {
        queue.sync(execute: work)
    }
}

/// Keep short, already-requested local writes alive through scene suspension.
@MainActor final class OfflineWriteLease {
    private var id = UIBackgroundTaskIdentifier.invalid

    init(_ name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            self?.finish()
        }
    }

    func finish() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

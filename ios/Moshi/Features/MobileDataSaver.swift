import Foundation
import Observation
import Network

@MainActor @Observable final class MobileDataSaver {
    static let shared = MobileDataSaver()

    private enum Key {
        static let enabled = "moshi.dataSaver.enabled"
        static let disableAutoImages = "moshi.dataSaver.disableAutoImages"
        static let disableAutoAiSummary = "moshi.dataSaver.disableAutoAiSummary"
    }

    private let defaults: UserDefaults
    private let monitor: NWPathMonitor?

    var enabled: Bool {
        didSet { if enabled != oldValue { defaults.set(enabled, forKey: Key.enabled) } }
    }

    var disableAutoImagesOnCellular: Bool {
        didSet {
            if disableAutoImagesOnCellular != oldValue { defaults.set(disableAutoImagesOnCellular, forKey: Key.disableAutoImages) }
        }
    }

    var disableAutoAiSummaryOnCellular: Bool {
        didSet {
            if disableAutoAiSummaryOnCellular != oldValue { defaults.set(disableAutoAiSummaryOnCellular, forKey: Key.disableAutoAiSummary) }
        }
    }

    struct Path: Equatable, Sendable {
        let online: Bool
        let cellular: Bool
        let expensive: Bool
        let constrained: Bool
    }

    private var path: Path?
    var isOnCellular: Bool { path?.cellular == true }
    var isExpensive: Bool { path?.expensive == true }
    var isOffline: Bool { path?.online == false }
    var suppressSessionPrewarming: Bool {
        isOffline || isOnCellular || isExpensive || path?.constrained == true
    }

    init(defaults: UserDefaults = .standard, monitor: NWPathMonitor? = NWPathMonitor()) {
        self.defaults = defaults
        self.monitor = monitor
        enabled = defaults.bool(forKey: Key.enabled)
        disableAutoImagesOnCellular = defaults.object(forKey: Key.disableAutoImages) as? Bool ?? true
        disableAutoAiSummaryOnCellular = defaults.object(forKey: Key.disableAutoAiSummary) as? Bool ?? true

        monitor?.pathUpdateHandler = { @Sendable [weak self] path in
            let next = Path(online: path.status == .satisfied, cellular: path.usesInterfaceType(.cellular),
                            expensive: path.isExpensive, constrained: path.isConstrained)
            Task { @MainActor [weak self] in self?.update(next) }
        }
        monitor?.start(queue: DispatchQueue(label: "moshi.dataSaver.network"))
    }

    deinit { monitor?.cancel() }

    func update(_ next: Path) {
        if next != path { path = next }
    }

    // Respect iOS Low Data Mode on Wi-Fi too. These gates are for speculative
    // work only. The user can still open an image or explicitly retry an upload.
    private func suppressAutomaticLoad(_ reduceOnCellular: Bool) -> Bool {
        isOffline || path?.constrained == true ||
            (enabled && reduceOnCellular && (path == nil || isOnCellular || isExpensive))
    }

    var shouldSuppressAutoImages: Bool { suppressAutomaticLoad(disableAutoImagesOnCellular) }
    var shouldSuppressAutoAiSummary: Bool { suppressAutomaticLoad(disableAutoAiSummaryOnCellular) }
}

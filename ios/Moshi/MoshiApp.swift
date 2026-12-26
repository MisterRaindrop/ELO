import SwiftUI
import UIKit
import CoreSpotlight
import MoshiCore

@main
struct MoshiApp: App {
    @UIApplicationDelegateAdaptor(MoshiNotificationDelegate.self) var notificationDelegate
    @State private var store: WorkspaceStore
    @State private var ready = false
    private let restoration: Task<Void, Never>

    init() {
        var testing = ProcessInfo.processInfo.arguments.contains("--ui-testing")
        #if DEBUG
        // Hosted unit tests must never restore a previously paired Mac.
        if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil { testing = true }
        // XCTest on iOS 26 can keep waiting for a presented menu's animation.
        // Opt in only for that isolated UI test; normal runs keep all effects.
        if testing && ProcessInfo.processInfo.arguments.contains("--reduce-ui-test-animations") {
            UIView.setAnimationsEnabled(false)
        }
        #endif
        var restoreConnection = !testing
        #if DEBUG
        if testing && ProcessInfo.processInfo.arguments.contains("--restore-ui-test-connection") { restoreConnection = true }
        #endif
        let store = WorkspaceStore(initialSnapshot: .empty)
        let startup = Task { @MainActor [testing, restoreConnection] in
            let files = WorkspaceLaunchFiles()
            let preview = await files.prepare(testing: testing)
            if testing && ProcessInfo.processInfo.arguments.contains("--reset-preview") { VoiceSettings.resetForTesting() }
            do {
                if restoreConnection, let credentials = try await MacCredentials.shared.load() {
                    #if DEBUG
                    if testing { try await files.applyTestDamage(for: credentials) }
                    #endif
                    try await store.connect(to: MacClient(credentials: credentials))
                } else if !testing, UIApplication.shared.applicationState != .background,
                          let catalog = try? await NodeCatalogStore.shared.load(), let active = catalog.activeNode {
                    // A foreground Uplink-only launch can restore its own cache
                    // before discovery. Legacy notification actions stay Mac-scoped.
                    try await store.connect(to: catalog.makeClient(for: active.id))
                } else {
                    await store.restorePreview(from: preview)
                }
            } catch { store.connectionRestorationFailed(error) }
            if !testing { WarmSessionPool.shared.observeRecentSessions(in: store) }
            EloL10n.setOverride(store.appearancePreferences.resolvedAppLanguage)
        }
        // A background notification can arrive without creating an AppRoot.
        OutsideActions.install(store, restoration: startup)
        restoration = startup
        _store = State(initialValue: store)
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if ready {
                    AppRoot()
                        .environment(store)
                        .environment(NodeDiscoveryCoordinator.shared)
                } else {
                    ProgressView().task {
                        await restoration.value
                        ready = true
                    }
                }
            }
            .onContinueUserActivity(CSSearchableItemActionType) { activity in
                if let sessionID = MoshiSpotlightIndexer.sessionID(from: activity) {
                    MoshiDeepLinkRouter.shared.enqueue(.session(id: sessionID))
                }
            }
            .onOpenURL { url in
                if let link = MoshiDeepLink.parse(url) {
                    MoshiDeepLinkRouter.shared.enqueue(link)
                } else if PromptLinkInbox.shared.handle(url) {
                    return
                } else {
                    SessionNavigation.shared.open(url)
                }
            }
        }
    }
}

private actor WorkspaceLaunchFiles {
    private var base: URL { URL.applicationSupportDirectory.appending(path: "Moshi", directoryHint: .isDirectory) }

    func prepare(testing: Bool) -> FileWorkspacePersistence {
        #if DEBUG
        // Only the isolated document-picker UI test seeds a disposable folder.
        if testing, let name = ProcessInfo.processInfo.environment["MOSHI_UI_TRANSFER_FIXTURE"],
           name.hasPrefix("Moshi-Test-"), UUID(uuidString: String(name.dropFirst(11))) != nil {
            let directory = URL.documentsDirectory.appending(path: name, directoryHint: .isDirectory)
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try? Data((0..<4096).map { UInt8($0 % 256) }).write(to: directory.appending(path: "phone-upload.bin"))
            let tree = directory.appending(path: "phone-folder", directoryHint: .isDirectory)
            try? FileManager.default.createDirectory(at: tree.appending(path: "中文/empty"), withIntermediateDirectories: true)
            try? Data((0..<4096).map { UInt8($0 % 256) }).write(to: tree.appending(path: "中文/binary.bin"))
            try? Data("hidden".utf8).write(to: tree.appending(path: ".hidden"))
        }
        #endif
        let url = base.appending(path: testing ? "ui-test-preview.json" : "preview-workspace.json")
        if testing && ProcessInfo.processInfo.arguments.contains("--reset-preview") {
            // Isolated Mac tests can reuse one identity, so a live cache left by an
            // earlier test would carry its preferences (grouping, list, focus) over.
            let files = (try? FileManager.default.contentsOfDirectory(at: base, includingPropertiesForKeys: nil)) ?? []
            for file in files where file.lastPathComponent.hasPrefix("live-") ||
                file.lastPathComponent.hasPrefix(url.lastPathComponent) || file.lastPathComponent == "CacheBackups" {
                try? FileManager.default.removeItem(at: file)
            }
        }
        return FileWorkspacePersistence(url: url, asyncWrites: !testing)
    }

    #if DEBUG
    func applyTestDamage(for credentials: PairedMac) throws {
        // Limit the fixture to a disposable loopback pairing.
        guard credentials.baseURL.host == "127.0.0.1",
              let marker = ProcessInfo.processInfo.environment["MOSHI_UI_CACHE_DAMAGE"], UUID(uuidString: marker) != nil else { return }
        let cache = base.appending(path: "live-\(credentials.pairingCacheKey).json")
        if FileManager.default.fileExists(atPath: cache.path) {
            try Data("Moshi cache recovery test:\(marker)".utf8).write(to: cache, options: .atomic)
        }
    }
    #endif
}

struct AppRoot: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var discovery
    @Environment(\.colorScheme) private var systemScheme
    @Environment(\.scenePhase) private var scenePhase
    @State private var foreground = false
    @State private var simulatorPreview = SimulatorPreviewSession()

    @ViewBuilder private var content: some View {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--ui-testing") &&
           ProcessInfo.processInfo.arguments.contains("--markdown-ui-test") {
            ChatMarkdownTestHost()
        } else if ProcessInfo.processInfo.arguments.contains("--ui-testing") &&
                  ProcessInfo.processInfo.arguments.contains("--tool-cards-ui-test") {
            ToolCardsTestHost()
        } else if ProcessInfo.processInfo.arguments.contains("--ui-testing") &&
                  ProcessInfo.processInfo.arguments.contains("--bot-cards-ui-test") {
            BotCardsTestHost()
        } else { HomeView() }
        #else
        HomeView()
        #endif
    }

    var body: some View {
        let theme = store.appearancePreferences.resolvedTheme
        let dark = theme == .dark || (theme == .system && systemScheme == .dark)
        let palette = Palette(dark: dark, terminalDark: dark || store.appearancePreferences.terminalAlwaysDark == true)
        let appLanguage = store.appearancePreferences.resolvedAppLanguage
        let resolvedLanguage = appLanguage.resolved()
        let security = BiometricSecurityManager.shared
        let locked = security.isLocked || security.needsForegroundRelock()
        let protected = security.appLockEnabled && (locked || scenePhase != .active)
        content
            .disabled(protected || store.isRestoringCache)
            .accessibilityHidden(protected)
            .background {
                if let player = simulatorPreview.nativePlayer {
                    // Keep the AVKit source attached to the window when the preview page is gone.
                    NativeSimulatorPlayerView(player: player, isInline: false)
                        .id(ObjectIdentifier(player))
                        .frame(width: 1, height: 1)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .background {
                if security.appLockEnabled {
                    AppLockWindow(locked: locked, phase: scenePhase, palette: palette, language: resolvedLanguage)
                        .frame(width: 0, height: 0)
                }
            }
            .environment(simulatorPreview)
            .overlay(alignment: .top) {
                VStack(spacing: 6) {
                    if !protected { PendingPromptLinkBanner() }
                    // Face ID can make the scene inactive without sending it to the background.
                    if store.isRemote, !locked, scenePhase != .background {
                        SecretRequestOverlay(workspace: store)
                            .id(store.connectionGeneration)
                            .accessibilityHidden(scenePhase != .active)
                    }
                }
            }
            .onAppear {
                VoiceOverlayWindow.install()
                MoshiQuickActionKind.registerShortcutItems()
            }
            .environment(\.locale, appLanguage.locale)
            .environment(\.eloLanguage, resolvedLanguage)
            .environment(\.moshiPalette, palette)
            .tint(palette.link)
            .preferredColorScheme(theme == .system ? nil : theme == .dark ? .dark : .light)
            .onChange(of: store.appearancePreferences.appLanguage, initial: true) { _, _ in
                EloL10n.setOverride(store.appearancePreferences.resolvedAppLanguage)
                BotMonitor.registerCategories()
            }
            .onChange(of: [security.appLockEnabled, security.approvalBiometricRequired]) { _, _ in
                BotMonitor.registerCategories()
            }
            .background { WorkspaceSceneServices(foreground: foreground) }
            .onChange(of: SessionNavigation.shared.requestedUplinkNodeID, initial: true) { _, nodeID in
                guard let nodeID else { return }
                Task { @MainActor in
                    SessionNavigation.shared.requestedUplinkNodeID = nil
                    if let catalog = try? await NodeCatalogStore.shared.activate(nodeID),
                       let client = try? catalog.makeClient(for: nodeID) {
                        try? await store.connect(to: client)
                        await discovery.reloadCatalog()
                        await store.refreshRemote()
                    }
                }
            }
            .onChange(of: store.macClient.map(ObjectIdentifier.init), initial: true) { _, _ in
                simulatorPreview.updateClient(store.macClient)
            }
            .onChange(of: scenePhase, initial: true) { _, phase in
                simulatorPreview.updateScenePhase(phase)
                if phase != .active {
                    let lease = OfflineWriteLease("workspace-cache")
                    Task {
                        defer { lease.finish() }
                        await store.flushPersistence()
                    }
                }
                if phase == .background {
                    foreground = false
                    BotMonitor.shared.enterBackground(store)
                    security.noteEnteredBackground()
                } else if phase == .active {
                    foreground = true
                    Task { await SessionActivity.shared.revocations.retry(using: store.macClient) }
                    WorkspaceProjectionPublisher.shared.schedule(store)
                    security.evaluateForegroundRelock()
                }
            }
    }

}

/// Keep network and publication invalidations local to this zero-size view.
private struct WorkspaceSceneServices: View {
    let foreground: Bool
    @Environment(WorkspaceStore.self) private var store
    @Environment(NodeDiscoveryCoordinator.self) private var discovery
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .task(id: foreground) {
                guard foreground else { return }
                // Workspace recovery runs independently of discovery and push registration.
                async let nodes: Void = discovery.restoreOnStartup(store: store)
                async let push: Void = discovery.syncPushTokenIfAvailable()
                _ = await (nodes, push)
            }
            .task(id: RecoveryKey(foreground: foreground, generation: store.connectionGeneration,
                                  restoring: store.isRestoringCache)) {
                guard foreground, !store.isRestoringCache else { return }
                await recoverWorkspace()
            }
            .task(id: DiscoveryStreamKey(foreground: foreground, accountKey: discovery.spaceAccountKey)) {
                guard foreground, discovery.hasSpaceAccount else { return }
                await discovery.runDiscoveryLoop(store: store)
            }
            .task(id: RecoveryKey(foreground: foreground, generation: store.connectionGeneration, restoring: store.isRestoringCache)) {
                guard foreground, store.isRemote, !store.isRestoringCache else { return }
                await store.runEventStream()
            }
            .task(id: "\(store.connectionGeneration)-\(scenePhase == .active)-\(store.capabilities.contains("mobile:notification-prefs-get"))") {
                guard scenePhase == .active, store.capabilities.contains("mobile:notification-prefs-get") else { return }
                let connection = store.connectionGeneration
                if let prefs = try? await store.fetchMobileNotificationPrefs(),
                   !Task.isCancelled, connection == store.connectionGeneration {
                    NotificationPrefsLocalCache.save(prefs)
                }
            }
            .task(id: "\(store.connectionGeneration)-\(scenePhase == .active)-\(store.capabilities.contains("mobile:git-defaults-get"))") {
                guard scenePhase == .active, store.capabilities.contains("mobile:git-defaults-get") else { return }
                let connection = store.connectionGeneration
                if let defaults = try? await store.fetchMobileGitDefaults(),
                   !Task.isCancelled, connection == store.connectionGeneration {
                    GitDefaultsLocalCache.save(defaults, for: store)
                }
            }
            .task(id: BotKey(phase: scenePhase, generation: store.connectionGeneration, instance: store.remoteInstanceID,
                             supported: store.capabilities.contains("mobile:bot-snapshot"),
                             streaming: store.isEventStreamConnected)) {
                if scenePhase == .active { await BotMonitor.shared.run(store) }
            }
            .onChange(of: store.botEventVersion) { _, _ in
                guard scenePhase == .active else { return }
                Task { await BotMonitor.shared.poll(store, forEvent: true) }
            }
            .onChange(of: WorkspaceProjectionPublisher.Revision(store), initial: true) { _, _ in
                guard scenePhase == .active else { return }
                WorkspaceProjectionPublisher.shared.schedule(store)
            }
    }

    private struct RecoveryKey: Equatable {
        let foreground: Bool
        let generation: UUID
        let restoring: Bool
    }

    private struct BotKey: Equatable {
        let phase: ScenePhase
        let generation: UUID
        let instance: String?
        let supported: Bool
        let streaming: Bool
    }

    private func recoverWorkspace() async {
        let generation = store.connectionGeneration
        let client = store.macClient
        // An Uplink channel has to be awake before the first request.
        // resumeForeground() on a Mac already probes the direct route.
        if client?.isUplink == true { try? await client?.resumeForeground() }
        guard !Task.isCancelled, generation == store.connectionGeneration else { return }
        // Direct route discovery may need a network timeout. Let an existing
        // relay carry the initial snapshot in the meantime.
        async let probe: Void? = client?.isUplink == false ? client?.probeDirectNow() : nil
        while !Task.isCancelled, generation == store.connectionGeneration {
            await store.refreshRemote()
            guard !Task.isCancelled, generation == store.connectionGeneration else { break }
            WorkspaceProjectionPublisher.shared.schedule(store)
            await discovery.refreshMacSpaceStatus(store: store)
            guard !Task.isCancelled, generation == store.connectionGeneration else { break }
            if store.connectionError != nil && !store.isUplink {
                await discovery.evaluateOfflineMacFailover(store: store)
            }
            try? await Task.sleep(for: .seconds(store.isEventStreamConnected ? 30 : 4))
        }
        _ = await probe
    }

    private struct DiscoveryStreamKey: Equatable {
        let foreground: Bool
        let accountKey: String
    }
}

import SwiftUI
import MoshiCore

struct PreviewHubView: View {
    var initialHostID: String = ""
    var body: some View {
        List {
            NavigationLink { HostPreviewView(initialHostID: initialHostID) } label: { Label("网页预览", systemImage: "globe") }
            NavigationLink { SimulatorPreviewView() } label: { Label("实时画面", systemImage: "macwindow.on.rectangle") }
        }.navigationTitle("预览").navigationBarTitleDisplayMode(.inline)
    }
}

struct SimulatorPreviewView: View {
    private enum Target: Hashable {
        case ios, macOS

        var kind: LiveScreenKind { self == .macOS ? .macWindow : .iosSimulator }
    }

    @Environment(WorkspaceStore.self) private var store
    @Environment(SimulatorPreviewSession.self) private var session
    @Environment(\.moshiPalette) private var palette
    @Environment(\.scenePhase) private var scenePhase
    @State private var viewID = UUID()
    @State private var target = Target.ios
    @State private var devices: [SessionSimulatorController.Device] = []
    @State private var permissions = LiveScreenPermissions.unknown
    @State private var refreshing = false
    @State private var refreshID = 0
    @State private var listError: String?

    private var loading: Bool { refreshing || session.opening }
    private var supportsDirect: Bool { store.capabilities.contains("mobile:simulator-direct") }

    var body: some View {
        VStack(spacing: 0) {
            Picker("画面来源", selection: $target) {
                Text("iOS 模拟器").tag(Target.ios)
                Text("Mac 应用窗口").tag(Target.macOS)
            }.pickerStyle(.segmented).padding(.horizontal, 16).padding(.vertical, 8)

            if target == .macOS, !permissions.screenRecording || !permissions.accessibility {
                LiveScreenPermissionsBanner(permissions: permissions)
                    .padding(.horizontal, 16).padding(.bottom, 8)
            }
            if let player = session.nativePlayer {
                NativeSimulatorPlayerView(player: player)
                    .id(ObjectIdentifier(player))
                    .overlay {
                        if !player.hasFrame { ProgressView("正在连接画面…").tint(.white).foregroundStyle(.white) }
                    }
                nativeControls(player)
            } else if let url = session.bridge.url {
                LocalPreviewWebView(url: url, cookie: session.bridge.cookieValue)
            } else {
                let targets = devices.filter { $0.kind == target.kind }
                List {
                    ForEach(targets) { device in
                        Button {
                            if let client = store.macClient {
                                session.open(deviceID: device.id, client: client, useNative: true,
                                             supportsDirect: supportsDirect, isDesktopMode: target == .macOS,
                                             capabilities: store.capabilities)
                            }
                        } label: {
                            LiveScreenDeviceLabel(device: device)
                        }.disabled(loading)
                    }
                    if targets.isEmpty && !loading {
                        if target == .macOS {
                            ContentUnavailableView {
                                Label("没有可预览的应用窗口", systemImage: "macwindow")
                            } description: {
                                Text("在 Mac 上允许 ELO 录制屏幕，打开要查看的应用窗口后刷新。")
                            } actions: {
                                Button("刷新列表", systemImage: "arrow.clockwise") { refreshID += 1 }
                                    .buttonStyle(.bordered)
                            }.listRowBackground(Color.clear).listRowSeparator(.hidden)
                        } else {
                            Text("先在 Mac 启动要预览的 iOS 模拟器，再刷新列表。").foregroundStyle(.secondary)
                        }
                    }
                    if loading { ProgressView() }
                    if let error = session.error ?? listError ?? session.bridge.error { ErrorText(text: error) }
                    if target == .ios || !targets.isEmpty {
                        Text(previewHint).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }.navigationTitle("实时画面").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if session.hasActiveStream {
                    if let player = session.nativePlayer {
                        Button("画中画", systemImage: player.isPiPActive ? "pip.exit" : "pip.enter") { player.togglePiP() }
                            .disabled(player.isPiPStarting || (!player.isPiPActive && (!player.isPiPPossible || !player.hasFrame)))
                        Menu("预览选项", systemImage: "ellipsis.circle") {
                            Button("切换到网页预览", systemImage: "globe") { session.switchToWebPreview() }
                                .disabled(player.keepsStreamInBackground)
                        }
                    }
                    Button("关闭预览") { session.stop() }
                } else { Button("刷新", systemImage: "arrow.clockwise") { refreshID += 1 }.disabled(loading) }
            }
            .task(id: scenePhase == .background || session.hasActiveStream ? nil : refreshID) {
                guard scenePhase != .background, !session.hasActiveStream else { return }
                await refresh()
            }
            .onChange(of: store.macClient.map(ObjectIdentifier.init)) { _, _ in
                devices = []
                permissions = .unknown
                listError = nil
                refreshID += 1
            }
            .onChange(of: target) { _, _ in
                // Restoring a Mac PiP into a new view also restores its selected segment.
                if session.nativePlayer?.isDesktopMode == (target == .macOS) { return }
                session.stop()
                session.clearError()
                refreshID += 1
            }
            .onAppear {
                if let player = session.nativePlayer { target = player.isDesktopMode ? .macOS : .ios }
                session.appear(viewID)
            }
            .onDisappear { session.disappear(viewID) }
            .onChange(of: session.bridge.url) { previous, current in
                if previous != nil, current == nil, session.hasActiveStream {
                    session.stop(error: session.bridge.error)
                }
            }
    }

    private var previewHint: String {
        guard supportsDirect else { return "画面来自已连接的 Mac，退出页面后停止传输。" }
        let controls = target == .ios ? "可点击和滑动模拟器画面。" : "双指缩放窗口，可用直触或触控板操作。"
        return controls + "开启画中画后，可在其他页面继续观看。"
    }

    @ViewBuilder private func nativeControls(_ player: NativeSimulatorPlayer) -> some View {
        if player.isDesktopMode {
            @Bindable var player = player
            LiveScreenDesktopKeyBar(
                pointerMode: $player.pointerMode, zoomScale: $player.zoomScale,
                onResetZoom: player.resetZoom, onSendText: player.sendText,
                onSendKey: player.sendKey, onRightClick: { player.sendRightClick() },
                onScroll: { player.sendScroll(dx: $0, dy: $1) }, dark: palette.dark
            )
            if let error = player.inputError { ErrorText(text: error) }
        } else {
            HStack {
                Button("主屏幕", systemImage: "house") { player.sendInput(["button": .string("home")]) }
                if let error = player.inputError { ErrorText(text: error) }
                Spacer()
            }.padding()
        }
    }

    private func refresh() async {
        let request = refreshID
        let client = store.macClient
        refreshing = true; listError = nil
        defer { if request == refreshID { refreshing = false } }
        do {
            guard let client else { throw MacError.disconnected }
            let result = try await client.mobileFeature(.simulatorList)
            try Task.checkCancellation()
            guard request == refreshID, store.macClient === client else { return }
            permissions = LiveScreenPermissions.parse(result)
            devices = result["devices"].array.compactMap(SessionSimulatorController.Device.parse)
        } catch {
            if !Task.isCancelled && request == refreshID && store.macClient === client {
                listError = "无法读取预览列表：\(error.localizedDescription)"
            }
        }
    }
}

@Observable @MainActor
final class SimulatorPreviewSession {
    private struct ActiveStream {
        let id: String
        let client: MacClient
    }

    private(set) var bridge = HostPreviewBridge()
    private(set) var nativePlayer: NativeSimulatorPlayer?
    private(set) var opening = false
    private(set) var error: String?
    private(set) var restoreRequest: UUID?
    var hasActiveStream: Bool { activeStream != nil }
    var isViewVisible: Bool { visibleViewID != nil }

    private var activeStream: ActiveStream?
    @ObservationIgnored private var client: MacClient?
    @ObservationIgnored private var scenePhase = ScenePhase.inactive
    private var visibleViewID: UUID?
    @ObservationIgnored private var openGeneration = UUID()
    @ObservationIgnored private var heartbeat: Task<Void, Never>?
    @ObservationIgnored private var openingTask: Task<Void, Never>?
    @ObservationIgnored private var closeTask: (task: Task<Void, Never>, client: MacClient)?
    @ObservationIgnored private var restoreCompletion: (@Sendable (Bool) -> Void)?
    @ObservationIgnored private var restoreTimeout: Task<Void, Never>?

    deinit {
        heartbeat?.cancel()
        restoreTimeout?.cancel()
        restoreCompletion?(false)
    }

    func updateClient(_ client: MacClient?) {
        guard self.client !== client else { return }
        stop()
        clearError()
        self.client = client
    }

    func updateScenePhase(_ phase: ScenePhase) {
        scenePhase = phase
        if phase == .background { nativePlayer?.prepareForBackground() }
        reconcileLifecycle()
    }

    func appear(_ viewID: UUID) {
        visibleViewID = viewID
        nativePlayer?.setInlineVisible(true)
        reconcileLifecycle()
    }

    func disappear(_ viewID: UUID) {
        guard visibleViewID == viewID else { return }
        visibleViewID = nil
        nativePlayer?.setInlineVisible(false)
        reconcileLifecycle()
    }

    func clearError() {
        error = nil
        bridge.error = nil
    }

    private func beginRestore(_ completion: @escaping @Sendable (Bool) -> Void) {
        restoreCompletion?(false)
        restoreCompletion = completion
        restoreRequest = UUID()
        // A dismissed navigation destination may never acknowledge the restore.
        restoreTimeout?.cancel()
        restoreTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            guard let self, restoreRequest != nil else { return }
            cancelRestore()
            reconcileLifecycle()
        }
        reconcileLifecycle()
    }

    private func cancelRestore() {
        restoreTimeout?.cancel()
        restoreTimeout = nil
        let completion = restoreCompletion
        restoreCompletion = nil
        restoreRequest = nil
        nativePlayer?.finishPiPRestore()
        completion?(false)
    }

    private func reconcileLifecycle() {
        if isViewVisible, let completion = restoreCompletion {
            restoreCompletion = nil
            completion(true)
        }
        // AVKit can finish stopping PiP before the scene becomes active.
        if restoreRequest != nil, restoreCompletion == nil, isViewVisible, scenePhase == .active,
           let player = nativePlayer, !player.hasActivePiP {
            cancelRestore()
        }
        if (opening || hasActiveStream) && shouldStopSimulatorSession(
            scenePhaseIsBackground: scenePhase == .background,
            isPiPActive: nativePlayer?.hasActivePiP == true,
            isPiPStarting: nativePlayer?.hasPendingPiPStart == true,
            isRestoringFromPiP: nativePlayer?.isRestoringFromPiP == true,
            isViewVisible: isViewVisible
        ) {
            stop()
        }
    }

    func open(deviceID: String, client: MacClient, useNative: Bool, supportsDirect: Bool, isDesktopMode: Bool = false,
              capabilities: [String] = []) {
        guard !opening, activeStream == nil, isViewVisible, scenePhase != .background else { return }
        updateClient(client)
        clearError()
        let attempt = UUID()
        openGeneration = attempt
        opening = true
        let previousOpen = openingTask
        let previousClose = closeTask?.client === client ? closeTask?.task : nil
        let attemptBridge = HostPreviewBridge()
        bridge = attemptBridge
        openingTask = Task { @MainActor in
            defer { if openGeneration == attempt { opening = false; openingTask = nil } }
            do {
                if let previousOpen { await previousOpen.value }
                if let previousClose { await previousClose.value }
                guard openGeneration == attempt, self.client === client else { return }
                // Let the RPC finish so a late simulatorID can be closed cleanly.
                let result = try await client.mobileFeature(.simulatorOpen, input: [
                    "deviceID": .string(deviceID), "requestId": .string(UUID().uuidString),
                    "profile": .string(client.credentials.relay != nil ? "relay" : "default")])
                guard let id = result["simulatorID"].string, !id.isEmpty else { throw MacError.invalidResponse }
                guard openGeneration == attempt, self.client === client else {
                    _ = try? await client.mobileFeature(.simulatorClose, input: ["simulatorID": .string(id)])
                    return
                }
                activeStream = ActiveStream(id: id, client: client)
                let input = SimulatorSessionInput(desktop: isDesktopMode, legacy: !capabilities.contains("mobile:simulator-rtc"))
                if useNative && supportsDirect {
                    let player = NativeSimulatorPlayer(client: client, simulatorID: id, isDesktopMode: isDesktopMode,
                                                       peer: SimulatorPlayback.peer(client: client, capabilities: capabilities),
                                                       sessionInput: input)
                    player.onFatalError = { [weak self] in self?.stop(error: $0) }
                    player.onPiPLifecycleChange = { [weak self] in self?.reconcileLifecycle() }
                    player.onPiPRestore = { [weak self] completion in
                        if let self { beginRestore(completion) } else { completion(false) }
                    }
                    nativePlayer = player
                    player.setInlineVisible(isViewVisible)
                    player.start()
                } else {
                    try await attemptBridge.startSimulator(client: client, id: id, opened: result,
                                                           supportsDirect: supportsDirect, input: input)
                }
                guard openGeneration == attempt, self.client === client else {
                    attemptBridge.stop()
                    return
                }
                heartbeat = Task { @MainActor [weak self] in
                    while !Task.isCancelled {
                        do {
                            try await Task.sleep(for: .seconds(30))
                            guard let self, openGeneration == attempt, self.client === client else { return }
                            _ = try await client.mobileFeature(.simulatorKeepalive, input: ["simulatorID": .string(id)])
                        } catch {
                            if !Task.isCancelled, let self, openGeneration == attempt, self.client === client {
                                if SimulatorPlayback.canContinue(after: error, player: nativePlayer) { continue }
                                stop(error: error.localizedDescription)
                            }
                            return
                        }
                    }
                }
            } catch {
                if openGeneration == attempt, self.client === client {
                    stop(error: error.localizedDescription)
                } else {
                    attemptBridge.stop()
                }
            }
        }
    }

    func switchToWebPreview() {
        guard let stream = activeStream, let player = nativePlayer, !player.keepsStreamInBackground, !player.isRestoringFromPiP else { return }
        player.prepareWebHandoff { [weak self, weak player] in
            guard let self, let player, self.nativePlayer === player else { return }
            self.openWebPreview(stream: stream, player: player)
        }
    }

    private func openWebPreview(stream: ActiveStream, player: NativeSimulatorPlayer) {
        let attempt = openGeneration
        let attemptBridge = bridge
        player.stop()
        nativePlayer = nil
        opening = true
        openingTask = Task { @MainActor in
            defer { if openGeneration == attempt { opening = false; openingTask = nil } }
            do {
                try await attemptBridge.startDirectSimulator(client: stream.client, simulatorID: stream.id, input: player.sessionInput)
                if openGeneration != attempt { attemptBridge.stop() }
            } catch {
                if openGeneration == attempt {
                    stop(error: error.localizedDescription)
                }
            }
        }
    }

    func stop(error message: String? = nil) {
        if let message { error = message }
        cancelRestore()
        openGeneration = UUID()
        opening = false
        heartbeat?.cancel(); heartbeat = nil
        let stream = activeStream
        activeStream = nil
        nativePlayer?.stop()
        nativePlayer = nil
        bridge.stop()
        if let stream {
            let close = Task { _ = try? await stream.client.mobileFeature(.simulatorClose, input: ["simulatorID": .string(stream.id)]) }
            closeTask = (close, stream.client)
        }
    }
}

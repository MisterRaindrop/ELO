import AVFoundation
import SwiftUI
import UIKit
import WebKit
import MoshiCore

struct SimulatorUIAnnotation: Identifiable, Equatable, Sendable {
    let id = UUID()
    let number: Int
    let deviceName: String
    let x: Double
    let y: Double
    var kind: LiveScreenKind = .iosSimulator
    var inspection: LiveScreenInspection? = nil

    var label: String { "区域 \(number)" }
}

@Observable @MainActor final class SessionSimulatorController {
    enum EdgeSide: Equatable { case left, right }

    enum Layout: Equatable {
        case off, pip, stashed(EdgeSide), split, expanded

        var isInteractive: Bool { self == .expanded || self == .split }
    }

    enum Corner {
        case topLeft, topRight, bottomLeft, bottomRight

        var isLeft: Bool { self == .topLeft || self == .bottomLeft }
        var isTop: Bool { self == .topLeft || self == .topRight }
    }

    struct Device: Identifiable, Equatable {
        let id: String
        let name: String
        var kind: LiveScreenKind = .iosSimulator
        var appName: String? = nil
        var windowTitle: String? = nil
        var bundleID: String? = nil
        var width: Int? = nil
        var height: Int? = nil
        var supportsCDP: Bool = false

        static func parse(_ info: JSONValue) -> Device? {
            guard let id = info["id"].string, !id.isEmpty else { return nil }
            let isMac = info["kind"].string?.lowercased() == "macos" || info["platform"].string?.lowercased() == "macos"
            if !isMac, let state = info["state"].string, state.lowercased() != "booted" { return nil }

            let app = info["appName"].string
            let title = info["windowTitle"].string
            let fallback = [app, title].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " — ")
            let windowName = fallback.isEmpty ? "Mac 应用窗口" : fallback
            let name = info["name"].string ?? (isMac ? windowName : "iOS 模拟器")
            return Device(id: id, name: name, kind: isMac ? .macWindow : .iosSimulator,
                          appName: app, windowTitle: title, bundleID: info["bundleID"].string,
                          width: info["width"].number.flatMap(Int.init(exactly:)),
                          height: info["height"].number.flatMap(Int.init(exactly:)),
                          supportsCDP: info["supportsCDP"].bool)
        }
    }

    enum Connection: Equatable {
        case idle, loading, choose([Device]), empty, failed(String), streaming(Device)
    }

    private(set) var layout = Layout.off
    private(set) var connection = Connection.idle
    private(set) var pickMode = false
    private(set) var queuedAnnotations: [SimulatorUIAnnotation] = []
    private(set) var selection: SimulatorUIAnnotation?
    private(set) var isSubmitting = false
    private(set) var submissionError: String?
    private(set) var screen = CGRect.zero
    private(set) var screenAspect: CGFloat = 360.0 / 760.0
    private(set) var permissions = LiveScreenPermissions.unknown
    private(set) var activeDevice: Device?
    var isMacWindow: Bool { activeDevice?.kind == .macWindow }
    var pointerMode: LiveScreenPointerMode = .direct
    var zoomScale: CGFloat = 1.0
    var panOffset: CGSize = .zero
    var cursorPosition: CGPoint = CGPoint(x: 0.5, y: 0.5)
    private(set) var desktopInputError: String?
    var corner = Corner.topRight

    private var bridge = HostPreviewBridge()
    var url: URL? { bridge.url }
    var cookie: String { bridge.cookieValue }
    var bridgeFailure: String? { url == nil ? bridge.error : nil }
    var bridgeWarning: String? { url != nil ? bridge.error : nil }
    var isActive: Bool { layout != .off }
    private(set) var nativePlayer: NativeSimulatorPlayer?
    private var sessionInput = SimulatorSessionInput(desktop: true, legacy: true)
    var hasSurface: Bool { nativePlayer != nil || url != nil }
    var isLive: Bool { (nativePlayer?.hasFrame ?? (url != nil)) && !screen.isEmpty }
    var stashedSide: EdgeSide? { if case .stashed(let side) = layout { side } else { nil } }

    typealias SimulatorRequest = @MainActor (MacClient, MobileFeature, JSONValue) async throws -> JSONValue

    @ObservationIgnored private let call: SimulatorRequest
    @ObservationIgnored private weak var webView: WKWebView?
    @ObservationIgnored private var stream: (id: String, client: MacClient)?
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var sessionScope = UUID()
    @ObservationIgnored private var listTask: Task<JSONValue, Error>?
    @ObservationIgnored private var startup: (task: Task<Void, Never>, client: MacClient)?
    @ObservationIgnored private var closing: (task: Task<Void, Never>, client: MacClient)?
    @ObservationIgnored private var heartbeat: Task<Void, Never>?
    @ObservationIgnored private var desktopInputTask: Task<Void, Never>?
    @ObservationIgnored private var pendingDesktopInput: [[String: JSONValue]] = []
    @ObservationIgnored private var selectionTimer: Task<Void, Never>?
    @ObservationIgnored private var inspectionTasks: [UUID: Task<Void, Never>] = [:] {
        didSet { if inspectionTasks.isEmpty { inspectionCompletion?.finish() } }
    }
    @ObservationIgnored private var inspectionCompletion: AsyncStream<Void>.Continuation?
    @ObservationIgnored private var snapshotTasks: [UUID: Task<Data?, Never>] = [:]
    @ObservationIgnored private var snapshotData: [UUID: Data] = [:]
    @ObservationIgnored private var snapshotOrder: [UUID] = []
    @ObservationIgnored private var nextNumber = 1
    @ObservationIgnored private var uploadedSnapshot: (id: UUID, path: String)?
    private static let maxRetainedSnapshots = 3

    init(call: @escaping SimulatorRequest = { try await $0.mobileFeature($1, input: $2) }) {
        self.call = call
    }

    func activate(store: WorkspaceStore) {
        if isActive { setLayout(.expanded); return }
        setLayout(.expanded)
        connect(store: store)
    }

    func refresh(store: WorkspaceStore) {
        guard isActive, connection != .loading, stream == nil else { return }
        connect(store: store)
    }

    func open(_ device: Device, store: WorkspaceStore) {
        guard isActive, case .choose(let devices) = connection, devices.contains(device) else { return }
        connect(store: store, device: device)
    }

    private func connect(store: WorkspaceStore, device chosen: Device? = nil) {
        guard let client = store.macClient else { connection = .failed("请先连接 Mac"); return }
        connection = .loading
        let attempt = UUID()
        generation = attempt
        listTask?.cancel()
        listTask = nil
        let previousStartup = startup?.client === client ? startup?.task : nil
        let previousClose = closing?.client === client ? closing?.task : nil
        let attemptBridge = HostPreviewBridge()
        bridge = attemptBridge

        let task = Task {
            defer { if generation == attempt { startup = nil; listTask = nil } }
            await Self.awaitBounded(previousStartup, seconds: 2)
            await Self.awaitBounded(previousClose, seconds: 2)
            guard generation == attempt, store.macClient === client else { return }
            do {
                let device: Device
                if let chosen {
                    device = chosen
                } else {
                    let catalogTask = Task<JSONValue, Error> {
                        try await call(client, .simulatorList, [:])
                    }
                    listTask = catalogTask
                    let result = try await catalogTask.value
                    guard generation == attempt, store.macClient === client else { return }
                    listTask = nil
                    permissions = LiveScreenPermissions.parse(result)
                    guard case .array(let listed) = result["devices"] else { throw MacError.invalidResponse }
                    let devices = listed.compactMap(Device.parse)
                    guard devices.count == 1, let only = devices.first else {
                        connection = devices.isEmpty ? .empty : .choose(devices)
                        return
                    }
                    device = only
                }

                activeDevice = device
                if device.kind == .macWindow, let width = device.width, let height = device.height, width > 0, height > 0 {
                    screenAspect = CGFloat(width) / CGFloat(height)
                } else {
                    screenAspect = device.kind == .macWindow ? 16.0 / 10.0 : 360.0 / 760.0
                }

                // Let the RPC return its ID even after stop. Cancelling the
                // network task here would lose the only handle to the Mac stream.
                let result = try await call(client, .simulatorOpen, [
                    "deviceID": .string(device.id), "requestId": .string(UUID().uuidString)])
                guard let id = result["simulatorID"].string, !id.isEmpty else { throw MacError.invalidResponse }
                guard generation == attempt, store.macClient === client else {
                    _ = try? await call(client, .simulatorClose, ["simulatorID": .string(id)])
                    return
                }
                stream = (id, client)
                let direct = store.capabilities.contains("mobile:simulator-direct")
                sessionInput = SimulatorSessionInput(desktop: isMacWindow, legacy: !store.capabilities.contains("mobile:simulator-rtc"))
                if direct, let peer = SimulatorPlayback.peer(client: client, capabilities: store.capabilities) {
                    let player = NativeSimulatorPlayer(client: client, simulatorID: id, isDesktopMode: isMacWindow,
                                                       peer: peer, sessionInput: sessionInput, usesOverlayViewport: true)
                    player.onFatalError = { [weak self] message in
                        guard self?.generation == attempt else { return }
                        self?.fail(message)
                    }
                    nativePlayer = player
                    player.setInlineVisible(true)
                    player.start()
                } else {
                    try await attemptBridge.startSimulator(client: client, id: id, opened: result,
                                                           supportsDirect: direct, input: sessionInput)
                }
                guard generation == attempt, store.macClient === client else {
                    attemptBridge.stop()
                    return
                }
                connection = .streaming(device)
                heartbeat = Task { [weak self, call] in
                    while !Task.isCancelled {
                        do {
                            try await Task.sleep(for: .seconds(30))
                            guard let self, self.generation == attempt else { return }
                            _ = try await call(client, .simulatorKeepalive, ["simulatorID": .string(id)])
                        } catch {
                            guard !Task.isCancelled, let self, self.generation == attempt else { return }
                            if SimulatorPlayback.canContinue(after: error, player: self.nativePlayer) { continue }
                            self.fail(error.localizedDescription)
                            return
                        }
                    }
                }
            } catch {
                if generation == attempt, store.macClient === client { fail(error.localizedDescription) }
                else { attemptBridge.stop() }
            }
        }
        startup = (task, client)
    }

    private static func awaitBounded(_ task: Task<Void, Never>?, seconds: Int) async {
        guard let task else { return }
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await task.value }
            group.addTask { try? await Task.sleep(for: .seconds(seconds)) }
            _ = await group.next()
            group.cancelAll()
        }
    }

    func stop() {
        setLayout(.off)
    }

    func macChanged() {
        sessionScope = UUID()
        stop()
        clearAnnotations()
        submissionError = nil
    }

    func setLayout(_ next: Layout) {
        guard next != layout else { return }
        layout = next
        if !next.isInteractive { endPicking() }
        if next == .off {
            disconnectStream()
            permissions = .unknown
            connection = .idle
        }
    }

    func restorePiP() {
        guard let side = stashedSide else { return }
        corner = side == .left ? .topLeft : .topRight
        setLayout(.pip)
    }

    func toggleFromToolbar() {
        switch layout {
        case .pip, .stashed: setLayout(.expanded)
        case .split, .expanded: setLayout(.pip)
        case .off: break
        }
    }

    func fail(_ message: String) {
        guard isActive else { return }
        endPicking()
        disconnectStream()
        connection = .failed(message)
    }

    private func disconnectStream() {
        generation = UUID()
        listTask?.cancel()
        listTask = nil
        heartbeat?.cancel()
        heartbeat = nil
        cancelInspections()
        desktopInputTask?.cancel()
        desktopInputTask = nil
        pendingDesktopInput.removeAll()
        desktopInputError = nil
        activeDevice = nil
        pointerMode = .direct
        cursorPosition = CGPoint(x: 0.5, y: 0.5)
        resetDesktopViewport()
        for task in snapshotTasks.values { task.cancel() }
        snapshotTasks.removeAll()
        nativePlayer?.stop()
        nativePlayer = nil
        bridge.stop()
        screen = .zero
        webView = nil
        if let stream {
            self.stream = nil
            let closeTask = Task { [call] in
                _ = try? await call(stream.client, .simulatorClose, ["simulatorID": .string(stream.id)])
            }
            closing = (closeTask, stream.client)
        }
    }

    func setSnapshotView(_ view: WKWebView) {
        webView = view
    }

    func setScreen(_ rect: CGRect, aspect: CGFloat? = nil) {
        let frame = rect.isNull ? .zero : rect
        if frame != screen { screen = frame }
        if let aspect, aspect != screenAspect, aspect > 0.1, aspect < 10 { screenAspect = aspect }
    }

    func resetDesktopViewport() {
        zoomScale = 1
        panOffset = .zero
    }

    func sendDesktopInput(_ event: [String: JSONValue]) {
        guard isMacWindow, let stream else { return }
        if let nativePlayer {
            nativePlayer.sendInput(event)
            return
        }
        let type = event["type"]?.string
        // Preserve gesture order across RPCs. A newer pointer position supersedes
        // only an unsent position of the same kind, never a press or release.
        if (type == "hover" || type == "move"), pendingDesktopInput.last?["type"]?.string == type {
            pendingDesktopInput[pendingDesktopInput.count - 1] = event
        } else {
            guard pendingDesktopInput.count < (type == "end" || type == "cancel" ? 64 : 63) else {
                desktopInputError = "操作积压，请稍后重试。"
                return
            }
            pendingDesktopInput.append(event)
        }
        guard desktopInputTask == nil else { return }
        desktopInputTask = Task { [weak self, call] in
            defer { if !Task.isCancelled { self?.desktopInputTask = nil } }
            while !Task.isCancelled, let self, !pendingDesktopInput.isEmpty {
                let event = pendingDesktopInput.removeFirst()
                guard let packet = sessionInput.sequencer.make(event),
                      case .object(var input) = sessionInput.payload(packet) else { continue }
                input["simulatorID"] = .string(stream.id)
                input["requestId"] = .string(UUID().uuidString)
                do {
                    _ = try await call(stream.client, .simulatorInput, .object(input))
                    if !Task.isCancelled { desktopInputError = nil }
                } catch {
                    guard !Task.isCancelled else { return }
                    if SimulatorRTCError.isTerminal(error) { fail("画面已关闭，请重新打开预览。"); return }
                    desktopInputError = "Mac 窗口操作未送达，请重试。"
                }
            }
        }
    }

    func togglePicking() {
        guard layout.isInteractive, !isSubmitting else { return }
        if pickMode { endPicking() } else { pickMode = true }
    }

    private func endPicking() {
        pickMode = false
        selection = nil
        selectionTimer?.cancel()
        selectionTimer = nil
    }

    @discardableResult
    func queueSelection(at point: CGPoint, deviceName: String) -> SimulatorUIAnnotation? {
        guard pickMode, layout.isInteractive, !isSubmitting,
              (0...1).contains(point.x), (0...1).contains(point.y) else { return nil }
        let annotation = SimulatorUIAnnotation(number: nextNumber, deviceName: deviceName, x: point.x, y: point.y,
                                               kind: activeDevice?.kind ?? .iosSimulator)
        nextNumber += 1
        queuedAnnotations.append(annotation)
        selection = annotation
        selectionTimer?.cancel()
        selectionTimer = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(950)) } catch { return }
            self?.selection = nil
        }
        if isMacWindow, let activeStream = stream {
            inspectionTasks[annotation.id] = Task { [weak self, call] in
                defer { self?.inspectionTasks[annotation.id] = nil }
                guard !Task.isCancelled,
                      let result = try? await call(activeStream.client, .simulatorInspect, [
                          "simulatorID": .string(activeStream.id), "x": .number(point.x), "y": .number(point.y)
                      ]),
                      !Task.isCancelled, let self,
                      let index = queuedAnnotations.firstIndex(where: { $0.id == annotation.id }) else { return }
                queuedAnnotations[index].inspection = LiveScreenInspection.parse(result)
                if selection?.id == annotation.id { selection = queuedAnnotations[index] }
            }
        }
        if let nativePlayer, let image = nativePlayer.captureCurrentFrameImage() {
            snapshotOrder.append(annotation.id)
            pruneSnapshotCache()
            snapshotTasks[annotation.id] = Task { [weak self] in
                defer { self?.snapshotTasks[annotation.id] = nil }
                guard let data = await Self.annotatedJPEG(image, at: annotation), !Task.isCancelled,
                      let self, self.snapshotOrder.contains(annotation.id) else { return nil }
                self.snapshotData[annotation.id] = data
                return data
            }
        } else if let webView, !screen.isEmpty {
            let bounds = webView.bounds
            let rect = CGRect(x: screen.minX * bounds.width, y: screen.minY * bounds.height,
                              width: screen.width * bounds.width, height: screen.height * bounds.height)
            snapshotOrder.append(annotation.id)
            pruneSnapshotCache()
            snapshotTasks[annotation.id] = Task { [weak self, weak webView] in
                defer { self?.snapshotTasks[annotation.id] = nil }
                guard let webView, let image = await Self.snapshot(webView, rect: rect),
                      let data = await Self.annotatedJPEG(image, at: annotation), !Task.isCancelled,
                      let self, self.snapshotOrder.contains(annotation.id) else { return nil }
                self.snapshotData[annotation.id] = data
                return data
            }
        }
        return annotation
    }

    private func pruneSnapshotCache() {
        while snapshotOrder.count > Self.maxRetainedSnapshots {
            let evicted = snapshotOrder.removeFirst()
            snapshotTasks.removeValue(forKey: evicted)?.cancel()
            snapshotData.removeValue(forKey: evicted)
        }
    }

    func removeAnnotation(_ id: UUID) {
        guard !isSubmitting else { return }
        queuedAnnotations.removeAll { $0.id == id }
        inspectionTasks.removeValue(forKey: id)?.cancel()
        snapshotTasks.removeValue(forKey: id)?.cancel()
        snapshotData.removeValue(forKey: id)
        snapshotOrder.removeAll { $0 == id }
        if uploadedSnapshot?.id == id { uploadedSnapshot = nil }
        submissionError = nil
        if selection?.id == id { selection = nil }
    }

    private func cancelInspections() {
        for task in inspectionTasks.values { task.cancel() }
        inspectionTasks.removeAll()
    }

    private func waitForInspections(until deadline: ContinuousClock.Instant) async {
        guard !inspectionTasks.isEmpty, .now < deadline else { return }
        // A task group awaiting task.value would still join a stalled RPC after
        // cancellation. Signal the submitter independently of the RPC lifetime.
        let (completion, signal) = AsyncStream<Void>.makeStream()
        inspectionCompletion = signal
        let timeout = Task {
            try? await Task.sleep(until: deadline, tolerance: .zero, clock: .continuous)
            signal.finish()
        }
        defer {
            timeout.cancel()
            inspectionCompletion = nil
        }
        for await _ in completion {}
    }

    private static func snapshot(_ view: WKWebView, rect: CGRect) async -> UIImage? {
        guard !Task.isCancelled, !rect.isEmpty else { return nil }
        let configuration = WKSnapshotConfiguration()
        configuration.rect = rect
        configuration.snapshotWidth = 660
        configuration.afterScreenUpdates = false
        return try? await view.takeSnapshot(configuration: configuration)
    }

    @concurrent static func annotatedJPEG(_ image: UIImage, at annotation: SimulatorUIAnnotation) async -> Data? {
        guard !Task.isCancelled else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let bounds = CGRect(origin: .zero, size: image.size)
        let center = CGPoint(x: bounds.width * annotation.x, y: bounds.height * annotation.y)
        let result = UIGraphicsImageRenderer(size: image.size, format: format).image { _ in
            image.draw(in: bounds)
            let ring = UIBezierPath(ovalIn: CGRect(x: center.x - 13, y: center.y - 13, width: 26, height: 26))
            UIColor.white.setStroke()
            ring.lineWidth = 7
            ring.stroke()
            UIColor.systemBlue.setStroke()
            ring.lineWidth = 4
            ring.stroke()
        }
        guard !Task.isCancelled else { return nil }
        return result.jpegData(compressionQuality: 0.85)
    }

    static func prompt(text: String, annotations: [SimulatorUIAnnotation],
                       snapshot: (annotation: SimulatorUIAnnotation, path: String)? = nil) -> String {
        guard !annotations.isEmpty else { return text }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let source: String
        let header: String
        if annotations.allSatisfy({ $0.kind == .iosSimulator }) {
            source = "模拟器"
            header = "模拟器 UI 标注（坐标已归一化，原点在画面左上角）"
        } else if annotations.allSatisfy({ $0.kind == .macWindow }) {
            source = "Mac 窗口"
            header = "Mac 窗口 UI 标注（坐标已归一化，原点在窗口左上角）"
        } else {
            source = "实时画面"
            header = "实时画面 UI 标注（坐标已归一化，原点在各自画面左上角）"
        }
        var lines = [trimmed.isEmpty ? "请检查并优化以下\(source) UI 区域。" : trimmed, "", header]
        for annotation in annotations {
            let x = String(format: "%.3f", locale: Locale(identifier: "en_US_POSIX"), annotation.x)
            let y = String(format: "%.3f", locale: Locale(identifier: "en_US_POSIX"), annotation.y)
            lines.append("- \(annotation.label) · \(annotation.deviceName) · x=\(x), y=\(y)")
            if let inspection = annotation.inspection {
                lines.append(contentsOf: inspection.promptDetailLines().map { "  \($0)" })
            }
        }
        if let snapshot { lines.append("最新画面（\(snapshot.annotation.label)）：\(snapshot.path)") }
        return lines.joined(separator: "\n")
    }

    func canSubmit(_ draft: String, hasAttachments: Bool = false, agent: AgentSessionModel, store: WorkspaceStore, sessionID: String) -> Bool {
        guard !isSubmitting, !agent.transcript.identity.isEmpty, store.session(sessionID) != nil,
              hasAttachments || !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !queuedAnnotations.isEmpty else { return false }
        return shouldQueue(agent: agent, store: store, sessionID: sessionID) ? agent.canQueue(store: store) : !agent.sending
    }

    @discardableResult
    func submit(draft: Binding<String>, quotedPaths: [String] = [], agent: AgentSessionModel,
                store: WorkspaceStore, sessionID: String) async -> Bool {
        let original = draft.wrappedValue
        let message = quotedPaths.isEmpty ? original : SessionAttachmentParser.compose(draft: original, quotedPaths: quotedPaths)
        let scope = sessionScope
        let client = store.macClient
        guard await submit(message: message, agent: agent, store: store, sessionID: sessionID) else { return false }
        if sessionScope == scope, store.macClient === client, draft.wrappedValue == original { draft.wrappedValue = "" }
        return true
    }

    @discardableResult
    func submit(message: String, agent: AgentSessionModel, store: WorkspaceStore, sessionID: String) async -> Bool {
        guard canSubmit(message, agent: agent, store: store, sessionID: sessionID),
              let destination = agent.scope(store: store, sessionID: sessionID), destination.isAgent else { return false }
        let scope = sessionScope
        let initialLayout = layout
        isSubmitting = true
        submissionError = nil
        defer { isSubmitting = false }

        let deadline = ContinuousClock.now + .milliseconds(1500)
        let client = store.macClient
        let snapshot: (SimulatorUIAnnotation, String)?
        do { snapshot = try await uploadLatestSnapshot(queuedAnnotations, store: store, agent: agent, destination: destination) }
        catch {
            if sessionScope == scope {
                submissionError = "标注截图上传失败：\(error.localizedDescription)"
            }
            return false
        }
        await waitForInspections(until: deadline)
        guard sessionScope == scope, store.macClient === client, agent.scope(store: store, sessionID: sessionID) == destination else {
            if sessionScope == scope {
                submissionError = "会话连接已更改，请检查草稿后重试。"
            }
            return false
        }

        let text = Self.prompt(text: message, annotations: queuedAnnotations, snapshot: snapshot)
        if shouldQueue(agent: agent, store: store, sessionID: sessionID) {
            guard agent.canQueue(store: store) else {
                submissionError = "会话暂时无法排队，请稍后重试。"
                return false
            }
            guard await agent.enqueue(text, in: destination, store: store) else {
                submissionError = agent.queueError ?? "会话暂时无法排队，请稍后重试。"
                return false
            }
        } else {
            guard await agent.send(text, store: store, sessionID: sessionID, transcriptIdentity: destination.transcriptIdentity) else {
                if sessionScope == scope { submissionError = agent.error }
                return false
            }
        }

        guard sessionScope == scope, store.macClient === client else { return true }
        clearAnnotations()
        endPicking()
        if initialLayout == .expanded && layout == .expanded { setLayout(.pip) }
        return true
    }

    private func clearAnnotations() {
        cancelInspections()
        queuedAnnotations.removeAll()
        for task in snapshotTasks.values { task.cancel() }
        snapshotTasks.removeAll()
        snapshotData.removeAll()
        snapshotOrder.removeAll()
        uploadedSnapshot = nil
        nextNumber = 1
    }

    private func shouldQueue(agent: AgentSessionModel, store: WorkspaceStore, sessionID: String) -> Bool {
        (!agent.transcript.identity.isEmpty && ["working", "waiting", "waiting_permission"].contains(agent.transcript.state))
            || agent.queue(store: store, sessionID: sessionID)?.messages.isEmpty == false
    }

    @concurrent private static func writeSnapshot(_ data: Data, to file: URL) async throws {
        try Task.checkCancellation()
        try data.write(to: file, options: .atomic)
    }

    private func uploadLatestSnapshot(_ annotations: [SimulatorUIAnnotation], store: WorkspaceStore,
                                      agent: AgentSessionModel, destination: ConversationScope) async throws -> (SimulatorUIAnnotation, String)? {
        guard store.isRemote, store.capabilities.contains("mobile:session-upload-directory"),
              let latest = annotations.last else { return nil }
        let client = store.macClient
        if let uploadedSnapshot, uploadedSnapshot.id == latest.id { return (latest, uploadedSnapshot.path) }

        var captured = snapshotData[latest.id]
        if captured == nil, let pending = snapshotTasks[latest.id] {
            captured = await pending.value
        }
        guard store.macClient === client else { throw MacError.disconnected }

        if captured == nil, snapshotOrder.contains(latest.id) {
            if let webView, !screen.isEmpty {
                let bounds = webView.bounds
                let rect = CGRect(x: screen.minX * bounds.width, y: screen.minY * bounds.height,
                                  width: screen.width * bounds.width, height: screen.height * bounds.height)
                if let image = await Self.snapshot(webView, rect: rect) {
                    captured = await Self.annotatedJPEG(image, at: latest)
                    guard store.macClient === client else { throw MacError.disconnected }
                    if let captured, snapshotOrder.contains(latest.id) { snapshotData[latest.id] = captured }
                }
            }
            guard captured != nil else {
                throw MacError.server("未能捕获最新画面，请重新点选或重试")
            }
        }

        guard let data = captured else { return nil }
        guard store.macClient === client else { throw MacError.disconnected }
        let file = FileManager.default.temporaryDirectory.appending(path: "simulator-\(latest.id).jpg")
        try await Self.writeSnapshot(data, to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        try Task.checkCancellation()
        guard store.macClient === client else { throw MacError.disconnected }
        let path = try await store.uploadToSessionHost(file, scope: destination) {
            agent.scope(store: store, sessionID: destination.sessionID) == destination
        }
        guard store.macClient === client else { throw MacError.disconnected }
        uploadedSnapshot = (latest.id, path)
        return (latest, path)
    }
}

extension SessionSimulatorController {
    static let pipSize = CGSize(width: 106, height: 198)
    static let grabberHeight: CGFloat = 22

    static func splitHeight(in size: CGSize) -> CGFloat { size.height * 0.46 }

    static let backdrop = Color(hex: 0x0a0b0e)
    static let blue = Color(hex: 0x0a84ff)
    var indicator: Color { isLive ? Color(hex: 0x30d158) : .orange }
}

struct LiveScreenDeviceLabel: View {
    let device: SessionSimulatorController.Device

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: device.kind == .macWindow ? "macwindow" : "iphone")
                .font(.title3.weight(.medium))
                .frame(width: 26)
                .foregroundStyle(SessionSimulatorController.blue)
            VStack(alignment: .leading, spacing: 4) {
                Text(device.name).font(.subheadline.weight(.medium)).foregroundStyle(.primary).lineLimit(2)
                HStack(spacing: 6) {
                    if let width = device.width, let height = device.height, width > 0, height > 0 {
                        Text(verbatim: "\(width)×\(height)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }
                    if device.supportsCDP {
                        Text("CDP").font(.caption2.weight(.semibold))
                            .foregroundStyle(SessionSimulatorController.blue)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(SessionSimulatorController.blue.opacity(0.15), in: Capsule())
                    }
                }
            }.multilineTextAlignment(.leading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// The video rectangle excludes WebKit letterboxing and stays uncut while
/// zoomed. Picking, the annotation pin and the trackpad all use this rectangle.
private struct SimulatorViewport {
    let scale: CGFloat
    let offset: CGSize
    let video: CGRect

    init(size: CGSize, screen: CGRect, zoom: CGFloat, pan: CGSize,
         pinch: MagnifyGesture.Value? = nil, drag: CGSize = .zero) {
        scale = min(4, max(1, zoom * (pinch?.magnification ?? 1)))
        let ratio = scale / max(1, zoom)
        let center = CGPoint(x: size.width / 2, y: size.height / 2)
        let anchor = pinch?.startLocation ?? center
        let rect = CGRect(x: center.x + (screen.minX * size.width - center.x) * scale,
                          y: center.y + (screen.minY * size.height - center.y) * scale,
                          width: screen.width * size.width * scale, height: screen.height * size.height * scale)
        // Keep the point under the pinch stationary and never pan past a video edge.
        let dx = pan.width * ratio + (anchor.x - center.x) * (1 - ratio) + drag.width
        let dy = pan.height * ratio + (anchor.y - center.y) * (1 - ratio) + drag.height
        offset = CGSize(width: rect.width > size.width ? min(-rect.minX, max(size.width - rect.maxX, dx)) : 0,
                        height: rect.height > size.height ? min(-rect.minY, max(size.height - rect.maxY, dy)) : 0)
        video = rect.offsetBy(dx: offset.width, dy: offset.height)
    }

    func normalized(_ point: CGPoint) -> CGPoint? {
        guard !video.isEmpty, video.contains(point) else { return nil }
        return CGPoint(x: (point.x - video.minX) / video.width, y: (point.y - video.minY) / video.height)
    }
}

/// The single WebKit view lives here. Layout changes move and scale it without
/// replacing the view, loading the page again, or reopening either connection.
struct SessionSimulatorOverlay: View {
    let simulator: SessionSimulatorController
    let agent: AgentSessionModel
    let sessionID: String
    let scratch: SessionScratch
    private var draft: Binding<String> { Bindable(scratch).chatDraft }
    @Binding var attachments: [SessionPendingAttachment]
    let composerHeight: CGFloat
    var chatAvailable: Bool = true
    let didSend: () -> Void

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState(resetTransaction: Transaction(animation: .spring(response: 0.36, dampingFraction: 0.85)))
    private var dragging = CGSize.zero
    @GestureState private var pinch: MagnifyGesture.Value?
    @GestureState private var pan = CGSize.zero
    @State private var expandedBarHeight: CGFloat = 52
    private var pipSize: CGSize {
        simulator.isMacWindow ? fitted(in: CGSize(width: 180, height: 160)) : SessionSimulatorController.pipSize
    }

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            let frame = deviceFrame(in: size)
            ZStack {
                if simulator.layout == .expanded {
                    expandedChrome
                }
                if simulator.hasSurface {
                    stream(in: frame)
                        .id(simulator.url)
                        .position(x: frame.midX, y: frame.midY)
                        .opacity(simulator.stashedSide == nil ? 1 : 0.001)
                        .accessibilityHidden(!simulator.layout.isInteractive || simulator.pickMode)
                }

                switch simulator.layout {
                case .expanded: EmptyView()
                case .pip: pipChrome(in: size, frame: frame)
                case .stashed(let side): edgeTab(side, in: size)
                case .split:
                    if !simulator.hasSurface {
                        Button { simulator.setLayout(.expanded) } label: {
                            if simulator.connection == .loading { ProgressView().tint(.white) }
                            else { Label("查看实时画面", systemImage: "macwindow.on.rectangle") }
                        }.buttonStyle(.plain).foregroundStyle(.white)
                            .position(x: frame.midX, y: frame.midY)
                    }
                case .off: EmptyView()
                }
            }
            .frame(width: size.width, height: size.height)
        }
        .background {
            if simulator.layout == .expanded {
                SessionSimulatorController.backdrop
                    .ignoresSafeArea(.container)
                    .transition(.identity)
            }
        }
        .animation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.85), value: simulator.layout)
        .animation(reduceMotion ? nil : .spring(response: 0.36, dampingFraction: 0.85), value: simulator.corner)
        .transaction { if reduceMotion { $0.animation = nil } }
    }

    private var screenSize: CGSize {
        CGSize(width: max(0.25, simulator.screenAspect), height: 1)
    }

    private func fitted(in bounds: CGSize) -> CGSize {
        let scale = min(bounds.width / screenSize.width, bounds.height / screenSize.height)
        return CGSize(width: screenSize.width * scale, height: screenSize.height * scale)
    }

    private func deviceFrame(in stage: CGSize) -> CGRect {
        switch simulator.layout {
        case .off: return .zero
        case .pip: return pipFrame(in: stage)
        case .stashed(let side):
            return CGRect(x: side == .left ? 0 : stage.width - 24, y: tabY(in: stage) - 21, width: 24, height: 42)
        case .split:
            let height = SessionSimulatorController.splitHeight(in: stage)
            let size = fitted(in: CGSize(width: max(1, stage.width - 104), height: max(1, height - 20)))
            return CGRect(x: (stage.width - size.width) / 2, y: (height - size.height) / 2, width: size.width, height: size.height)
        case .expanded:
            let height = max(1, stage.height - expandedBarHeight - 42)
            let size = fitted(in: CGSize(width: max(1, stage.width - 36), height: height))
            return CGRect(x: (stage.width - size.width) / 2, y: 31 + (height - size.height) / 2, width: size.width, height: size.height)
        }
    }

    private func effectivePipSize(in stage: CGSize) -> CGSize {
        let margin: CGFloat = 12
        let usableWidth = max(64, stage.width - margin * 2)
        let usableHeight = max(84, stage.height - composerHeight - margin * 2)
        let maxWidth = min(pipSize.width, usableWidth * 0.42)
        let maxHeight = min(pipSize.height, usableHeight * 0.72)
        let scale = max(0.45, min(1, min(maxWidth / pipSize.width, maxHeight / pipSize.height)))
        return CGSize(width: pipSize.width * scale, height: pipSize.height * scale)
    }

    private func pipFrame(in stage: CGSize, offset: CGSize? = nil) -> CGRect {
        let margin: CGFloat = 12
        let size = effectivePipSize(in: stage)
        let corner = simulator.corner
        let bottom = max(margin, stage.height - size.height - composerHeight - margin)
        let right = max(margin, stage.width - size.width - margin)
        let x = corner.isLeft ? margin : right
        let y = corner.isTop ? margin : bottom
        let activeOffset = offset ?? dragging
        let isDragging = activeOffset != .zero
        let minX = isDragging ? -44 : margin
        let maxX = isDragging ? stage.width - size.width + 44 : right
        let clampedX = max(minX, min(max(minX, maxX), x + activeOffset.width))
        let clampedY = max(margin, min(bottom, y + activeOffset.height))
        return CGRect(x: clampedX, y: clampedY, width: size.width, height: size.height)
    }

    private func stream(in frame: CGRect) -> some View {
        let interactive = simulator.layout.isInteractive
        let desktop = interactive && simulator.isMacWindow
        let trackpad = desktop && !simulator.pickMode && simulator.pointerMode == .trackpad
        let canPan = desktop && !trackpad && simulator.zoomScale > 1.02
        let phoneRadius: CGFloat = simulator.layout == .expanded ? 36 : simulator.layout == .split ? 26 : 22
        let radius: CGFloat = simulator.isMacWindow ? 16 : phoneRadius
        let shape = RoundedRectangle(cornerRadius: radius)
        let webSize = simulator.stashedSide == nil
            ? CGSize(width: max(1, frame.width), height: max(1, frame.height))
            : pipSize
        let webScale = simulator.stashedSide == nil ? 1.0 : min(frame.width / webSize.width, frame.height / webSize.height)
        let viewport = SimulatorViewport(size: frame.size, screen: simulator.screen,
                                         zoom: desktop ? simulator.zoomScale : 1, pan: desktop ? simulator.panOffset : .zero,
                                         pinch: desktop ? pinch : nil, drag: canPan && pinch == nil ? pan : .zero)
        return ZStack {
            Group {
                if let player = simulator.nativePlayer {
                    NativeSimulatorPlayerView(player: player)
                        .id(ObjectIdentifier(player))
                        .onChange(of: [webSize.width, webSize.height, player.videoAspect], initial: true) { _, values in
                            guard simulator.nativePlayer === player else { return }
                            let bounds = CGRect(origin: .zero, size: webSize)
                            let rect = AVMakeRect(aspectRatio: CGSize(width: values[2], height: 1), insideRect: bounds)
                            simulator.setScreen(CGRect(x: rect.minX / webSize.width, y: rect.minY / webSize.height,
                                                       width: rect.width / webSize.width, height: rect.height / webSize.height),
                                                aspect: player.videoAspect)
                        }
                } else if let url = simulator.url {
                    LocalPreviewWebView(url: url, cookie: simulator.cookie, onWebView: { view in
                        if simulator.url == url { simulator.setSnapshotView(view) }
                    }, onSimulatorScreen: { result in
                        guard simulator.url == url else { return }
                        switch result {
                        case .success(let info): simulator.setScreen(info.rect, aspect: info.aspect)
                        case .failure(let error): simulator.fail(error.localizedDescription)
                        }
                    })
                }
            }
                .frame(width: webSize.width, height: webSize.height)
                .scaleEffect(webScale * viewport.scale)
                .offset(viewport.offset)
                .allowsHitTesting(interactive && !simulator.pickMode && !trackpad && !canPan && pinch == nil)

            if interactive, simulator.isLive {
                if simulator.pickMode {
                    shape.strokeBorder(SessionSimulatorController.blue.opacity(0.55),
                                       style: StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
                        .allowsHitTesting(false)
                    if let pin = simulator.selection {
                        Circle().fill(SessionSimulatorController.blue.opacity(0.22))
                            .overlay { Circle().strokeBorder(SessionSimulatorController.blue, lineWidth: 2) }
                            .frame(width: 24, height: 24)
                            .position(x: viewport.video.minX + viewport.video.width * pin.x,
                                      y: viewport.video.minY + viewport.video.height * pin.y)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                } else if trackpad {
                    desktopTrackpad(in: viewport.video, size: frame.size)
                }
            }
        }
        .frame(width: frame.width, height: frame.height)
        .background(Color(hex: 0x141519))
        .clipShape(shape)
        .contentShape(shape)
        .simultaneousGesture(SpatialTapGesture().onEnded { value in
            guard let point = viewport.normalized(value.location), let device = simulator.activeDevice else { return }
            if simulator.pickMode {
                simulator.queueSelection(at: point, deviceName: device.name)
            } else {
                simulator.cursorPosition = point
                // At 1x the player handles direct touches. Once zoomed the same drag
                // pans locally, so forward only confirmed taps to the Mac.
                if canPan { sendPointer("tap") }
            }
        }, isEnabled: interactive && simulator.isLive && (simulator.pickMode || (desktop && !trackpad)))
        .simultaneousGesture(zoomGesture(in: frame.size), isEnabled: desktop && simulator.isLive)
        .simultaneousGesture(panGesture(in: frame.size), isEnabled: canPan && pinch == nil)
        .overlay { shape.strokeBorder(.white.opacity(0.22), lineWidth: 1.5).allowsHitTesting(false) }
        .shadow(color: .black.opacity(0.43), radius: interactive ? 16 : 12, y: 7)
        .allowsHitTesting(interactive)
    }

    private func zoomGesture(in size: CGSize) -> some Gesture {
        MagnifyGesture()
            .updating($pinch) { value, state, _ in state = value }
            .onEnded { value in
                let viewport = SimulatorViewport(size: size, screen: simulator.screen, zoom: simulator.zoomScale,
                                                 pan: simulator.panOffset, pinch: value)
                if viewport.scale <= 1.02 {
                    simulator.resetDesktopViewport()
                } else {
                    simulator.zoomScale = viewport.scale
                    simulator.panOffset = viewport.offset
                }
            }
    }

    private func panGesture(in size: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 6)
            .updating($pan) { value, state, _ in state = value.translation }
            .onEnded { value in
                simulator.panOffset = SimulatorViewport(size: size, screen: simulator.screen, zoom: simulator.zoomScale,
                                                        pan: simulator.panOffset, drag: value.translation).offset
            }
    }

    private func desktopTrackpad(in video: CGRect, size: CGSize) -> some View {
        @Bindable var simulator = simulator
        return LiveScreenTrackpadOverlay(cursorPosition: $simulator.cursorPosition, isEnabled: true,
                                         onInput: simulator.sendDesktopInput)
            .frame(width: video.width, height: video.height)
            .position(x: video.midX, y: video.midY)
            .onChange(of: simulator.cursorPosition, initial: true) { _, point in
                // A one-finger trackpad drag moves the pointer, not the viewport.
                // Follow the cursor only when it would otherwise leave the crop.
                guard simulator.zoomScale > 1.02, pinch == nil else { return }
                let x = video.minX + point.x * video.width
                let y = video.minY + point.y * video.height
                let delta = CGSize(width: min(size.width - 8, max(8, x)) - x, height: min(size.height - 8, max(8, y)) - y)
                simulator.panOffset = SimulatorViewport(size: size, screen: simulator.screen, zoom: simulator.zoomScale,
                                                        pan: simulator.panOffset, drag: delta).offset
            }
    }

    private func pipChrome(in size: CGSize, frame: CGRect) -> some View {
        let radius: CGFloat = simulator.isMacWindow ? 16 : 22
        return RoundedRectangle(cornerRadius: radius)
            .fill(!simulator.hasSurface ? Color(hex: 0x141519) : .clear)
            .frame(width: frame.width, height: frame.height)
            .overlay(alignment: .topLeading) {
                Circle().fill(simulator.indicator).frame(width: 7, height: 7)
                    .background(.black.opacity(0.42), in: Circle().inset(by: -2.5))
                    .padding(8)
            }
            .contentShape(.rect(cornerRadius: radius))
            .gesture(DragGesture(minimumDistance: 6, coordinateSpace: .global)
                .updating($dragging) { value, state, _ in state = value.translation }
                .onEnded { value in finishDrag(value.translation, in: size) })
            .onTapGesture { simulator.setLayout(.expanded) }
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("放大实时画面")
            .accessibilityAction { simulator.setLayout(.expanded) }
            .accessibilityAction(named: Text("贴左边隐藏")) { simulator.setLayout(.stashed(.left)) }
            .accessibilityAction(named: Text("贴右边隐藏")) { simulator.setLayout(.stashed(.right)) }
            .position(x: frame.midX, y: frame.midY)
    }

    private func finishDrag(_ translation: CGSize, in size: CGSize) {
        let frame = pipFrame(in: size, offset: translation)
        if frame.minX < -10 { simulator.setLayout(.stashed(.left)); return }
        if frame.maxX > size.width + 10 { simulator.setLayout(.stashed(.right)); return }
        let left = frame.midX < size.width / 2
        let top = frame.midY < (size.height - composerHeight) / 2
        simulator.corner = top ? (left ? .topLeft : .topRight) : (left ? .bottomLeft : .bottomRight)
    }

    private func tabY(in size: CGSize) -> CGFloat {
        let available = max(74, size.height - composerHeight)
        let minY = min(37, available / 2)
        let maxY = max(minY, available - 37)
        return min(maxY, max(minY, min(173, available / 2)))
    }

    private func edgeTab(_ side: SessionSimulatorController.EdgeSide, in size: CGSize) -> some View {
        let left = side == .left
        let shape = UnevenRoundedRectangle(topLeadingRadius: left ? 0 : 14, bottomLeadingRadius: left ? 0 : 14,
                                           bottomTrailingRadius: left ? 14 : 0, topTrailingRadius: left ? 14 : 0)
        return Button { simulator.restorePiP() } label: {
            VStack(spacing: 7) {
                Circle().fill(simulator.indicator).frame(width: 6, height: 6)
                Image(systemName: left ? "chevron.right" : "chevron.left")
                    .font(.system(size: 11, weight: .semibold)).foregroundStyle(.white.opacity(0.85))
            }
            .frame(width: 24, height: 74)
            .background(Color(hex: 0x1c1c20).opacity(0.78), in: shape)
            .background(.ultraThinMaterial, in: shape)
            .overlay { shape.strokeBorder(.white.opacity(0.2), lineWidth: 0.5) }
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("恢复悬浮实时画面")
        .position(x: left ? 12 : size.width - 12, y: tabY(in: size))
    }

    private var expandedChrome: some View {
        VStack(spacing: 0) {
            if case .streaming(let device) = simulator.connection {
                HStack(spacing: 6) {
                    Circle().fill(simulator.bridgeWarning != nil ? .red : simulator.indicator).frame(width: 6, height: 6)
                    Text(simulator.bridgeWarning ?? (simulator.pickMode ? "点选画面中的区域加入草稿" :
                            simulator.isLive ? device.name : "\(device.name) · 正在连接"))
                        .font(.caption2.weight(.medium)).lineLimit(1)
                }.foregroundStyle(.white.opacity(0.65)).frame(height: 27)
            }
            if !simulator.hasSurface {
                Spacer(minLength: 0)
                connectionState
                Spacer(minLength: 0)
            } else {
                Spacer(minLength: 0)
            }
            expandedComposer
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { expandedBarHeight = $0 }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(.white)
    }

    @ViewBuilder private var connectionState: some View {
        switch simulator.connection {
        case .loading:
            ProgressView("正在连接实时画面…").tint(.white).font(.footnote)
        case .choose(let devices):
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text("选择实时画面").font(.headline)
                    Spacer()
                    Button("刷新", systemImage: "arrow.clockwise") { simulator.refresh(store: store) }.font(.footnote)
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        Text("iOS 模拟器").font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
                        deviceRows(devices.filter { $0.kind == .iosSimulator })
                        Text("Mac 应用窗口").font(.subheadline.weight(.semibold)).accessibilityAddTraits(.isHeader)
                            .padding(.top, 10)
                        permissionsBanner
                        deviceRows(devices.filter { $0.kind == .macWindow })
                    }
                }.frame(maxHeight: 420)
            }
            .frame(maxWidth: 420).padding(.horizontal, 22)
            .environment(\.colorScheme, .dark)
        case .empty:
            permissionsBanner
            unavailable("暂无可用画面", detail: "在 Mac 上启动 iOS 模拟器或打开应用窗口，然后刷新。")
        case .failed(let error):
            permissionsBanner
            unavailable("无法连接实时画面", detail: error)
        case .idle, .streaming:
            ProgressView().tint(.white)
        }
    }

    @ViewBuilder private var permissionsBanner: some View {
        if !simulator.permissions.screenRecording || !simulator.permissions.accessibility {
            LiveScreenPermissionsBanner(permissions: simulator.permissions)
                .environment(\.moshiPalette, Palette(dark: true))
                .environment(\.colorScheme, .dark)
        }
    }

    @ViewBuilder private func deviceRows(_ devices: [SessionSimulatorController.Device]) -> some View {
        if devices.isEmpty {
            Text("暂无可用画面").font(.caption).foregroundStyle(.secondary)
        }
        ForEach(devices) { device in
            Button { simulator.open(device, store: store) } label: {
                HStack {
                    LiveScreenDeviceLabel(device: device)
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                }.padding(12).background(.white.opacity(0.08), in: .rect(cornerRadius: 12))
            }.buttonStyle(.plain)
        }
    }

    private func unavailable(_ title: String, detail: String) -> some View {
        ContentUnavailableView {
            Label(title, systemImage: "macwindow.on.rectangle")
        } description: {
            Text(detail).foregroundStyle(.white.opacity(0.65))
        } actions: {
            Button("刷新", systemImage: "arrow.clockwise") { simulator.refresh(store: store) }.buttonStyle(.borderedProminent)
            Button("关闭") { simulator.stop() }.buttonStyle(.bordered)
        }.tint(SessionSimulatorController.blue)
    }

    private func sendPointer(_ type: String, dx: Double = 0, dy: Double = 0) {
        let point = simulator.cursorPosition
        var event: [String: JSONValue] = ["type": .string(type), "x": .number(point.x), "y": .number(point.y)]
        if type == "scroll" {
            event["dx"] = .number(dx)
            event["dy"] = .number(dy)
        }
        simulator.sendDesktopInput(event)
    }

    private var desktopKeyBar: some View {
        @Bindable var simulator = simulator
        return LiveScreenDesktopKeyBar(
            pointerMode: $simulator.pointerMode, zoomScale: $simulator.zoomScale,
            onResetZoom: simulator.resetDesktopViewport,
            onSendText: { simulator.sendDesktopInput(["type": "text", "text": .string($0)]) },
            onSendKey: { key, modifiers in
                simulator.sendDesktopInput(["type": "key", "key": .string(key), "modifiers": .array(modifiers.map(JSONValue.string))])
            },
            onRightClick: { sendPointer("rightClick") },
            onScroll: { sendPointer("scroll", dx: $0, dy: $1) }
        )
    }

    private var expandedComposer: some View {
        let enabled = chatAvailable && scratch.chatReady && scratch.chatSubmission == nil && simulator.canSubmit(draft.wrappedValue, hasAttachments: !attachments.isEmpty,
                                                           agent: agent, store: store, sessionID: sessionID)
        return VStack(alignment: .leading, spacing: 5) {
            if simulator.isMacWindow && simulator.isLive {
                permissionsBanner
                desktopKeyBar
                if let error = simulator.nativePlayer?.inputError ?? simulator.desktopInputError {
                    Text(error).font(.caption).foregroundStyle(Color(hex: 0xff6961))
                }
            }
            if chatAvailable, !simulator.queuedAnnotations.isEmpty {
                SimulatorAnnotationChips(simulator: simulator, dark: true)
            }
            if chatAvailable { SessionPendingAttachmentChips(attachments: $attachments) }
            if chatAvailable, let error = simulator.submissionError {
                Text(error).font(.caption).foregroundStyle(Color(hex: 0xff6961)).lineLimit(3)
            }
            HStack(spacing: 6) {
                if chatAvailable {
                    SimulatorPickButton(simulator: simulator, dark: true)
                    HStack(spacing: 4) {
                        TextField(simulator.queuedAnnotations.isEmpty ? "输入修改意见…" : "补充说明后一起发送…", text: draft)
                            .font(.subheadline).submitLabel(.send)
                            .onSubmit { submit() }
                            .disabled(!scratch.chatReady)
                            .accessibilityIdentifier("sessionSimulator.draft")
                        Button(action: submit) {
                            Group {
                                if simulator.isSubmitting { ProgressView().controlSize(.mini).tint(.white) }
                                else { Image(systemName: "arrow.up").font(.system(size: 13, weight: .semibold)) }
                            }
                            .frame(width: 26, height: 26).foregroundStyle(.white)
                            .background(SessionSimulatorController.blue.opacity(enabled ? 1 : 0.35), in: Circle())
                        }.buttonStyle(.plain).disabled(!enabled).accessibilityLabel("发送")
                    }
                    .padding(.leading, 12).padding(.trailing, 5).frame(height: 36)
                    .background(.white.opacity(0.09), in: Capsule())
                    .overlay { Capsule().strokeBorder(.white.opacity(0.14), lineWidth: 0.5) }
                } else {
                    Text("实时交互模式 · 当前终端未开启 Agent 聊天")
                        .font(.caption).foregroundStyle(.white.opacity(0.62)).lineLimit(1)
                    Spacer(minLength: 0)
                }

                HStack(spacing: 5) {
                    if chatAvailable {
                        SimulatorIconButton(icon: "rectangle.split.1x2", label: "上下分屏") { simulator.setLayout(.split) }
                    }
                    SimulatorIconButton(icon: "arrow.down.right.and.arrow.up.left", label: "缩成小窗") { simulator.setLayout(.pip) }
                    SimulatorIconButton(icon: "xmark", label: "关闭实时画面") { simulator.stop() }
                }
                .padding(.leading, 4)
                .overlay(alignment: .leading) {
                    if chatAvailable {
                        Rectangle().fill(.white.opacity(0.14)).frame(width: 0.5, height: 20)
                    }
                }
            }
        }.padding(.horizontal, 12).padding(.vertical, 8)
            .background(.regularMaterial)
            .environment(\.colorScheme, .dark)
    }

    private func submit() {
        guard let target = agent.scope(store: store, sessionID: sessionID), target.isAgent,
              scratch.matches(target), let receipt = scratch.beginChatSend() else { return }
        let connection = store.connectionGeneration
        let outgoing = attachments
        let message = SessionAttachmentParser.compose(draft: scratch.chatDraft, quotedPaths: outgoing.map(\.quotedPath))
        Task {
            var sent = false
            defer { scratch.finishChatSend(receipt, sent: sent) }
            guard connection == store.connectionGeneration, target == agent.scope(store: store, sessionID: sessionID) else { return }
            sent = await simulator.submit(message: message, agent: agent, store: store, sessionID: sessionID)
            if sent, connection == store.connectionGeneration, target == agent.scope(store: store, sessionID: sessionID) {
                let sentIDs = Set(outgoing.map(\.id))
                attachments.removeAll { sentIDs.contains($0.id) }
                didSend()
            }
        }
    }
}

struct SessionSimulatorSplitPane: View {
    let simulator: SessionSimulatorController

    var body: some View {
        Color(hex: 0x0d0e12)
            .overlay(alignment: .bottomTrailing) {
                VStack(spacing: 6) {
                    SimulatorIconButton(icon: "arrow.up.left.and.arrow.down.right", label: "放大实时画面") { simulator.setLayout(.expanded) }
                    SimulatorIconButton(icon: "arrow.down.right.and.arrow.up.left", label: "缩成小窗") { simulator.setLayout(.pip) }
                    SimulatorIconButton(icon: "xmark", label: "关闭实时画面") { simulator.stop() }
                }.padding(.trailing, 12).padding(.bottom, 10)
            }
    }
}

struct SessionSimulatorGrabber: View {
    let simulator: SessionSimulatorController
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Button { simulator.setLayout(.pip) } label: {
            Capsule().fill(palette.faint.opacity(0.65)).frame(width: 36, height: 4)
                .frame(maxWidth: .infinity).frame(height: SessionSimulatorController.grabberHeight)
                .background(palette.background)
                .overlay(alignment: .top) { Rectangle().fill(palette.line).frame(height: 0.5) }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .simultaneousGesture(DragGesture(minimumDistance: 10).onEnded { _ in simulator.setLayout(.pip) })
        .accessibilityLabel("收起分屏为小窗")
    }
}

struct SimulatorAnnotationChips: View {
    let simulator: SessionSimulatorController
    var dark = false
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(simulator.queuedAnnotations) { annotation in
                    Button { simulator.removeAnnotation(annotation.id) } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "viewfinder")
                            Text(annotation.label)
                            if let summary = annotation.inspection?.shortSummary {
                                Text("· \(summary)").font(.caption2).opacity(0.8).lineLimit(1)
                            }
                            Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).opacity(0.7)
                        }
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(dark ? Color(hex: 0x7cc4ff) : palette.link)
                        .padding(.horizontal, 9).frame(minHeight: 26)
                        .background(SessionSimulatorController.blue.opacity(dark ? 0.24 : 0.12), in: Capsule())
                    }.buttonStyle(.plain)
                        .accessibilityLabel("移除\(annotation.label)" + (annotation.inspection?.shortSummary.map { "，\($0)" } ?? ""))
                }
            }
        }.scrollIndicators(.hidden).disabled(simulator.isSubmitting)
    }
}

struct SimulatorPickButton: View {
    let simulator: SessionSimulatorController
    var dark = false
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        SimulatorIconButton(icon: "viewfinder", label: simulator.pickMode ? "结束选取区域" : "选取区域加入草稿",
                            foreground: dark ? .white : palette.ink,
                            background: dark ? .white.opacity(0.12) : palette.fill,
                            selected: simulator.pickMode) { simulator.togglePicking() }
            .disabled(!simulator.isLive || simulator.isSubmitting)
            .opacity(simulator.isLive ? 1 : 0.45)
    }
}

private struct SimulatorIconButton: View {
    let icon: String
    let label: String
    var foreground: Color = .white.opacity(0.88)
    var background: Color = .white.opacity(0.12)
    var selected = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: icon).font(.system(size: 14, weight: .semibold)).frame(width: 32, height: 32)
                .foregroundStyle(selected ? .white : foreground)
                .background(selected ? SessionSimulatorController.blue : background, in: Circle())
        }.buttonStyle(.plain).accessibilityLabel(label)
            .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

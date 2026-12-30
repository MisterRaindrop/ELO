import SwiftUI
import WebKit
import MoshiCore

/// Publishes the current loopback endpoint and presents connection failures.
@Observable @MainActor final class HostPreviewBridge {
    var url: URL?
    var error: String?
    let cookieValue = UUID().uuidString
    @ObservationIgnored private var worker: PreviewBridgeWorker?
    @ObservationIgnored private var generation = UUID()

    deinit {
        if let worker { Task { await worker.stop() } }
    }

    func start(client: MacClient, hostID: String, port: Int, initialPath: String = "/", ipv6: Bool = false,
               targetHost: String? = nil) async throws {
        try await start(client: client, mode: .legacy(hostID: hostID, port: port, path: initialPath, ipv6: ipv6, targetHost: targetHost))
    }

    func startDirectSimulator(client: MacClient, simulatorID: String, input: SimulatorSessionInput? = nil) async throws {
        let input = input ?? SimulatorSessionInput(desktop: false, legacy: true)
        if let release = input.release, case .object(var event) = input.payload(release) {
            event["simulatorID"] = .string(simulatorID)
            event["requestId"] = .string(release.opId)
            _ = try await client.mobileFeature(.simulatorInput, input: .object(event))
            input.release = nil
        }
        try await start(client: client, mode: .simulator(id: simulatorID, input: input))
    }

    func startSimulator(client: MacClient, id: String, opened: JSONValue, supportsDirect: Bool,
                        input: SimulatorSessionInput? = nil) async throws {
        if supportsDirect {
            try await startDirectSimulator(client: client, simulatorID: id, input: input)
        } else {
            guard let host = opened["hostID"].string, let number = opened["port"].number,
                  let port = Int(exactly: number), (1...65535).contains(port),
                  let path = opened["path"].string else { throw MacError.invalidResponse }
            try await start(client: client, hostID: host, port: port, initialPath: path)
        }
    }

    private func start(client: MacClient, mode: PreviewBridgeWorker.Mode) async throws {
        try Task.checkCancellation()
        stop()
        error = nil
        let attempt = generation
        let worker = PreviewBridgeWorker(client: client, mode: mode, cookie: cookieValue) { [weak self] message, terminal in
            guard let self, self.generation == attempt else { return }
            self.error = message
            if terminal { self.stop() }
        }
        self.worker = worker
        do {
            let url = try await withTaskCancellationHandler {
                try await worker.start()
            } onCancel: {
                Task { await worker.stop() }
            }
            try Task.checkCancellation()
            guard generation == attempt else { throw CancellationError() }
            self.url = url
        } catch {
            if generation == attempt { stop() }
            throw error
        }
    }

    func stop() {
        generation = UUID()
        if let worker { Task { await worker.stop() } }
        worker = nil
        url = nil
    }
}

struct HostPreviewView: View {
    var initialHostID: String = ""
    var initialURL: URL? = nil
    var initialPort: Int? = nil
    var initialPath: String = "/"
    var projectPath: String? = nil
    var onSendScreenshot: ((_ pngData: Data, _ pageURL: String) async -> String?)? = nil
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss
    @State private var hostID = ""
    @State private var forceHostTunnel = false
    @State private var address = ""
    @State private var screenshot = PreviewScreenshot()
    @State private var bridge = HostPreviewBridge()
    @State private var browser: BrowserPage?
    @State private var webView: WKWebView?
    @State private var canGoBack = false
    @State private var canGoForward = false
    @State private var error: String?
    @State private var loading = false
    @State private var initialized = false
    @State private var suspendedURL: URL?
    @State private var openTask: Task<Void, Never>?
    @State private var detectedPorts: [RemotePreviewPort] = []
    @State private var loadingPorts = false
    @State private var portRefresh = 0
    @State private var history = HostPreviewHistoryStore.shared
    @FocusState private var editingAddress: Bool

    private struct BrowserPage {
        var logical: URL
        let tunnel: Tunnel?
        var requested: URL
        var tunnelPort: Int? { tunnel?.port }
        var identity = UUID()
    }

    private struct Tunnel: Equatable {
        let hostID: String
        let port: Int
        let ipv6: Bool
        let targetHost: String?
    }

    var body: some View {
        VStack(spacing: 0) {
            if let browser, browser.tunnelPort == nil || bridge.url != nil {
                controls
                if let snapshotNotice = screenshot.notice {
                    Label(snapshotNotice, systemImage: "checkmark.circle.fill")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.green)
                        .padding(.vertical, 4)
                }
                LocalPreviewWebView(url: browser.requested, cookie: browser.tunnelPort == nil ? nil : bridge.cookieValue,
                                    onWebView: { webView = $0 }, browser: .init(
                                        didNavigate: navigated,
                                        didFail: { error = $0.localizedDescription },
                                        openOtherPage: { _ = openPreview($0.absoluteString) },
                                        isLogicalOrigin: { url in
                                            url.scheme == browser.logical.scheme && url.host == browser.logical.host
                                                && (url.port ?? 80) == (browser.logical.port ?? 80)
                                        },
                                        requiresTunnel: { url in
                                            ChatLink(url: url)?.usesHostTunnel(selectedHost: selectedHostAddress) == true || forceHostTunnel
                                        }
                                    ))
                    .id(browser.identity)
            } else {
                Form {
                    Section {
                        HStack(spacing: 8) {
                            Image(systemName: "globe").foregroundStyle(.secondary)
                            addressField
                            if !address.isEmpty {
                                Button {
                                    address = ""
                                } label: {
                                    Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("清空网址")
                            }
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                quickPrefixChip("https://")
                                quickPrefixChip("http://localhost:3000")
                                quickPrefixChip("http://localhost:5173")
                            }
                            .padding(.vertical, 2)
                        }
                        Button {
                            _ = openPreview(address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "3000" : address)
                        } label: {
                            HStack {
                                Spacer()
                                if loading {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Label("打开网页预览", systemImage: "safari")
                                        .font(.subheadline.weight(.semibold))
                                }
                                Spacer()
                            }
                        }
                        .disabled(loading || address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    } header: {
                        Text("完整网址或本地端口")
                    } footer: {
                        Text("本地端口和内网 HTTP 地址会自动经所选主机访问。")
                    }

                    if !history.entries.isEmpty {
                        Section {
                            ForEach(history.entries, id: \.self) { recent in
                                Button {
                                    address = recent
                                    _ = openPreview(recent)
                                } label: {
                                    HStack(spacing: 10) {
                                        Image(systemName: "clock.arrow.circlepath")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                        Text(recent)
                                            .font(.subheadline.monospaced())
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        Spacer()
                                        Image(systemName: "arrow.up.forward.app")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                .swipeActions(edge: .trailing) {
                                    Button("删除", role: .destructive) {
                                        history.remove(recent)
                                    }
                                }
                            }
                        } header: {
                            HStack {
                                Text("最近访问")
                                Spacer()
                                Button("清空") {
                                    MoshiHaptics.play(.selection)
                                    history.clear()
                                }
                                .font(.caption)
                                .textCase(nil)
                            }
                        }
                    }

                    if localMacHostID != nil, (!detectedPorts.isEmpty || loadingPorts) {
                        Section {
                            if loadingPorts && detectedPorts.isEmpty {
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.small)
                                    Text("正在探测配对 Mac 的开发端口…").font(.footnote).foregroundStyle(.secondary)
                                }
                            } else {
                                ForEach(detectedPorts) { item in
                                    Button {
                                        if let macHostID = localMacHostID {
                                            hostID = macHostID
                                        }
                                        address = "http://127.0.0.1:\(item.port)"
                                        _ = openPreview("\(item.port)")
                                    } label: {
                                        HStack(spacing: 10) {
                                            Circle().fill(Color.green).frame(width: 7, height: 7)
                                            Text(":\(item.port)")
                                                .font(.subheadline.monospacedDigit().weight(.semibold))
                                            if !item.process.isEmpty {
                                                Text(item.process)
                                                    .font(.caption)
                                                    .foregroundStyle(.secondary)
                                                    .lineLimit(1)
                                            }
                                            Spacer()
                                            Image(systemName: "arrow.up.forward.app")
                                                .font(.caption)
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                }
                            }
                        } header: {
                            HStack {
                                Text("自动探测到的 Mac 本地端口")
                                Spacer()
                                Button("刷新") { portRefresh += 1 }.disabled(loadingPorts)
                                    .font(.caption)
                                    .textCase(nil)
                            }
                        }
                    }

                    Section("主机隧道") {
                        Toggle("经主机隧道访问", isOn: $forceHostTunnel)
                        Picker("主机", selection: $hostID) {
                            if hostID.isEmpty { Text("选择主机").tag("") }
                            if store.chatLinkHostID == "moshi-core" { Text("配对的 Mac").tag("moshi-core") }
                            ForEach(store.snapshot.hosts) { Text($0.name).tag($0.id) }
                        }
                    }
                }
            }
            if let message = error ?? bridge.error { ErrorText(text: message).font(.caption).padding(8) }
        }
        .navigationTitle("网页预览").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if onSendScreenshot != nil, browser != nil {
                    Button {
                        captureAndSendScreenshot()
                    } label: {
                        if screenshot.isSending {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("截图发给 Agent", systemImage: "camera.viewfinder")
                        }
                    }
                    .disabled(screenshot.isSending)
                }
                if browser != nil || loading {
                    Button("关闭预览") { close() }
                }
            }
        }
        .task {
            guard !initialized else { return }
            initialized = true
            hostID = initialHostID.isEmpty ? store.chatLinkHostID ?? store.snapshot.hosts.first?.id ?? "" : initialHostID
            if let initialURL { address = initialURL.absoluteString; _ = openPreview(address) }
            else if let initialPort {
                address = "\(initialPort)\(initialPath.hasPrefix("/") ? initialPath : "/" + initialPath)"
                _ = openPreview(address)
            }
        }
        .task(id: scenePhase == .background || browser != nil || loading ? nil : portRefresh) {
            guard scenePhase != .background, browser == nil, !loading, suspendedURL == nil else { return }
            if detectedPorts.isEmpty || portRefresh > 0 { await refreshDetectedPorts() }
        }
        .onDisappear { close() }
        .onChange(of: forceHostTunnel) { _, _ in
            if let browser { _ = openPreview(browser.logical.absoluteString) }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { screenshot.cancel() }
            if phase == .background, browser?.tunnelPort != nil || loading {
                let resume = browser?.logical ?? ChatLink.browserURL(address)
                close()
                suspendedURL = resume
            } else if phase == .active, let resume = suspendedURL {
                suspendedURL = nil
                _ = openPreview(resume.absoluteString)
            }
        }
    }

    private var addressField: some View {
        TextField("输入完整网址 https://... 或端口 3000/docs", text: $address)
            .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
            .submitLabel(.go).focused($editingAddress)
            .onSubmit { _ = openPreview(address) }
            .accessibilityIdentifier("hostPreview.address")
    }

    private func quickPrefixChip(_ text: String) -> some View {
        Button {
            address = text
            editingAddress = true
            MoshiHaptics.play(.selection)
        } label: {
            Text(text)
                .font(.caption.monospaced())
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(.quaternary, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private var localMacHostID: String? {
        store.chatLinkHostID
    }

    private var selectedHostAddress: String? {
        store.snapshot.hosts.first { $0.id == hostID }?.address
    }

    private func refreshDetectedPorts() async {
        guard !Task.isCancelled, localMacHostID != nil, store.capabilities.contains("remote-preview:ports") else { return }
        loadingPorts = true
        defer { loadingPorts = false }
        let client = store.macClient
        if let found = try? await RemoteWorkspaceToolsClient.listLocalPreviewPorts(store: store, projectPath: projectPath),
           !Task.isCancelled, store.macClient === client {
            detectedPorts = found
        }
    }

    private func captureAndSendScreenshot() {
        guard let onSendScreenshot else { return }
        error = nil
        let page = browser?.logical.absoluteString ?? webView?.url?.absoluteString ?? address
        screenshot.capture(webView, page: page, send: { data, page in
            await onSendScreenshot(data, page)
        }, failure: { error = $0 }) {
            close()
            dismiss()
        }
    }

    private var controls: some View {
        VStack(spacing: 6) {
            HStack {
                Image(systemName: browser?.tunnelPort == nil ? "globe" : "desktopcomputer").foregroundStyle(.secondary)
                addressField
                if editingAddress {
                    Button("前往", systemImage: "arrow.right.circle") { _ = openPreview(address) }.labelStyle(.iconOnly)
                }
            }.padding(8).background(.quaternary, in: .rect(cornerRadius: 8))
            HStack {
                Button("后退", systemImage: "chevron.backward") { webView?.goBack() }.disabled(!canGoBack)
                Button("前进", systemImage: "chevron.forward") { webView?.goForward() }.disabled(!canGoForward)
                Spacer()
                Button("重新载入", systemImage: "arrow.clockwise") { error = nil; webView?.reload() }.disabled(webView == nil)
                Button("在 Safari 中打开", systemImage: "safari") {
                    if let url = browser?.logical { UIApplication.shared.open(url) }
                }
                Menu("主机隧道", systemImage: "point.3.connected.trianglepath.dotted") {
                    Toggle("经主机隧道访问", isOn: $forceHostTunnel)
                }
            }.labelStyle(.iconOnly).buttonStyle(.borderless)
        }.padding(.horizontal, 12).padding(.vertical, 6)
    }

    private func navigated(_ view: WKWebView) {
        guard var current = browser, let url = view.url else { return }
        if current.tunnelPort != nil {
            guard let logical = ChatLink.replacingOrigin(of: url, with: current.logical) else { return }
            current.logical = logical
        } else {
            current.logical = url
        }
        if browser?.logical != current.logical { browser = current }
        if !editingAddress, address != current.logical.absoluteString { address = current.logical.absoluteString }
        if canGoBack != view.canGoBack { canGoBack = view.canGoBack }
        if canGoForward != view.canGoForward { canGoForward = view.canGoForward }
    }

    @discardableResult private func openPreview(_ text: String) -> Bool {
        guard let url = ChatLink.browserURL(text), let link = ChatLink(url: url) else {
            error = "请输入有效的 HTTP、HTTPS 地址或端口。"
            return false
        }
        screenshot.cancel()
        editingAddress = false
        error = nil
        address = url.absoluteString
        history.record(url.absoluteString)
        if !forceHostTunnel && !link.usesHostTunnel(selectedHost: selectedHostAddress) {
            openTask?.cancel()
            bridge.stop()
            bridge.error = nil
            loading = false
            if var current = browser, current.tunnelPort == nil {
                current.logical = url
                if current.requested == url, let webView {
                    if webView.url == url { webView.reload() } else { webView.load(URLRequest(url: url)) }
                }
                current.requested = url
                browser = current
            } else {
                resetControls()
                browser = .init(logical: url, tunnel: nil, requested: url)
            }
        } else {
            guard url.scheme?.lowercased() == "http" else {
                error = "主机隧道支持 HTTP 网页。请改用该服务的 HTTP 地址，或关闭隧道以直接访问公网 HTTPS。"
                return false
            }
            guard let client = store.macClient, !hostID.isEmpty else {
                error = "请连接 Mac 并选择可访问该网页的主机。"
                return false
            }
            guard let name = url.host(percentEncoded: false) else { return false }
            let host = name.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
            let loopback = ChatLink.isLoopbackHost(host.trimmingCharacters(in: CharacterSet(charactersIn: "."))) || host == "0.0.0.0"
            let tunnel = Tunnel(hostID: hostID, port: url.port ?? 80, ipv6: host == "::1", targetHost: loopback ? nil : host)
            if var current = browser, current.tunnel == tunnel, let origin = bridge.url,
               let destination = ChatLink.replacingOrigin(of: url, with: origin) {
                bridge.error = nil
                current.logical = url
                if current.requested == destination, let webView {
                    if webView.url == destination { webView.reload() } else { webView.load(URLRequest(url: destination)) }
                }
                current.requested = destination
                browser = current
                return true
            }
            openTask?.cancel()
            browser = nil
            resetControls()
            loading = true
            openTask = Task { @MainActor in
                defer { if !Task.isCancelled { loading = false } }
                do {
                    try await bridge.start(client: client, hostID: tunnel.hostID, port: tunnel.port, ipv6: tunnel.ipv6,
                                           targetHost: tunnel.targetHost)
                    try Task.checkCancellation()
                    guard let origin = bridge.url, let destination = ChatLink.replacingOrigin(of: url, with: origin) else {
                        throw MacError.invalidResponse
                    }
                    browser = .init(logical: url, tunnel: tunnel, requested: destination)
                } catch {
                    if !Task.isCancelled { self.error = error.localizedDescription; bridge.stop() }
                }
            }
        }
        return true
    }

    private func resetControls() {
        webView = nil
        canGoBack = false
        canGoForward = false
    }

    private func close() {
        screenshot.cancel()
        openTask?.cancel()
        openTask = nil
        bridge.stop()
        bridge.error = nil
        browser = nil
        suspendedURL = nil
        loading = false
        resetControls()
    }
}

struct LocalPreviewWebView: UIViewRepresentable {
    let url: URL
    let cookie: String?
    var onWebView: ((WKWebView) -> Void)? = nil
    /// The in-session simulator draws its own chrome and needs the displayed frame
    /// bounds to convert a local tap to the helper's normalized screen coordinates.
    var onSimulatorScreen: ((Result<(rect: CGRect, aspect: CGFloat?), Error>) -> Void)? = nil

    var browser: BrowserCallbacks? = nil

    struct BrowserCallbacks {
        var didNavigate: (WKWebView) -> Void
        var didFail: (Error) -> Void
        var openOtherPage: (URL) -> Void
        var isLogicalOrigin: (URL) -> Bool = { _ in false }
        var requiresTunnel: (URL) -> Bool = { _ in false }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        if let onSimulatorScreen {
            context.coordinator.onSimulatorScreen = onSimulatorScreen
            let controller = configuration.userContentController
            controller.add(context.coordinator, contentWorld: Self.simulatorWorld, name: "simulatorScreen")
            controller.addUserScript(WKUserScript(source: Self.simulatorPresentation, injectionTime: .atDocumentEnd,
                                                  forMainFrameOnly: true, in: Self.simulatorWorld))
        }
        let view = WKWebView(frame: .zero, configuration: configuration)
        if onSimulatorScreen != nil {
            view.isOpaque = false
            view.backgroundColor = .clear
            view.scrollView.backgroundColor = .clear
            view.scrollView.isScrollEnabled = false
            view.scrollView.bounces = false
            view.scrollView.pinchGestureRecognizer?.isEnabled = false
            view.scrollView.contentInsetAdjustmentBehavior = .never
        }
        view.navigationDelegate = context.coordinator
        let coordinator = context.coordinator
        coordinator.origin = url
        coordinator.requested = url
        coordinator.browser = browser
        coordinator.tunneled = cookie != nil
        if browser != nil {
            coordinator.urlObservation = view.observe(\.url, options: [.new]) { [weak coordinator] view, _ in
                Task { @MainActor in
                    guard let coordinator, !coordinator.isDismantled else { return }
                    coordinator.reportNavigation(view)
                }
            }
        }
        if let cookie, let value = HTTPCookie(properties: [.domain: "127.0.0.1", .path: "/", .name: "MoshiPreview", .value: cookie,
            HTTPCookiePropertyKey(rawValue: "HttpOnly"): "TRUE"]) {
            configuration.websiteDataStore.httpCookieStore.setCookie(value) { [weak view, weak coordinator] in
                Task { @MainActor in
                    guard let view, let coordinator, !coordinator.isDismantled, let requested = coordinator.requested else { return }
                    coordinator.ready = true
                    view.load(URLRequest(url: requested))
                }
            }
        } else {
            coordinator.ready = true
            view.load(URLRequest(url: url))
        }
        view.accessibilityIdentifier = "hostPreview.web"
        if let onWebView {
            if browser != nil { Task { @MainActor [weak view, weak coordinator] in
                if let view, coordinator?.isDismantled == false { onWebView(view) }
            } } else { onWebView(view) }
        }
        return view
    }
    func updateUIView(_ uiView: WKWebView, context: Context) {
        let coordinator = context.coordinator
        coordinator.browser = browser
        guard browser != nil, coordinator.requested != url else { return }
        coordinator.requested = url
        if coordinator.ready { uiView.load(URLRequest(url: url)) }
    }
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.isDismantled = true
        coordinator.urlObservation = nil
        coordinator.browser = nil
        if coordinator.onSimulatorScreen != nil {
            coordinator.onSimulatorScreen = nil
            view.configuration.userContentController.removeScriptMessageHandler(forName: "simulatorScreen", contentWorld: simulatorWorld)
        }
        view.navigationDelegate = nil
        view.stopLoading()
        view.pauseAllMediaPlayback()
    }

    private static let simulatorWorld = WKContentWorld.world(name: "MoshiSimulatorPresentation")
    private static let simulatorPresentation = """
        (() => {
          let styled = false;
          let lastKey = null;
          const observed = new WeakSet();
          const post = (payload) => {
            const key = payload.join(',');
            if (key === lastKey) return;
            lastKey = key;
            webkit.messageHandlers.simulatorScreen.postMessage(payload);
          };
          const report = () => {
            const surface = document.querySelector('#screen');
            const frame = surface?.querySelector('canvas:not([hidden]), img:not([hidden])');
            if (!frame) { post([]); return; }
            const rect = frame.getBoundingClientRect();
            const w = document.documentElement.clientWidth, h = document.documentElement.clientHeight;
            const natW = frame.naturalWidth || frame.width || rect.width;
            const natH = frame.naturalHeight || frame.height || rect.height;
            const aspect = natW > 0 && natH > 0 ? natW / natH : (rect.width > 0 && rect.height > 0 ? rect.width / rect.height : 0);
            post(rect && rect.width > 0 && rect.height > 0 && w && h
              ? [rect.x / w, rect.y / h, rect.width / w, rect.height / h, aspect] : []);
          };
          // The helper updates status text while decoding frames. Only changes
          // inside the display surface can affect the tap coordinates.
          let pending = false;
          const schedule = () => {
            if (pending) return;
            pending = true;
            requestAnimationFrame(() => { pending = false; bind(); });
          };
          const resizeObserver = new ResizeObserver(schedule);
          const bind = () => {
            const surface = document.querySelector('#screen');
            if (!surface) return;
            if (!styled) {
              styled = true;
              const style = document.createElement('style');
              style.textContent = 'footer { display: none } html, body, #screen, canvas, img { user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; touch-action: none; }';
              document.head.append(style);
            }
            if (!observed.has(surface)) { observed.add(surface); resizeObserver.observe(surface); }
            surface.querySelectorAll('canvas, img').forEach(frame => {
              if (!observed.has(frame)) { observed.add(frame); resizeObserver.observe(frame); }
            });
            report();
          };
          const mutationObserver = new MutationObserver(records => {
            if (records.some(r => r.type === 'childList' || r.oldValue !== r.target.getAttribute(r.attributeName))) schedule();
          });
          mutationObserver.observe(document.querySelector('#screen') || document.documentElement, {
            childList: true, subtree: true, attributes: true, attributeOldValue: true,
            attributeFilter: ['hidden', 'style', 'class', 'width', 'height']
          });
          window.addEventListener('resize', schedule);
          bind();
        })();
        """

    @MainActor class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        var origin: URL?
        var requested: URL?
        var browser: BrowserCallbacks?
        var tunneled = true
        var ready = false
        var urlObservation: NSKeyValueObservation?
        var onSimulatorScreen: ((Result<(rect: CGRect, aspect: CGFloat?), Error>) -> Void)?
        var isDismantled = false

        private func matchesOrigin(_ url: URL) -> Bool {
            guard let origin else { return false }
            return url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard !isDismantled else { return }
            let source = message.frameInfo.securityOrigin
            guard message.frameInfo.isMainFrame, source.protocol == origin?.scheme, source.host == origin?.host,
                  source.port == origin?.port, let values = message.body as? [Double] else { return }
            guard values.count >= 4, values.allSatisfy(\.isFinite), values[2] > 0, values[3] > 0 else {
                onSimulatorScreen?(.success((.zero, nil)))
                return
            }
            let rect = CGRect(x: values[0], y: values[1], width: values[2], height: values[3])
                .intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
            let aspect: CGFloat? = values.count >= 5 && values[4] > 0.1 && values[4] < 10 ? CGFloat(values[4]) : nil
            onSimulatorScreen?(.success((rect, aspect)))
        }

        func reportNavigation(_ view: WKWebView) {
            guard let url = view.url else { return }
            if tunneled, matchesOrigin(url) { browser?.didNavigate(view) }
            else if !tunneled, case .publicWeb = ChatLink(url: url) { browser?.didNavigate(view) }
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { reportNavigation(webView) }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { reportNavigation(webView) }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            reportFailure(error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            reportFailure(error)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            reportFailure(WKError(.webContentProcessTerminated))
        }

        private func reportFailure(_ error: Error) {
            guard !isDismantled, (error as? URLError)?.code != .cancelled else { return }
            onSimulatorScreen?(.failure(error))
            browser?.didFail(error)
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
            guard !isDismantled, let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if let browser {
                if tunneled && matchesOrigin(url) {
                    if navigationAction.targetFrame == nil { webView.load(navigationAction.request) }
                    decisionHandler(navigationAction.targetFrame == nil ? .cancel : .allow)
                } else if !tunneled, case .publicWeb = ChatLink(url: url), !browser.requiresTunnel(url) {
                    if navigationAction.targetFrame == nil { webView.load(navigationAction.request) }
                    decisionHandler(navigationAction.targetFrame == nil ? .cancel : .allow)
                } else if tunneled, navigationAction.targetFrame?.isMainFrame != false,
                          browser.isLogicalOrigin(url), let origin,
                          let rewrittenURL = ChatLink.replacingOrigin(of: url, with: origin) {
                    var rewritten = navigationAction.request
                    rewritten.url = rewrittenURL
                    decisionHandler(.cancel)
                    webView.load(rewritten)
                } else {
                    decisionHandler(.cancel)
                    if navigationAction.targetFrame?.isMainFrame != false, let target = ChatLink(url: url) {
                        switch target {
                        case .localWeb where tunneled || navigationAction.navigationType == .linkActivated:
                            browser.openOtherPage(url)
                        case .publicWeb where navigationAction.navigationType == .linkActivated:
                            browser.openOtherPage(url)
                        default: break
                        }
                    }
                }
                return
            }
            decisionHandler(navigationAction.targetFrame != nil && matchesOrigin(url) ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
            guard !isDismantled, let url = navigationResponse.response.url else {
                decisionHandler(.cancel)
                return
            }
            if browser != nil, !tunneled, case .publicWeb = ChatLink(url: url) { decisionHandler(.allow) }
            else { decisionHandler(matchesOrigin(url) && (tunneled || browser == nil) ? .allow : .cancel) }
        }
    }
}

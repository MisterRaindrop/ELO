import SwiftUI
import UIKit
import WebKit
import MoshiCore

/// Embedded mobile browser preview for localhost dev servers running on the paired Mac,
/// routed through ELO's authenticated preview tunnel (`HostPreviewBridge`) so loopback-only
/// servers are reachable over Tailscale or Relay, with 1-tap "Screenshot → Send to Agent".
struct LocalPreviewSheet: View {
    let hostID: String
    let projectPath: String?
    var onSendScreenshot: ((_ pngData: Data, _ pageURL: String) -> Void)? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @State private var ports: [RemotePreviewPort] = []
    @State private var selectedPort: Int?
    @State private var customURLText = ""
    @State private var bridge = HostPreviewBridge()
    @State private var directURL: URL?
    @State private var logicalURLString: String?
    @State private var webView: WKWebView?
    @State private var previewIdentity = UUID()
    @State private var loadingPorts = false
    @State private var startingTunnel = false
    @State private var error: String?
    @State private var screenshot = PreviewScreenshot()
    @State private var openTask: Task<Void, Never>?
    @State private var portRefresh = 0
    @State private var suspendedPort: (port: Int, path: String)?

    private var activeURL: URL? { bridge.url ?? directURL }
    private var activeCookie: String? { bridge.url != nil ? bridge.cookieValue : nil }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                portBar
                Divider()
                if let message = error ?? bridge.error {
                    ErrorText(text: message)
                        .padding(12)
                }
                if let snapshotNotice = screenshot.notice {
                    Label(snapshotNotice, systemImage: "checkmark.circle.fill")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.green)
                        .padding(.vertical, 6)
                }
                if let activeURL {
                    LocalPreviewWebView(
                        url: activeURL,
                        cookie: activeCookie,
                        onWebView: { webView = $0 },
                        browser: .init(
                            didNavigate: { view in
                                guard let location = view.url else { return }
                                if bridge.url != nil, let logicalURLString, let origin = URL(string: logicalURLString) {
                                    self.logicalURLString = ChatLink.replacingOrigin(of: location, with: origin)?.absoluteString
                                } else {
                                    logicalURLString = location.absoluteString
                                }
                            },
                            didFail: { err in
                                error = err.localizedDescription
                            },
                            openOtherPage: { url in
                                if case .localWeb(_, let port) = ChatLink(url: url) {
                                    openPort(port, path: Self.requestPath(url))
                                } else {
                                    openExternalURL(url)
                                }
                            }
                        )
                    )
                    .id(previewIdentity)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if startingTunnel {
                    ProgressView("正在建立 ELO 网页隧道…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ContentUnavailableView(
                        "未检测到本地前端服务",
                        systemImage: "safari",
                        description: Text("在 Mac 启动 dev server 后点刷新，或在上方直接输入端口（通过 ELO 加密隧道打开）。")
                    )
                }
            }
            .background(palette.background)
            .navigationTitle("Localhost 预览")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        stopPreview()
                        dismiss()
                    }
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if onSendScreenshot != nil, activeURL != nil {
                        Button {
                            captureAndSendScreenshot()
                        } label: {
                            Label("截图发给 Agent", systemImage: "camera.viewfinder")
                        }
                        .disabled(screenshot.isSending)
                    }
                    Button {
                        if let webView { webView.reload() }
                        if !loadingPorts { portRefresh += 1 }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                }
            }
            .task(id: scenePhase == .background ? nil : portRefresh) {
                guard scenePhase != .background else { return }
                if let resume = suspendedPort {
                    suspendedPort = nil
                    openPort(resume.port, path: resume.path)
                } else {
                    await loadPorts()
                }
            }
            .onChange(of: scenePhase) { _, phase in
                guard phase == .background else { return }
                screenshot.cancel()
                guard bridge.url != nil || startingTunnel, let selectedPort else { return }
                let path = logicalURLString.flatMap(URL.init(string:)).map(Self.requestPath) ?? "/"
                suspendedPort = (selectedPort, path)
                stopPreview()
            }
            .onDisappear { stopPreview() }
        }
    }

    private var portBar: some View {
        VStack(spacing: 8) {
            if !ports.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(ports) { item in
                            let selected = selectedPort == item.port
                            Button {
                                openPort(item.port, path: "/")
                            } label: {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(selected ? palette.background : Color.green)
                                        .frame(width: 6, height: 6)
                                    Text(":\(item.port)")
                                        .font(.caption.monospacedDigit().weight(.semibold))
                                    if !item.process.isEmpty {
                                        Text(item.process)
                                            .font(.caption2)
                                            .lineLimit(1)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(selected ? palette.ink : palette.fill, in: Capsule())
                                .foregroundStyle(selected ? palette.background : palette.ink)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 12)
                }
            }

            HStack(spacing: 8) {
                TextField("端口（如 3000）或 URL", text: $customURLText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .font(.footnote.monospaced())
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 10))
                    .onSubmit { openCustomInput() }
                if startingTunnel || loadingPorts {
                    ProgressView().controlSize(.small)
                } else {
                    Button("打开") { openCustomInput() }
                        .font(.footnote.weight(.semibold))
                }
            }
            .padding(.horizontal, 12)
        }
        .padding(.vertical, 8)
        .background(palette.card)
    }

    private func loadPorts() async {
        let client = store.macClient
        guard !Task.isCancelled else { return }
        loadingPorts = true
        error = nil
        defer { loadingPorts = false }
        do {
            let found = try await RemoteWorkspaceToolsClient.listLocalPreviewPorts(
                store: store,
                projectPath: projectPath
            )
            guard !Task.isCancelled, client === store.macClient else { return }
            ports = found
            if activeURL == nil, !startingTunnel, let first = found.first {
                openPort(first.port, path: "/")
            }
        } catch {
            guard !Task.isCancelled, client === store.macClient else { return }
            self.error = error.localizedDescription
        }
    }

    static func requestPath(_ url: URL) -> String {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return "/" }
        return (parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath)
            + (parts.percentEncodedQuery.map { "?" + $0 } ?? "")
            + (parts.percentEncodedFragment.map { "#" + $0 } ?? "")
    }

    private func stopPreview() {
        openTask?.cancel()
        openTask = nil
        startingTunnel = false
        screenshot.cancel()
        webView = nil
        bridge.stop()
        bridge.error = nil
    }

    private func openPort(_ port: Int, path: String) {
        stopPreview()
        selectedPort = port
        customURLText = "http://127.0.0.1:\(port)\(path == "/" ? "" : path)"
        logicalURLString = customURLText
        error = nil
        directURL = nil
        MoshiHaptics.play(.selection)

        guard let client = store.macClient else {
            error = "尚未连接 Mac 端 ELO，无法建立预览隧道。"
            return
        }
        guard store.capabilities.contains("mobile:preview") else {
            // Fall back to direct URL only when the paired host does not advertise preview tunneling.
            if let fallback = RemoteWorkspaceToolsClient.buildPreviewURL(port: port, baseURL: client.credentials.baseURL) {
                directURL = fallback
                previewIdentity = UUID()
            } else {
                error = "当前 Mac 端 ELO 未开启网页隧道，无法访问仅监听 localhost 的端口。"
            }
            return
        }

        startingTunnel = true
        let resolvedHostID = hostID.isEmpty ? (store.chatLinkHostID ?? store.snapshot.hosts.first?.id ?? "local") : hostID
        openTask = Task {
            defer {
                if !Task.isCancelled {
                    startingTunnel = false
                    openTask = nil
                }
            }
            guard !Task.isCancelled else { return }
            do {
                try await bridge.start(client: client, hostID: resolvedHostID, port: port, initialPath: path)
                guard !Task.isCancelled else { return }
                previewIdentity = UUID()
            } catch {
                guard !Task.isCancelled else { return }
                self.error = "建立本地端口隧道失败：\(error.localizedDescription)"
            }
        }
    }

    private func openCustomInput() {
        let trimmed = customURLText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let port = Int(trimmed), (1...65535).contains(port) {
            openPort(port, path: "/")
            return
        }
        let withScheme = trimmed.contains("://") ? trimmed : "http://\(trimmed)"
        guard let url = URL(string: withScheme) else {
            error = "请输入有效的端口号或网址。"
            return
        }
        let host = url.host?.lowercased() ?? ""
        if ["localhost", "127.0.0.1", "::1"].contains(host), let port = url.port, (1...65535).contains(port) {
            openPort(port, path: Self.requestPath(url))
            return
        }
        openExternalURL(url)
    }

    private func openExternalURL(_ url: URL) {
        stopPreview()
        selectedPort = url.port
        directURL = url
        logicalURLString = url.absoluteString
        previewIdentity = UUID()
    }

    private func captureAndSendScreenshot() {
        guard let onSendScreenshot else { return }
        error = nil
        let page = logicalURLString ?? webView?.url?.absoluteString ?? "localhost"
        screenshot.capture(webView, page: page, send: { data, page in
            onSendScreenshot(data, page)
            return nil
        }, failure: { error = $0 }) {
            stopPreview()
            dismiss()
        }
    }
}

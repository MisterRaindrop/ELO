import SwiftUI
import MoshiCore

extension WorkspaceStore {
    var defaultChatHostID: String? {
        let hosts = snapshot.hosts
        return hosts.first(where: { $0.isLocal == true })?.id ?? hosts.first {
            $0.isLocal == nil &&
            $0.port == 22 && ["localhost", "127.0.0.1", "::1", "[::1]"].contains($0.address.lowercased())
        }?.id
    }

    var chatLinkHostID: String? {
        defaultChatHostID ?? (capabilities.contains("daily-chat:list") ? "moshi-core" : nil)
    }
}

extension View {
    func chatLinkPreviews(hostID: String? = nil, workingDirectory: String? = nil) -> some View {
        modifier(ChatLinkPreviews(hostID: hostID, workingDirectory: workingDirectory))
    }
}

private struct ChatLinkPreviews: ViewModifier {
    let hostID: String?
    let workingDirectory: String?
    @Environment(WorkspaceStore.self) private var store
    @State private var preview: Preview?

    private enum Preview: Identifiable {
        case web(URL, String)
        case file(RemoteFilePreview.Request)
        case unavailable

        var id: String {
            switch self {
            case .web(let url, let host): "\(host):\(url.absoluteString)"
            case .file(let file): "\(file.hostID):\(file.path)"
            case .unavailable: "unavailable"
            }
        }
    }

    func body(content: Content) -> some View {
        content.environment(\.openURL, OpenURLAction { url in
            guard let link = ChatLink(url: url) else { return url.scheme == "mailto" ? .systemAction : .discarded }
            let host = hostID ?? store.chatLinkHostID
            switch link {
            case .localWeb(let url, _):
                preview = host.map { .web(url, $0) } ?? .unavailable
            case .publicWeb(let url):
                let selected = store.snapshot.hosts.first { $0.id == host }?.address
                if store.preferences.resolvedLinkOpenMode == .external, !link.usesHostTunnel(selectedHost: selected) {
                    UIApplication.shared.open(url)
                }
                else { preview = .web(url, host ?? "") }
            case .file(let path):
                preview = host.map { .file(.init(hostID: $0, path: path, workingDirectory: workingDirectory ?? "~",
                                                 highlightLine: ChatLink.fileLine(in: url))) } ?? .unavailable
            }
            return .handled
        })
        .sheet(item: $preview) { item in
            switch item {
            case .web(let url, let host):
                NavigationStack {
                    HostPreviewView(initialHostID: host, initialURL: url)
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { preview = nil } } }
                }
            case .file(let request):
                RemoteFilePreview(file: request)
            case .unavailable:
                ContentUnavailableView("找不到预览所在的 Mac", systemImage: "desktopcomputer")
            }
        }
    }
}

import SwiftUI
import UIKit

/// Native iOS Share Extension view controller hosting a compact SwiftUI preview sheet.
final class MoshiShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        let host = UIHostingController(rootView: MoshiShareSheetView(
            items: items,
            onCancel: { [weak self] in
                self?.extensionContext?.cancelRequest(withError: NSError(domain: "MoshiShare", code: 0))
            },
            onFinish: { [weak self] openURL in
                self?.finishAndOpen(openURL)
            }
        ))
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        host.view.backgroundColor = .clear
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)
    }

    @MainActor
    private func finishAndOpen(_ url: URL) {
        // Attempt opening host app via responder chain where supported; always complete the request cleanly.
        var responder: UIResponder? = self
        while let current = responder {
            if let application = current as? UIApplication {
                application.open(url, options: [:], completionHandler: nil)
                break
            }
            responder = current.next
        }
        extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
    }
}

private struct MoshiShareSheetView: View {
    let items: [NSExtensionItem]
    let onCancel: () -> Void
    let onFinish: (URL) -> Void

    @State private var sendTask: Task<Void, Never>?
    private var sending: Bool { sendTask != nil }
    @State private var statusText = "将内容保存到 ELO 收件箱，打开应用后可一键发送给会话或 Chat。"
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 12) {
                    Image(systemName: "terminal")
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(width: 44, height: 44)
                        .background(Color.black, in: .rect(cornerRadius: 11))
                    VStack(alignment: .leading, spacing: 3) {
                        Text("发给 ELO")
                            .font(.headline)
                        Text("共 \(items.count) 项共享内容")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                }

                Text(statusText)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)

                if let errorText {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }

                Spacer(minLength: 0)

                Button {
                    guard !sending else { return }
                    sendTask = Task { await send() }
                } label: {
                    HStack {
                        if sending { ProgressView().tint(.white) }
                        Text(sending ? "正在保存…" : "发送到 ELO")
                            .font(.body.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity, minHeight: 46)
                    .foregroundStyle(.white)
                    .background(Color.black, in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(sending)
            }
            .padding(20)
            .onDisappear { sendTask?.cancel() }
            .navigationTitle("发给 ELO")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        sendTask?.cancel()
                        onCancel()
                    }
                }
            }
        }
    }

    @MainActor
    private func send() async {
        guard !Task.isCancelled else { return }
        errorText = nil
        do {
            let result = try await SharePayloadExtractor.extract(from: items)
            guard !Task.isCancelled else { return }
            statusText = "已保存到 ELO 收件箱"
            onFinish(result.openURL)
        } catch {
            sendTask = nil
            guard !Task.isCancelled else { return }
            errorText = error.localizedDescription
        }
    }
}

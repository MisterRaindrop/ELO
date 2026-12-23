import SwiftUI
import WebKit

/// One screenshot per browser. A page change invalidates both capture and
/// delayed dismissal, including a WebKit callback that arrives after close.
@MainActor @Observable
final class PreviewScreenshot {
    private var task: Task<Void, Never>?
    private(set) var notice: String?
    var isSending: Bool { task != nil }

    func cancel() {
        task?.cancel()
        task = nil
        notice = nil
    }

    func capture(_ view: WKWebView?, page: String,
                 send: @escaping @MainActor (Data, String) async -> String?,
                 failure: @escaping @MainActor (String) -> Void,
                 finish: @escaping @MainActor () -> Void) {
        guard !isSending else { return }
        task = Task { [weak self, weak view] in
            defer { if !Task.isCancelled { self?.task = nil } }
            guard !Task.isCancelled else { return }
            guard let image = try? await view?.takeSnapshot(configuration: nil),
                  let data = await Self.encode(image) else {
                guard !Task.isCancelled else { return }
                MoshiHaptics.play(.errorOrAbort)
                failure("未能截取当前页面，请等页面加载完成后重试。")
                return
            }
            guard !Task.isCancelled else { return }
            let error = await send(data, page)
            guard !Task.isCancelled else { return }
            if let error {
                MoshiHaptics.play(.errorOrAbort)
                failure(error)
                return
            }
            MoshiHaptics.play(.buildSucceeded)
            self?.notice = "已截取页面并附加到当前 Agent 会话"
            do { try await Task.sleep(for: .milliseconds(650)) } catch { return }
            finish()
        }
    }

    @concurrent static func encode(_ image: UIImage) async -> Data? {
        guard !Task.isCancelled else { return nil }
        return image.pngData()
    }
}

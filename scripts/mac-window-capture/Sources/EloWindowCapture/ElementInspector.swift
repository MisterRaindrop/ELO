import ApplicationServices
import CoreGraphics
import Foundation

public final class ElementInspector: ElementInspecting, @unchecked Sendable {
    public init() {}

    public func inspect(
        normalizedX: Double,
        normalizedY: Double,
        target: TargetWindowSnapshot
    ) async -> InspectionResult {
        guard let target = WindowCatalog.refresh(target) else {
            return InspectionResult(appName: target.appName, bundleID: target.bundleID, windowTitle: "",
                                    windowWidth: 0, windowHeight: 0, x: normalizedX, y: normalizedY,
                                    ax: nil, cdp: nil, warning: "Window unavailable.")
        }
        let bounds = target.bounds
        let nx = min(1, max(0, normalizedX))
        let ny = min(1, max(0, normalizedY))
        let pt = WindowFocus.point(x: nx, y: ny, bounds: bounds)

        let trusted = AXIsProcessTrusted()
        let ax = trusted ? inspectAX(pid: target.pid, at: pt, in: bounds) : nil
        var cdp: CDPElementSummary?
        if let port = target.cdpPort {
            cdp = await LocalCDP().inspect(port: port, title: target.windowTitle, x: nx, y: ny)
        }

        return InspectionResult(
            appName: target.appName,
            bundleID: target.bundleID,
            windowTitle: target.windowTitle,
            windowWidth: Int(bounds.width.rounded()),
            windowHeight: Int(bounds.height.rounded()),
            x: nx,
            y: ny,
            ax: ax,
            cdp: cdp,
            warning: trusted ? nil : "未授予 macOS 辅助功能权限，仅附加坐标与截图"
        )
    }

    private func inspectAX(pid: pid_t, at pt: CGPoint, in bounds: CGRect) -> AXElementSummary? {
        let appEl = AXUIElementCreateApplication(pid)
        // Chromium exposes its full accessibility tree on demand.
        _ = AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        var hitElement: AXUIElement?
        guard AXUIElementCopyElementAtPosition(appEl, Float(pt.x), Float(pt.y), &hitElement) == .success,
              let hitElement else { return nil }

        let leaf = AXLabel(hitElement)
        var path = [leaf.breadcrumb].compactMap { $0 }
        var node = hitElement
        for _ in 0..<4 {
            guard let parent = node.parentElement else { break }
            if let crumb = AXLabel(parent).breadcrumb { path.append(crumb) }
            node = parent
        }

        let pixels = hitElement.pixelFrame(in: bounds)
        let frame = pixels.flatMap { rect -> NormalizedRect? in
            guard bounds.width > 0, bounds.height > 0 else { return nil }
            return NormalizedRect(
                x: rect.x / bounds.width, y: rect.y / bounds.height,
                width: rect.width / bounds.width, height: rect.height / bounds.height
            )
        }
        return AXElementSummary(
            role: leaf.role,
            subrole: hitElement.textAttribute(kAXSubroleAttribute),
            title: leaf.title,
            description: hitElement.textAttribute(kAXDescriptionAttribute),
            identifier: leaf.identifier,
            value: hitElement.shortValue,
            frame: frame,
            pixelFrame: pixels,
            path: path.reversed()
        )
    }
}

// MARK: - Accessibility

private struct AXLabel {
    let role: String?
    let title: String?
    let identifier: String?

    init(_ element: AXUIElement) {
        role = element.textAttribute(kAXRoleAttribute)
        title = element.textAttribute(kAXTitleAttribute)
        identifier = element.textAttribute(kAXIdentifierAttribute)
    }

    var breadcrumb: String? {
        guard let role else { return nil }
        if let identifier { return "\(role)#\(identifier.prefix(48))" }
        if let title { return "\(role)(\(title.prefix(48)))" }
        return role
    }
}

private extension AXUIElement {
    func attribute(_ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(self, name as CFString, &value) == .success else { return nil }
        return value
    }

    func textAttribute(_ name: String) -> String? {
        guard let string = attribute(name) as? String else { return nil }
        let text = string.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : String(text.prefix(160))
    }

    var shortValue: String? {
        guard let raw = attribute(kAXValueAttribute) else { return nil }
        let text = (raw as? String) ?? (raw as? NSNumber)?.stringValue
        return text.map { String($0.prefix(120)) }
    }

    var parentElement: AXUIElement? {
        guard let raw = attribute(kAXParentAttribute),
              CFGetTypeID(raw) == AXUIElementGetTypeID(), !CFEqual(raw, self) else { return nil }
        return (raw as! AXUIElement)
    }

    func geometryAttribute(_ name: String) -> AXValue? {
        guard let raw = attribute(name), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        return (raw as! AXValue)
    }

    func pixelFrame(in bounds: CGRect) -> NormalizedRect? {
        var position = CGPoint.zero
        var size = CGSize.zero
        guard let origin = geometryAttribute(kAXPositionAttribute),
              let extent = geometryAttribute(kAXSizeAttribute),
              AXValueGetValue(origin, .cgPoint, &position),
              AXValueGetValue(extent, .cgSize, &size),
              position.x.isFinite, position.y.isFinite, size.width.isFinite, size.height.isFinite
        else { return nil }
        // AX and Quartz use the same global, top-left coordinate system.
        return NormalizedRect(
            x: position.x - bounds.origin.x, y: position.y - bounds.origin.y,
            width: size.width, height: size.height
        )
    }
}

// MARK: - Local Chrome DevTools Protocol

final class LocalCDP: NSObject, URLSessionTaskDelegate {
    private struct Page: Decodable {
        let type: String
        let title: String?
        let webSocketDebuggerUrl: String?

        var socketURL: URL? {
            guard type == "page", let webSocketDebuggerUrl,
                  let url = URL(string: webSocketDebuggerUrl),
                  let scheme = url.scheme?.lowercased(), ["ws", "wss"].contains(scheme),
                  let host = url.host?.lowercased(), ["127.0.0.1", "localhost", "[::1]", "::1"].contains(host)
            else { return nil }
            return url
        }
    }

    static func endpoint(in data: Data, matching title: String, port: Int) throws -> URL? {
        guard !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        let matches = try JSONDecoder().decode([Page].self, from: data)
            .filter { $0.type == "page" && $0.title == title }
        guard matches.count == 1, let url = matches.first?.socketURL, url.port == port else { return nil }
        return url
    }

    private struct Reply: Decodable {
        struct Evaluation: Decodable {
            struct RemoteObject: Decodable {
                let value: CDPElementSummary?
            }
            let result: RemoteObject
        }
        let id: Int?
        let result: Evaluation?
    }

    // Keep both discovery and the WebSocket handshake local.
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }

    func inspect(port: Int, title: String, x: Double, y: Double) async -> CDPElementSummary? {
        guard (1...65535).contains(port),
              let url = URL(string: "http://127.0.0.1:\(port)/json/list") else { return nil }
        let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        let endpoint = await timed(.seconds(1)) { () throws -> URL? in
            let request = URLRequest(url: url, timeoutInterval: 1.0)
            let (data, response) = try await session.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
            return try Self.endpoint(in: data, matching: title, port: port)
        }
        guard let endpoint, !Task.isCancelled else { return nil }

        let socket = session.webSocketTask(with: URLRequest(url: endpoint, timeoutInterval: 1.2))
        defer { socket.cancel() }
        return await timed(.milliseconds(1200)) {
            let request: [String: Any] = [
                "id": 1, "method": "Runtime.evaluate",
                "params": ["expression": Self.expression(x: x, y: y), "returnByValue": true]
            ]
            let payload = try JSONSerialization.data(withJSONObject: request)
            socket.resume()
            try await socket.send(.string(String(decoding: payload, as: UTF8.self)))
            while !Task.isCancelled {
                let data: Data
                switch try await socket.receive() {
                case .string(let text): data = Data(text.utf8)
                case .data(let bytes): data = bytes
                @unknown default: return nil
                }
                let reply = try JSONDecoder().decode(Reply.self, from: data)
                if reply.id == 1 { return reply.result?.result.value }
            }
            return nil
        }
    }

    // Request timeouts alone don't bound a pending WebSocket receive or a stream of events.
    private func timed<T: Sendable>(
        _ duration: Duration, operation: @escaping @Sendable () async throws -> T?
    ) async -> T? {
        let (stream, continuation) = AsyncStream<T>.makeStream()
        let timer = Task {
            try await Task.sleep(for: duration)
            continuation.finish()
        }
        let work = Task {
            defer { continuation.finish() }
            if let result = try? await operation() { continuation.yield(result) }
        }
        defer {
            timer.cancel()
            work.cancel()
        }
        var iterator = stream.makeAsyncIterator()
        return await iterator.next()
    }

    private static func expression(x: Double, y: Double) -> String {
        #"""
        (() => {
          const w = window.innerWidth, h = window.innerHeight;
          if (!w || !h) return null;
          const el = document.elementFromPoint(\#(x) * w, \#(y) * h);
          if (!el) return null;
          const token = (prefix, s) => s && s.length <= 48 ? prefix + CSS.escape(s) : '';
          const part = e => e.tagName.toLowerCase() + token('#', e.id) + token('.', e.classList[0]);
          const parent = (!el.id || el.id.length > 48) && el.parentElement ? part(el.parentElement) + ' > ' : '';
          // Don't leave a partial UTF-16 surrogate in the JSON response.
          const clip = (s, n) => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
          const r = el.getBoundingClientRect(), css = getComputedStyle(el), styles = {};
          for (const key of ['fontSize', 'fontWeight', 'fontFamily', 'color', 'backgroundColor',
                             'padding', 'margin', 'borderRadius', 'display', 'gap', 'lineHeight']) {
            if (css[key]) styles[key] = clip(css[key], 160);
          }
          return {
            tagName: el.tagName.toLowerCase(), id: el.id || null,
            className: clip((el.getAttribute('class') || '').trim(), 120) || null,
            selector: parent + part(el), text: clip((el.innerText || '').trim(), 120) || null,
            rect: {x: r.left / w, y: r.top / h, width: r.width / w, height: r.height / h},
            styles
          };
        })()
        """#
    }
}

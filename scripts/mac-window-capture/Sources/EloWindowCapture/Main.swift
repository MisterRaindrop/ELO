import Darwin
import Dispatch
import Foundation
import os
import Security

// The server starts first. Once bound, follow the engine through window replacements
// without retaining it through the engine -> server -> provider chain.
private final class TargetProviderBox: CaptureTargetProvider {
    private struct Callbacks: Sendable {
        var read: @Sendable () -> TargetWindowSnapshot?
        var requestKeyframe: @Sendable () -> Void
    }
    private let callbacks: OSAllocatedUnfairLock<Callbacks>

    init(initial: TargetWindowSnapshot) {
        callbacks = OSAllocatedUnfairLock(initialState: Callbacks(
            read: { initial },
            requestKeyframe: {}
        ))
    }

    func bind(_ provider: any CaptureTargetProvider) {
        callbacks.withLock { state in
            state.read = { [weak provider] in provider?.currentTarget() }
            state.requestKeyframe = { [weak provider] in provider?.requestImmediateKeyframe() }
        }
    }

    func currentTarget() -> TargetWindowSnapshot? {
        let read = callbacks.withLock { $0.read }
        return read()
    }

    func requestImmediateKeyframe() {
        let request = callbacks.withLock { $0.requestKeyframe }
        request()
    }
}

@main
enum EloWindowCaptureCLI {
    static func main() async {
        let args = Array(CommandLine.arguments.dropFirst())
        do {
            switch args.first {
            case "--permissions" where args.count == 1:
                try writeLine(JSONEncoder().encode(WindowCatalog.permissions()))
            case "--list" where args.count == 1:
                let list = await WindowCatalog.listWindows()
                try writeLine(JSONEncoder().encode(list))
            case "--window":
                guard args.count == 2 || (args.count == 4 && args[2] == "--profile"),
                      let id = UInt32(args[1]) else { usage() }
                var profile = CaptureProfile.default
                if args.count == 4 {
                    guard let requested = CaptureProfile(rawValue: args[3]) else { usage() }
                    profile = requested
                }
                guard let target = await WindowCatalog.findWindow(windowID: id) else {
                    fail("Window \(id) not found", code: 2)
                }
                try await capture(initialTarget: target, profile: profile)
            default:
                usage()
            }
        } catch {
            fail(error.localizedDescription)
        }
    }

    private static func capture(initialTarget: TargetWindowSnapshot, profile: CaptureProfile) async throws {
        let token = randomToken()
        let inputInjector = InputInjector()
        let inspector = ElementInspector()
        let targetBox = TargetProviderBox(initial: initialTarget)
        let server = LocalHTTPServer(
            token: token, targetProvider: targetBox, inputHandler: inputInjector, inspector: inspector
        )
        let port = try server.start()
        defer { server.stop() }
        let engine = CaptureEngine(initialTarget: initialTarget, profile: profile, sink: server)
        targetBox.bind(engine)

        // Install before announcing readiness. finish() handles repeated signals and
        // preserves a signal received before the iterator starts waiting.
        let (shutdown, continuation) = AsyncStream<Void>.makeStream()
        let sources = [SIGTERM, SIGINT].map { number in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { continuation.finish() }
            source.resume()
            return source
        }
        defer { sources.forEach { $0.cancel() } }

        do {
            try await engine.start()
            let target = engine.currentTarget() ?? initialTarget
            let ready = StreamReadyAnnouncement(
                port: port, token: token, target: target.windowEntry(onScreen: true)
            )
            try writeAnnouncement(ready)
            var iterator = shutdown.makeAsyncIterator()
            _ = await iterator.next()
        } catch {
            await engine.stop()
            throw error
        }
        await engine.stop()
    }

    private static func randomToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            fail("Could not generate a capture token")
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func writeAnnouncement(_ ready: StreamReadyAnnouncement) throws {
        // MobileSimulator only reads lines starting with {"port":. Keep all other
        // fields and string escaping under the control of the shared Codable model.
        let encoded = try JSONEncoder().encode(ready)
        guard var fields = try JSONSerialization.jsonObject(with: encoded) as? [String: Any] else {
            throw CocoaError(.coderInvalidValue)
        }
        fields.removeValue(forKey: "port")
        let rest = try JSONSerialization.data(withJSONObject: fields, options: .withoutEscapingSlashes)
        var line = Data("{\"port\":\(ready.port),".utf8)
        line.append(contentsOf: rest.dropFirst())
        try writeLine(line)
    }

    private static func writeLine(_ json: Data) throws {
        var line = json
        line.append(0x0A)
        try FileHandle.standardOutput.write(contentsOf: line)
        fflush(nil)
    }

    private static func usage() -> Never {
        fail("Usage: elo-window-capture --permissions | --list | --window <windowID> [--profile default|relay]")
    }

    private static func fail(_ message: String, code: Int32 = 1) -> Never {
        FileHandle.standardError.write(Data("\(message)\n".utf8))
        exit(code)
    }
}

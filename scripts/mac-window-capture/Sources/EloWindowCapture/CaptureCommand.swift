import Darwin
import Dispatch
import Foundation

struct CaptureOptions {
    enum Codec: String { case h264, mjpeg }
    let windowID: UInt32
    let pid: Int32
    let bundleID: String
    let profile: CaptureProfile
    let codec: Codec
    let level: H264Level
    let controlFD: Int32
    let mediaFD: Int32

    init?(_ args: [String]) {
        guard args.count.isMultiple(of: 2) else { return nil }
        var values = [String: String]()
        let allowed: Set<String> = ["--window", "--pid", "--bundle-id", "--profile", "--codec",
                                    "--h264-level", "--control-fd", "--media-fd"]
        for index in stride(from: 0, to: args.count, by: 2) {
            let flag = args[index]
            guard allowed.contains(flag), values[flag] == nil else { return nil }
            values[flag] = args[index + 1]
        }
        guard let id = UInt32(values["--window"] ?? ""), id > 0,
              let owner = Int32(values["--pid"] ?? ""), owner > 0,
              let bundle = values["--bundle-id"], !bundle.isEmpty,
              let profile = CaptureProfile(rawValue: values["--profile"] ?? "default"),
              let codec = Codec(rawValue: values["--codec"] ?? "h264"),
              let level = H264Level(rawValue: values["--h264-level"] ?? (profile == .highFPS ? "5.1" : "auto")),
              let control = Int32(values["--control-fd"] ?? ""), control >= 3,
              let media = Int32(values["--media-fd"] ?? ""), media >= 3, control != media else { return nil }
        windowID = id
        pid = owner
        bundleID = bundle
        self.profile = profile
        self.codec = codec
        self.level = level
        controlFD = control
        mediaFD = media
    }
}

package enum CaptureCommand {
    private static let usage = """
    Usage: elo-window-capture --permissions | --list |
      --window ID --pid PID --bundle-id ID --control-fd FD --media-fd FD
      [--profile default|relay|60fps] [--codec h264|mjpeg] [--h264-level 5.1|5.2]
    """

    package static func run() async {
        let parent = getppid()
        let args = Array(CommandLine.arguments.dropFirst())
        do {
            switch args {
            case ["--help"]: print(usage)
            case ["--permissions"]: try writeLine(JSONEncoder().encode(WindowCatalog.permissions()))
            case ["--list"]: try writeLine(JSONEncoder().encode(await WindowCatalog.listWindows()))
            default:
                guard let options = CaptureOptions(args) else { fail(usage) }
                guard parent > 1, let target = await WindowCatalog.findWindow(windowID: options.windowID),
                      target.matches(id: options.windowID, pid: options.pid, bundleID: options.bundleID)
                else { fail("Window unavailable.", code: 2) }
                try await capture(target: target, options: options, parent: parent)
            }
        } catch {
            fail("Window capture unavailable.")
        }
    }

    private final class EngineTransportHost: RTCSessionTransportHost, @unchecked Sendable {
        private let engine: CaptureEngine
        private let makeL3: @Sendable () -> any VideoFrameConsumer

        init(engine: CaptureEngine, makeL3: @escaping @Sendable () -> any VideoFrameConsumer) {
            self.engine = engine
            self.makeL3 = makeL3
        }

        func switchToWebRTC(consumer: any VideoFrameConsumer, profile: CaptureProfile, maxFPS: Double) throws {
            try engine.switchTransport(to: consumer, profile: profile, maxFPS: maxFPS)
        }

        func restoreL3Consumer() throws {
            try engine.switchTransport(to: makeL3(), profile: nil, maxFPS: nil)
        }
    }

    private final class WeakIPCBox: @unchecked Sendable {
        private let lock = NSLock()
        private weak var value: SocketIPC?
        func set(_ ipc: SocketIPC) { lock.withLock { value = ipc } }
        func send(_ event: RTCEventPayload) {
            lock.withLock { value }?.sendRTCEvent(event)
        }
    }

    private static func capture(target: TargetWindowSnapshot, options: CaptureOptions, parent: pid_t) async throws {
        let (shutdown, continuation) = AsyncStream<Void>.makeStream()
        let injector = InputInjector(target: target)
        let ipcBox = WeakIPCBox()
        let rtc = WebRTCSessionController(injector: injector) { event in
            ipcBox.send(event)
        }
        let ipc = try SocketIPC(controlFD: options.controlFD, mediaFD: options.mediaFD,
                                injector: injector, rtc: rtc) {
            // A hung stopCapture, VT teardown or startup must not keep the helper alive.
            DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + .milliseconds(650)) {
                _exit(0)
            }
            continuation.finish()
        }
        ipcBox.set(ipc)
        let session = ipc.session
        let makeL3: @Sendable () -> any VideoFrameConsumer = {
            options.codec == .h264 ? AVCCConsumer(sink: ipc) : JPEGConsumer(sink: ipc)
        }
        let engine = CaptureEngine(initialTarget: target, profile: options.profile, level: options.level,
                                   consumer: makeL3(), onClose: { session.revoke() })
        let transportHost = EngineTransportHost(engine: engine, makeL3: makeL3)
        rtc.setTransportHost(transportHost)
        ipc.start(provider: engine)
        let watchdog = SessionWatchdog(parent: parent, target: target, session: session)
        defer {
            session.revoke()
            withExtendedLifetime(watchdog) {}
            withExtendedLifetime(transportHost) {}
        }
        guard session.check() else { return }
        do {
            try await engine.start()
            if let live = engine.currentTarget(), session.check() { ipc.announce(live) }
            var iterator = shutdown.makeAsyncIterator()
            _ = await iterator.next()
        } catch {
            session.revoke()
            await engine.stop()
            throw error
        }
        await engine.stop()
    }

    private static func writeLine(_ json: Data) throws {
        var line = json
        line.append(0x0A)
        try FileHandle.standardOutput.write(contentsOf: line)
    }

    private static func fail(_ message: String, code: Int32 = 1) -> Never {
        FileHandle.standardError.write(Data("\(message)\n".utf8))
        exit(code)
    }
}

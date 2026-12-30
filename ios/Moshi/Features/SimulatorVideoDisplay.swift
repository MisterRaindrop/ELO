import AVFoundation
import MoshiCore
import UIKit

/// A verified RTC SDK can supply decoded, display-immediate samples without
/// pulling its own view, display clock or audio device into the app.
@MainActor protocol SimulatorVideoPeer: SimulatorRTCPeer {
    var onVideoReceived: ((Int) -> Void)? { get set }
    var onVideoDecoded: ((Int, CMSampleBuffer) -> Void)? { get set }
}

@MainActor enum SimulatorPlayback {
    static var makePeer: (() -> any SimulatorVideoPeer)?

    static func peer(client: MacClient, capabilities: [String]) -> (any SimulatorVideoPeer)? {
        client.supportsSimulatorRTC(capabilities: capabilities) ? makePeer?() : nil
    }

    static func canContinue(after error: any Error, player: NativeSimulatorPlayer?) -> Bool {
        guard let player, SimulatorRTCError.isTransient(error) else { return false }
        return player.transport.state.isRTC || player.transport.state == .switching(.rtc)
    }
}

/// CADisplayLink coalesces **decoded** frames only. Compressed AVCC deltas must
/// still reach AVFoundation in order. PiP uses the same display layer and must
/// continue to receive samples when UIKit suspends display links.
@MainActor final class SimulatorVideoDisplay: NSObject {
    let layer = AVSampleBufferDisplayLayer()
    var metrics = SimulatorMetrics()
    var onDisplay: ((CMSampleBuffer) -> Void)?
    var onFailure: (() -> Void)?
    var beforeSample: (() -> Void)?
    var onMetrics: ((SimulatorMetrics.Snapshot) -> Void)?
    private var pending: CMSampleBuffer?
    private var link: CADisplayLink?
    private var sampling: Task<Void, Never>?
    private var revision = 0

    private final class Tick: NSObject {
        weak var display: SimulatorVideoDisplay?
        @MainActor @objc func fire(_ link: CADisplayLink) {
            guard let display else { link.invalidate(); return }
            display.present()
        }
    }

    func start() {
        layer.videoGravity = .resizeAspect
        layer.isHidden = false
        metrics = SimulatorMetrics()
        let token = revision
        sampling = Task { [weak self] in
            while !Task.isCancelled {
                self?.readCounters(token: token)
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard let self, self.revision == token else { return }
                self.beforeSample?()
                if let snapshot = self.metrics.sample() { self.onMetrics?(snapshot) }
            }
        }
    }

    private func readCounters(token: Int) {
        layer.sampleBufferRenderer.loadVideoPerformanceMetrics { [weak self] counters in
            guard let counters else { return }
            let displayed = counters.totalNumberOfFrames - counters.numberOfDroppedFrames
            Task { @MainActor in
                guard let self, self.revision == token else { return }
                self.metrics.recordTotal(.present, total: displayed)
            }
        }
    }

    func submitDecoded(_ sample: CMSampleBuffer, pip: Bool) {
        pending = sample
        if pip || UIApplication.shared.applicationState != .active {
            link?.isPaused = true
            present()
            return
        }
        if link == nil {
            let tick = Tick()
            tick.display = self
            let link = CADisplayLink(target: tick, selector: #selector(Tick.fire))
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 120, preferred: 120)
            link.add(to: .main, forMode: .common)
            self.link = link
        }
        link?.isPaused = false
    }

    private func present() {
        guard let sample = pending else {
            link?.isPaused = true
            return
        }
        pending = nil
        let renderer = layer.sampleBufferRenderer
        guard renderer.status != .failed, !renderer.requiresFlushToResumeDecoding else {
            onFailure?()
            return
        }
        guard renderer.isReadyForMoreMediaData else { return }
        renderer.enqueue(sample)
        onDisplay?(sample)
    }

    func dropPending() {
        link?.isPaused = true
        pending = nil
    }

    func clear() {
        revision += 1
        sampling?.cancel()
        sampling = nil
        link?.invalidate()
        link = nil
        pending = nil
        layer.isHidden = true
        layer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
        layer.controlTimebase = nil
        metrics = SimulatorMetrics()
    }
}

/// Shared by the native player, the overlay controls and all WebKit sockets
/// belonging to one simulatorID, including a manual native-to-web handoff.
@MainActor final class SimulatorSessionInput {
    var sequencer: SimulatorInputSequencer
    let legacy: Bool
    var generation = 0
    var release: SimulatorInputPacket?

    init(desktop: Bool, legacy: Bool) {
        sequencer = SimulatorInputSequencer(desktop: desktop)
        self.legacy = legacy
    }

    func freeze() {
        if let end = sequencer.disconnected() { release = end }
    }

    func payload(_ packet: SimulatorInputPacket) -> JSONValue {
        packet.payload(generation: generation, legacy: legacy)
    }

    func webPayload(_ body: Data) -> [String: JSONValue]? {
        guard let input = try? JSONDecoder().decode(JSONValue.self, from: body),
              case let .object(event) = input else { return nil }
        // Validate a batch atomically so a rejected item cannot leave a press active.
        if let batch = event["events"] {
            guard event.count == 1, case let .array(events) = batch, (1...32).contains(events.count) else { return nil }
            var next = sequencer
            var result = [JSONValue]()
            for item in events {
                guard case let .object(fields) = item, let packet = next.make(fields) else { return nil }
                result.append(payload(packet))
            }
            sequencer = next
            var batch: [String: JSONValue] = ["events": .array(result)]
            if generation > 0 { batch["generation"] = .number(Double(generation)) }
            return batch
        }
        guard let packet = sequencer.make(event), case .object(let fields) = payload(packet) else { return nil }
        return fields
    }
}

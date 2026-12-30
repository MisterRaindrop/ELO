import Foundation

/// Use monotonic time for local samples. Capture and encode are reported by the
/// source, never inferred from received frames. Missing measurements stay nil.
public struct SimulatorMetrics: Sendable {
    public enum Stage: CaseIterable, Sendable { case capture, encode, receive, decode, present }

    public struct Snapshot: Equatable, Sendable {
        public let fps: [Stage: Double]
        public let inputRTTMilliseconds: Double?
        public let inputToHostMilliseconds: Double?
        public let hostToClientMilliseconds: Double?
    }

    private struct Meter: Sendable {
        var frames = 0
        var previousTotal: Int?
        var reported: Double?
    }
    private var meters: [Stage: Meter] = [:]
    private var start: TimeInterval
    private var inputs: [String: TimeInterval] = [:]
    private var rtt = [Double]()
    private var upstream = [Double]()
    private var downstream = [Double]()

    public init(now: TimeInterval = ProcessInfo.processInfo.systemUptime) { start = now }

    public mutating func record(_ stage: Stage, count: Int = 1) {
        guard count > 0 else { return }
        meters[stage, default: Meter()].frames += count
    }

    /// AVFoundation counters can reset on flush. Baseline the first reading.
    public mutating func recordTotal(_ stage: Stage, total: Int) {
        guard total >= 0 else { return }
        if let last = meters[stage]?.previousTotal, total >= last {
            record(stage, count: total - last)
        }
        meters[stage, default: Meter()].previousTotal = total
    }

    public mutating func reportSource(captureFPS: Double?, encodeFPS: Double?) {
        for (stage, value) in [(Stage.capture, captureFPS), (.encode, encodeFPS)] {
            if let value, value.isFinite, value >= 0 {
                meters[stage, default: Meter()].reported = value
            }
        }
    }

    public mutating func sent(opId: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard inputs[opId] == nil else { return }
        if inputs.count >= 256, let first = inputs.min(by: { $0.value < $1.value }) {
            inputs[first.key] = nil
        }
        inputs[opId] = now
    }

    /// Only split directions when the peer timestamps have been synchronized
    /// to this clock. RTT also works with a plain HTTP 204 or DataChannel ack.
    public mutating func acknowledged(opId: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime,
                                      hostReceived: TimeInterval? = nil, hostSent: TimeInterval? = nil) {
        guard let sent = inputs.removeValue(forKey: opId), now >= sent else { return }
        rtt.append((now - sent) * 1000)
        if let received = hostReceived, let replied = hostSent, sent <= received, received <= replied, replied <= now {
            upstream.append((received - sent) * 1000)
            downstream.append((now - replied) * 1000)
        }
    }

    /// Close one sampling interval, retaining outstanding acknowledgements.
    public mutating func sample(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Snapshot? {
        let elapsed = now - start
        guard elapsed > 0 else { return nil }
        var fps: [Stage: Double] = [:]
        for (stage, meter) in meters {
            fps[stage] = meter.reported ?? Double(meter.frames) / elapsed
            meters[stage]?.frames = 0
            if meter.reported != nil { meters[stage] = nil }
        }
        func mean(_ values: [Double]) -> Double? { values.isEmpty ? nil : values.reduce(0, +) / Double(values.count) }
        let snapshot = Snapshot(fps: fps, inputRTTMilliseconds: mean(rtt),
                                inputToHostMilliseconds: mean(upstream), hostToClientMilliseconds: mean(downstream))
        start = now
        rtt.removeAll(keepingCapacity: true)
        upstream.removeAll(keepingCapacity: true)
        downstream.removeAll(keepingCapacity: true)
        return snapshot
    }
}

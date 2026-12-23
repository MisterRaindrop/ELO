export { compareBaselines } from "./compare-baselines.mjs";

const PIPELINE = "PipelineReporter";
const GRAPHICS = "Graphics.Pipeline.DrawAndSwap";
const DISPLAY = "Display::DrawAndSwap";
const DISPLAYED = "Display::FrameDisplayed";
const PRESENT_STAGES = new Set([
  "SubmitCompositorFrameToPresentationCompositorFrame",
  "SubmitUpdateDisplayTreeToPresentationCompositorFrame",
  "RendererMainFinishedToPresentationCompositorFrame",
  "SwapEndToPresentationCompositorFrame",
]);
const FRAME_STATES = new Set([
  "STATE_PRESENTED_ALL", "STATE_PRESENTED_PARTIAL", "STATE_DROPPED", "STATE_NO_UPDATE_DESIRED",
]);
const GATE_PCT = 1;
const GATE_SAMPLE_SECONDS = 60;
const CROSS_CHECK_TOLERANCE_PCT = 0.5;

function preserveTraceInteger(key, value, context) {
  if (typeof value !== "number") return value;
  const latencyId = key === "event_latency_id" || key.endsWith(".event_latency_id");
  const unsafeInteger = !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
  return latencyId || unsafeInteger ? context.source : value;
}

function checkedTraceId(id) {
  if (typeof id === "number" && !Number.isSafeInteger(id)) {
    throw new Error("Unsafe numeric trace ID. Pass the original JSON string to preserve large trace integers.");
  }
  return id;
}

function wanted(name) {
  return name === PIPELINE || name === GRAPHICS || name === DISPLAY || name === DISPLAYED || PRESENT_STAGES.has(name) ||
    name === "EventLatency" || /^InputLatency(?:::|$)/.test(name ?? "");
}

function asyncTrack(event) {
  const global = checkedTraceId(event.id2?.global);
  const local = checkedTraceId(event.id2?.local ?? event.id);
  if (global == null && local == null) return checkedTraceId(event.async) ?? null;
  const namespace = global == null ? event.pid : "global";
  return JSON.stringify([namespace, event.cat, event.scope, global ?? local]);
}

function slices(events) {
  const result = [];
  const open = new Map();
  // Chrome JSON clocks use microseconds, independently of displayTimeUnit.
  const ordered = events.filter((event) => event && Number.isFinite(event.ts)).sort((a, b) => a.ts - b.ts);
  for (const event of ordered) {
    const track = `${event.pid ?? "?"}:${event.tid ?? "?"}`;
    const async = asyncTrack(event);
    const { name, ph, ts, dur } = event;
    if (ph === "X" || ph === "I" || ph === "i" || ph === "R" || ph == null) {
      if (wanted(name)) {
        const end = Number.isFinite(dur) && dur >= 0 ? ts + dur : null;
        result.push({ ...event, end, track, async, endPhase: ph });
      }
      continue;
    }
    if (!["B", "E", "b", "e", "S", "F"].includes(ph)) continue;
    const key = ph === "B" || ph === "E" ? track : async;
    if (key === null) continue;
    if (ph === "B" || ph === "b" || ph === "S") {
      const stack = open.get(key) ?? [];
      stack.push({ ...event, track, async });
      open.set(key, stack);
    } else {
      const stack = open.get(key);
      if (!stack?.length) continue;
      const begin = stack.pop();
      if (stack.length === 0) open.delete(key);
      if (name && name !== begin.name) continue;
      if (wanted(begin.name)) {
        result.push({
          ...begin, end: ts, endPhase: ph, args: { ...begin.args, ...event.args },
        });
      }
    }
  }
  const unfinishedReporters = [...open.values()].flat().filter(({ name }) => name === PIPELINE);
  return { slices: result.sort((a, b) => a.ts - b.ts), unfinishedReporters };
}

function value(args, path) {
  return args?.[path] ?? path.split(".").reduce((object, key) => object?.[key], args);
}

function fields(args, sections, keys) {
  for (const section of sections) {
    for (const key of keys) {
      const item = value(args, section ? `${section}.${key}` : key);
      if (item != null) return item;
    }
  }
  return null;
}

const reporterSections = ["frame_reporter", "chrome_frame_reporter", "data.frame_reporter", "data.chrome_frame_reporter", "data", ""];

function reporter(event) {
  const get = (...keys) => fields(event.args, reporterSections, keys);
  const sequence = checkedTraceId(get("frame_sequence", "frameSequence"));
  const source = checkedTraceId(get("frame_source", "frameSource"));
  const host = checkedTraceId(get("layer_tree_host_id", "layerTreeHostId"));
  const state = get("state");
  return {
    event, stream: `${event.pid ?? "?"}:${host ?? "?"}:${source ?? "?"}`,
    sequence: sequence != null && /^\d+$/.test(String(sequence)) ? BigInt(sequence) : null,
    state,
  };
}

function presentationFailed(event) {
  const failed = fields(event.args, ["presentation_feedback", "data", ""], ["failed", "presentation_failed"]);
  const status = fields(event.args, ["presentation_feedback", "data", ""], ["status"]);
  return failed === true || /^(?:canceled|cancelled|failed)$/i.test(String(status));
}

function presentTimestamp(event) {
  const timestamp = fields(event.args, ["presentation_feedback", "data", ""],
    ["presentation_ts", "presentationTimestampUs", "presentation_timestamp_us"]);
  return Number.isFinite(timestamp) && timestamp >= event.ts ? timestamp : null;
}

function reporterPresentation({ event }) {
  return presentationFailed(event) ? null : presentTimestamp(event) ?? event.end;
}

function uniqueTimestamps(values) {
  return [...new Set(values.filter(Number.isFinite))].sort((a, b) => a - b);
}

function percentiles(values) {
  if (values.length === 0) return { p50: null, p95: null, p99: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => {
    const index = p * (sorted.length - 1);
    const lower = Math.floor(index);
    return sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower);
  };
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

function opportunityMetrics(reporters, cycleUs) {
  const groups = new Map();
  for (const row of reporters) {
    const identity = row.sequence == null ? `ts:${row.event.ts}` : `seq:${row.sequence}`;
    const records = groups.get(identity) ?? [];
    records.push(row);
    groups.set(identity, records);
  }
  const counts = { opportunities: 0, missed: 0, noUpdate: 0, unclassified: 0, sequenceGaps: 0, longest: 0, unconfirmed: 0 };
  let running = 0;
  let previous = null;
  let lastCompletePresentation = -Infinity;
  let prevComplete = null;
  let idleBetween = 0;
  let intervalMisses = null;
  for (const rows of groups.values()) {
    const first = rows[0];
    if (first.sequence !== null && previous?.sequence != null) {
      const delta = first.sequence - previous.sequence;
      if (delta > 1n) {
        counts.sequenceGaps += 1;
        prevComplete = null;
        idleBetween = 0;
      }
      if (delta !== 1n) running = 0;
    } else if (previous && first.event.ts - previous.event.ts > 1.5 * cycleUs) {
      running = 0;
    }
    previous = first;
    const states = new Set(rows.map(({ state }) => state));
    if (!rows.every(({ state }) => FRAME_STATES.has(state))) {
      counts.unclassified += 1;
      running = 0;
      prevComplete = null;
      idleBetween = 0;
      continue;
    }
    if (states.size === 1 && states.has("STATE_NO_UPDATE_DESIRED")) {
      counts.noUpdate += 1;
      running = 0;
      if (prevComplete !== null) idleBetween += 1;
      continue;
    }
    counts.opportunities += 1;
    // Forked reporters share an opportunity. Only a new swap satisfies it.
    let presented = Infinity;
    if (states.has("STATE_PRESENTED_ALL")) {
      for (const row of rows) {
        if (row.state !== "STATE_PRESENTED_ALL") continue;
        presented = Math.min(presented, reporterPresentation(row) ?? Infinity);
      }
      if (presented === Infinity) counts.unconfirmed += 1;
    }
    if (Number.isFinite(presented) && presented > lastCompletePresentation) {
      if (prevComplete !== null) {
        intervalMisses = (intervalMisses ?? 0) +
          Math.max(0, Math.round((presented - prevComplete) / cycleUs) - 1 - idleBetween);
      }
      prevComplete = presented;
      idleBetween = 0;
      lastCompletePresentation = presented;
      running = 0;
    } else {
      counts.missed += 1;
      running += 1;
      counts.longest = Math.max(counts.longest, running);
    }
  }
  return { ...counts, intervalMisses };
}

function keyLatency(events, stageEnds, selectedPid) {
  const byTimestamp = new Map();
  for (const event of events) {
    const modern = event.name === "EventLatency";
    if (!modern && !/^InputLatency(?:::|$)/.test(event.name)) continue;
    const data = ["event_latency", "chrome_latency_info2", "chrome_latency_info", "data", ""];
    const type = fields(event.args, data, ["event_type", "type", "source_event_type"]) ?? event.name.split("::")[1];
    if (typeof type !== "string" || !/(?:^|[^a-z])k?(?:raw_?)?key_?(?:press(?:ed)?|down)(?:$|[^a-z])/i.test(type)) continue;
    const rendererPid = fields(event.args, data, ["renderer_pid"]);
    if (selectedPid != null && rendererPid != null && String(rendererPid) !== selectedPid) continue;
    const id = checkedTraceId(fields(event.args, data, ["event_latency_id", "trace_id", "traceId"]));
    const key = JSON.stringify([event.pid, event.ts]);
    const input = byTimestamp.get(key) ?? { asyncKey: null, inputKey: null, latencyMs: Infinity };
    // KeyDown and char can produce separate reporters for the same input time.
    // An async track can also be reused for a different input on a later slice.
    if (event.async != null) input.asyncKey ??= JSON.stringify([event.pid, event.async, id == null ? event.ts : String(id)]);
    if (id != null) input.inputKey ??= JSON.stringify(["input", event.pid, String(id)]);
    const track = event.async ?? event.track;
    // EventLatency substages must share the parent track and terminate with the
    // parent. InputLatency normally ends at GPU swap and needs explicit feedback.
    const stageStart = modern && event.end !== null ? stageEnds.get(track)?.get(event.end) : undefined;
    const timestamp = presentationFailed(event) ? null
      : presentTimestamp(event) ?? (stageStart >= event.ts ? event.end : null);
    if (timestamp !== null) input.latencyMs = Math.min(input.latencyMs, (timestamp - event.ts) / 1000);
    byTimestamp.set(key, input);
  }
  // A legacy reporter can refer to the same input at a different trace time.
  const asyncByInput = new Map();
  for (const { inputKey, asyncKey } of byTimestamp.values()) {
    if (inputKey === null || asyncKey === null) continue;
    if (!asyncByInput.has(inputKey)) asyncByInput.set(inputKey, asyncKey);
    else if (asyncByInput.get(inputKey) !== asyncKey) asyncByInput.set(inputKey, null);
  }
  const samples = new Map();
  for (const [timeKey, { asyncKey, inputKey, latencyMs }] of byTimestamp) {
    const key = asyncKey ?? asyncByInput.get(inputKey) ?? inputKey ?? timeKey;
    samples.set(key, Math.min(samples.get(key) ?? Infinity, latencyMs));
  }
  const measured = [...samples.values()].filter(Number.isFinite);
  return {
    keyToPhotonMs: percentiles(measured),
    keyToPhotonSampleCount: measured.length,
    keyInputsWithoutPresentation: samples.size - measured.length,
  };
}

// Traces with large integer IDs must be passed as the original JSON string so
// the reviver can preserve their digits before they are lost to Number rounding.
export function parseTrace120Hz(trace, {
  refreshHz = 120, frameStream, displayTrack, startUs, endUs, minOpportunities = Math.ceil(GATE_SAMPLE_SECONDS * refreshHz),
} = {}) {
  if (typeof trace === "string") trace = JSON.parse(trace, preserveTraceInteger);
  const events = Array.isArray(trace) ? trace : trace?.traceEvents;
  if (!Array.isArray(events)) throw new Error("Expected a Chrome JSON trace array or an object containing traceEvents");
  if (!Number.isFinite(refreshHz) || refreshHz <= 0) throw new Error("refreshHz must be positive");
  if (!Number.isSafeInteger(minOpportunities) || minOpportunities < 1) throw new Error("minOpportunities must be a positive integer");
  if (startUs != null && endUs != null && startUs >= endUs) throw new Error("Expected startUs < endUs");
  const inWindow = ({ ts }) => (startUs == null || ts >= startUs) && (endUs == null || ts < endUs);
  const { slices: all, unfinishedReporters } = slices(events);
  const included = all.filter(inWindow);
  const openReporters = unfinishedReporters.filter(inWindow).map(reporter);
  const reporters = included.filter(({ name }) => name === PIPELINE).map(reporter);
  const streams = new Map();
  for (const row of [...reporters, ...openReporters]) {
    const stream = streams.get(row.stream) ?? { id: row.stream, reports: 0, updatesOrUnknown: 0 };
    stream.reports += 1;
    if (row.state !== "STATE_NO_UPDATE_DESIRED") stream.updatesOrUnknown += 1;
    streams.set(row.stream, stream);
  }
  const activeStreams = [...streams.values()].filter(({ updatesOrUnknown }) => updatesOrUnknown > 0);
  const selected = frameStream ?? (activeStreams.length === 1 ? activeStreams[0].id : null) ??
    (streams.size === 1 ? streams.keys().next().value : null);
  if (frameStream != null && !streams.has(frameStream)) throw new Error(`Unknown frame stream ${frameStream}; available: ${[...streams.keys()].join(", ")}`);
  const selectedReporters = reporters.filter(({ stream }) => stream === selected);
  const cycleUs = 1_000_000 / refreshHz;
  const metrics = opportunityMetrics(selectedReporters, cycleUs);
  const incomplete = openReporters.filter(({ stream }) => stream === selected).length;
  const missRatePct = metrics.opportunities > 0 ? 100 * metrics.missed / metrics.opportunities : null;

  const pipelineTimes = uniqueTimestamps(selectedReporters.filter(({ state }) =>
    state === "STATE_PRESENTED_ALL" || state === "STATE_PRESENTED_PARTIAL").map(reporterPresentation));
  const displayGroups = new Map();
  for (const event of included) {
    if (event.name !== GRAPHICS && event.name !== DISPLAY && event.name !== DISPLAYED) continue;
    const id = `${event.name}:${event.track}`;
    const output = displayGroups.get(id) ?? [];
    if (!presentationFailed(event)) {
      // The legacy Graphics async end is emitted on presentation feedback.
      // Display::DrawAndSwap's ordinary CPU slice ends before presentation.
      const feedback = presentTimestamp(event);
      let time = feedback;
      if (event.name === DISPLAYED) time = feedback ?? event.ts;
      if (event.name === GRAPHICS && ["e", "F"].includes(event.endPhase)) time = feedback ?? event.end;
      if (time !== null) output.push(time);
    }
    displayGroups.set(id, output);
  }
  if (displayTrack != null && !displayGroups.has(displayTrack)) throw new Error(`Unknown display track ${displayTrack}`);
  const usableTracks = [...displayGroups].filter(([, times]) => times.length > 0);
  const feedbackTracks = usableTracks.filter(([id]) => id.startsWith(DISPLAYED + ":"));
  const preferredTracks = feedbackTracks.length ? feedbackTracks : usableTracks;
  const fallbackTrack = displayTrack ?? (preferredTracks.length === 1 ? preferredTracks[0][0] : null);
  const usePipeline = displayTrack == null && pipelineTimes.length > 0;
  // Frame interval statistics include partial presentations. The pipeline
  // cross-check uses the complete presentations counted by opportunityMetrics.
  const presentations = usePipeline ? pipelineTimes : uniqueTimestamps(displayGroups.get(fallbackTrack) ?? []);
  const intervalsUs = presentations.slice(1).map((time, index) => time - presentations[index]);
  let intervalMisses = metrics.intervalMisses;
  if (displayTrack != null) {
    intervalMisses = intervalsUs.length ? Math.max(0, intervalsUs.reduce((sum, interval) =>
      sum + Math.max(0, Math.round(interval / cycleUs) - 1), 0) - metrics.noUpdate) : null;
  }
  const difference = intervalMisses === null ? null : Math.abs(metrics.missed - intervalMisses);
  // The interval count cannot see misses at the edges of the capture.
  const tolerance = Math.max(1, metrics.opportunities * CROSS_CHECK_TOLERANCE_PCT / 100);
  const structuralReasons = [];
  if (selected === null) structuralReasons.push(activeStreams.length > 1 ? "ambiguous-frame-stream" : "no-frame-stream");
  if (metrics.opportunities < minOpportunities) structuralReasons.push("insufficient-opportunities");
  if (metrics.sequenceGaps > 0) structuralReasons.push("sequence-gaps");
  if (metrics.unclassified > 0) structuralReasons.push("unclassified-opportunities");
  if (metrics.unconfirmed > 0) structuralReasons.push("unconfirmed-presentations");
  if (incomplete > 0) structuralReasons.push("incomplete-reporters");
  const crossCheckReasons = [];
  if (difference === null) crossCheckReasons.push("insufficient-presentation-intervals");
  else if (difference > tolerance) crossCheckReasons.push("presentation-miss-count-disagreement");
  let passed = null;
  if (structuralReasons.length === 0) {
    if (missRatePct >= GATE_PCT) passed = false;
    else if (crossCheckReasons.length === 0) passed = true;
  }

  const stageEnds = new Map();
  for (const stage of all) {
    if (!PRESENT_STAGES.has(stage.name) || stage.end === null || stage.end <= stage.ts) continue;
    const track = stage.async ?? stage.track;
    const ends = stageEnds.get(track) ?? new Map();
    ends.set(stage.end, Math.max(ends.get(stage.end) ?? -Infinity, stage.ts));
    stageEnds.set(track, ends);
  }
  return {
    refreshHz, nominalRefreshPeriodMs: cycleUs / 1000,
    frameStreams: [...streams.values()], selectedFrameStream: selected,
    displayTracks: [...displayGroups].map(([id, times]) => ({ id, presentationCount: times.length })),
    presentationSource: usePipeline ? PIPELINE : presentations.length ? fallbackTrack : null,
    updateOpportunities: metrics.opportunities, missedOpportunities: metrics.missed,
    noUpdateOpportunities: metrics.noUpdate, unclassifiedOpportunities: metrics.unclassified,
    sequenceGapCount: metrics.sequenceGaps, incompleteReporters: incomplete,
    missRatePct, longestConsecutiveDroppedFrames: metrics.opportunities > 0 ? metrics.longest : null,
    missRateGate: {
      thresholdPct: GATE_PCT, minOpportunities,
      passed, reasons: [...structuralReasons, ...crossCheckReasons],
      presentationCrossCheck: { missedOpportunities: intervalMisses, difference, tolerance },
    },
    presentedFrameCount: presentations.length, frameIntervalSampleCount: intervalsUs.length,
    frameIntervalMs: percentiles(intervalsUs.map((interval) => interval / 1000)),
    ...keyLatency(included, stageEnds, selected?.split(":")[0]),
  };
}

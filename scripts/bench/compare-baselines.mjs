const commonContext = ["osVersion", "cpuModel", "profileName", "hostTopology", "visiblePaneCount", "windowCount"];
const displayContext = ["displayRefreshHz", "displayAdaptiveProMotion", "devicePixelRatio"];

function delta(before, after) {
  const a = Number.isFinite(before) ? before : null;
  const b = Number.isFinite(after) ? after : null;
  return { before: a, after: b, delta: a === null || b === null ? null : b - a };
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function measurements(ledger) {
  const keys = ["physicalFootprintBytes", "rssBytes"];
  const snapshot = (samples, getter) => Object.fromEntries(
    keys.map((key) => [key, median(samples.map((sample) => getter(sample)?.[key]))]),
  );
  return Object.fromEntries(["idle", "active"].map((phase) => {
    const samples = ledger?.[phase]?.samples ?? [];
    const roles = new Set(samples.flatMap(({ byRole }) => Object.keys(byRole ?? {})));
    return [phase, {
      totalMedian: snapshot(samples, ({ totals }) => totals),
      medianByRole: Object.fromEntries([...roles].map((role) => [role, snapshot(samples, ({ byRole }) => byRole?.[role])])),
      vmStatDeltaPages: ledger?.[phase]?.vmStatDelta?.pages,
    }];
  }));
}

function packageSizes(ledger) {
  if (!ledger) return {};
  const archiveSizes = {};
  for (const type of ["dmg", "zip"]) {
    const matches = ledger.archives?.filter((archive) => archive.type === type) ?? [];
    if (matches.length === 1) archiveSizes[type] = matches[0].bytes;
  }
  return {
    appBytes: ledger.app?.bytes, bundleBytes: ledger.bundleTotal?.bytes,
    asarBytes: ledger.asar?.total?.bytes, asarHeaderBytes: ledger.asar?.indexHeader?.bytes,
    asarUnpackedBytes: ledger.asarUnpacked?.total?.bytes, frameworksBytes: ledger.frameworks?.bytes,
    resourcesBytes: Object.fromEntries(Object.entries(ledger.resources ?? {}).map(([key, size]) => [key, size.bytes])),
    archiveBytes: archiveSizes,
  };
}

function processPeaks(ledger) {
  const peaks = { idle: {}, active: {} };
  for (const { phase, role, observedFootprint, observedRss, lifetimeFootprint } of ledger?.singleProcessPeak ?? []) {
    if (!Object.hasOwn(peaks, phase)) continue;
    const rolePeaks = peaks[phase][role] ??= {};
    for (const [key, value] of [
      ["observedFootprintBytes", observedFootprint?.bytes],
      ["observedRssBytes", observedRss?.bytes],
      ["lifetimeFootprintBytes", lifetimeFootprint?.bytes],
    ]) {
      if (Number.isFinite(value)) rolePeaks[key] = Math.max(rolePeaks[key] ?? -Infinity, value);
      else rolePeaks[key] ??= null;
    }
  }
  return peaks;
}

function traceMetrics(trace, workload) {
  return {
    updateOpportunities: trace?.updateOpportunities, missRatePct: trace?.missRatePct,
    longestConsecutiveDroppedFrames: trace?.longestConsecutiveDroppedFrames,
    frameIntervalMs: trace?.frameIntervalMs, keyToPhotonMs: trace?.keyToPhotonMs,
    throughputBytesPerSecond: workload?.throughputBytesPerSecond, backlogDrainMs: workload?.backlogDrainMs,
  };
}

function numericDiff(before = {}, after = {}) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return Object.fromEntries([...names].map((key) => {
    const a = before[key];
    const b = after[key];
    if ((a && typeof a === "object") || (b && typeof b === "object")) return [key, numericDiff(a ?? {}, b ?? {})];
    return [key, delta(a, b)];
  }));
}

function contextDifferences(before, after, fields) {
  return fields.flatMap((key) => {
    const a = before?.[key] ?? null;
    const b = after?.[key] ?? null;
    return a === b && a !== null ? [] : [{ field: key, before: a, after: b }];
  });
}

export function compareBaselines(before, after) {
  if (!before || !after) throw new Error("compareBaselines requires two baseline reports");
  const memoryContextDifferences = contextDifferences(before.meta, after.meta, commonContext);
  const traceContextDifferences = [
    ...memoryContextDifferences,
    ...contextDifferences(before.meta, after.meta, displayContext),
    ...contextDifferences(before.workload, after.workload, ["track"]),
  ];
  const provenance = ["gitCommit", "appVersion", "electronVersion", "chromiumVersion", "asarSha256"];
  return {
    buildChanges: contextDifferences(before.meta, after.meta, provenance).filter((row) => row.before !== row.after),
    package: numericDiff(packageSizes(before.package), packageSizes(after.package)),
    memory: {
      contextDifferences: memoryContextDifferences,
      ...numericDiff(measurements(before.memory), measurements(after.memory)),
      singleProcessPeak: numericDiff(processPeaks(before.memory), processPeaks(after.memory)),
    },
    trace: {
      contextDifferences: traceContextDifferences,
      ...numericDiff(traceMetrics(before.trace, before.workload), traceMetrics(after.trace, after.workload)),
      missRateGate: { before: before.trace?.missRateGate?.passed ?? null, after: after.trace?.missRateGate?.passed ?? null },
      historyIntegrity: { before: before.workload?.historyIntegrity ?? null, after: after.workload?.historyIntegrity ?? null },
    },
  };
}

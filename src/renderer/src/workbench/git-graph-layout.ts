import type { RemoteGitCommit, RemoteGitStatus } from "../../../shared/contracts";

export interface GraphLane {
  hash: string;
  colorIndex: number;
  isWorking?: boolean;
}
export interface GraphRow {
  commit: RemoteGitCommit;
  lane: number;
  colorIndex: number;
  incoming: boolean;
  incomingLanes: number[];
  before: GraphLane[];
  after: GraphLane[];
  outgoingEdges: { lane: number; colorIndex: number }[];
}

export function resolveHeadHash(status?: Pick<RemoteGitStatus, "headHash" | "commits">): string | undefined {
  return status?.headHash ?? status?.commits.find(commit => commit.refs.some(ref => ref === "HEAD" || ref.startsWith("HEAD -> ")))?.hash;
}

/** Input is Git's topological (children before parents) order. Refs never allocate lanes. */
export function buildGraphRows(commits: readonly RemoteGitCommit[], options: {
  filtered?: boolean;
  headHash?: string;
  showUncommittedRow?: boolean;
} = {}): GraphRow[] {
  const visible = new Set(commits.map(commit => commit.hash));
  let lanes: GraphLane[] = options.showUncommittedRow && options.headHash && visible.has(options.headHash)
    ? [{ hash: options.headHash, colorIndex: 0, isWorking: true }] : [];
  let nextColor = 0;
  return commits.map(commit => {
    const incomingLanes = lanes.flatMap((lane, index) => lane.hash === commit.hash ? [index] : []);
    let lane = incomingLanes[0] ?? -1;
    if (lane < 0) {
      lane = lanes.length;
      lanes = [...lanes, { hash: commit.hash, colorIndex: nextColor++ }];
    }
    const before = lanes;
    const colorIndex = incomingLanes.map(index => before[index]).find(candidate => !candidate.isWorking)?.colorIndex
      ?? (before[lane].isWorking ? nextColor++ : before[lane].colorIndex);
    const parents = options.filtered ? commit.parentHashes.filter(hash => visible.has(hash)) : commit.parentHashes;
    // Consume every edge that terminates at this node, including the synthetic working edge.
    lanes = before.filter(candidate => candidate.hash !== commit.hash);
    const insertion = Math.min(lane, lanes.length);
    if (parents[0]) lanes.splice(insertion, 0, { hash: parents[0], colorIndex });
    let mergeInsertion = insertion + (parents[0] ? 1 : 0);
    for (const hash of parents.slice(1)) {
      if (!lanes.some(candidate => candidate.hash === hash && !candidate.isWorking)) {
        lanes.splice(Math.min(mergeInsertion, lanes.length), 0, { hash, colorIndex: nextColor++ });
        mergeInsertion++;
      }
    }
    const outgoingEdges = parents.map((hash, parentIndex) => {
      const target = lanes.findIndex(other => other.hash === hash && !other.isWorking && (parentIndex !== 0 || other.colorIndex === colorIndex));
      return { lane: target, colorIndex: lanes[target].colorIndex };
    });
    return { commit, lane, colorIndex, incoming: incomingLanes.length > 0, incomingLanes, before, after: [...lanes], outgoingEdges };
  });
}

export function graphLanePath(fromX: number, fromY: number, toX: number, toY: number): string {
  if (fromX === toX) return `M ${fromX} ${fromY} L ${toX} ${toY}`;
  const middleY = (fromY + toY) / 2;
  return `M ${fromX} ${fromY} C ${fromX} ${middleY}, ${toX} ${middleY}, ${toX} ${toY}`;
}

/** Both renderers use these edges, so convergence and working-tree styling stay identical. */
export function graphRowSegments(row: GraphRow, x: (lane: number) => number, height: number) {
  const center = height / 2;
  const segments: { key: string; d: string; colorIndex: number; isWorking?: boolean }[] = [];
  row.before.forEach((lane, index) => {
    if (row.incomingLanes.includes(index)) {
      segments.push({ ...lane, key: `in-${index}`, d: graphLanePath(x(index), 0, x(row.lane), center) });
    } else if (lane.hash !== row.commit.hash) {
      const afterIndex = row.after.findIndex(other => other.hash === lane.hash && other.colorIndex === lane.colorIndex && !!other.isWorking === !!lane.isWorking);
      if (afterIndex >= 0) segments.push({ ...lane, key: `through-${index}`, d: graphLanePath(x(index), 0, x(afterIndex), height) });
    }
  });
  row.outgoingEdges.forEach((edge, parentIndex) => {
    segments.push({ key: `parent-${parentIndex}`, colorIndex: edge.colorIndex, d: graphLanePath(x(row.lane), center, x(edge.lane), height) });
  });
  return segments;
}

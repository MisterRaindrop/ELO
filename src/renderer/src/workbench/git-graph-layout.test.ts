import { describe, expect, it } from "vitest";
import type { RemoteGitCommit } from "../../../shared/contracts";
import { buildGraphRows, graphRowSegments, resolveHeadHash } from "./git-graph-layout";
const commit = (hash: string, parentHashes: string[] = [], refs: string[] = []): RemoteGitCommit => ({ hash, parentHashes, refs, shortHash: hash, subject: hash, authorName: "Test", authoredAt: "2026-11-28" });
const chain = ["iceberg-all", "b5", "b4", "b3", "b2", "b1"].map((hash, index, hashes) => commit(hash, hashes[index + 1] ? [hashes[index + 1]] : [], index === 5 ? ["HEAD -> datalake/b1-agent"] : [`datalake/${hash}`, `moshi/${hash}`]));
describe("shared graph layout", () => {
  it("resolves filtered merge edges from the visible parents with no floating lanes", () => {
    const rows = buildGraphRows([commit("side", ["base"]), commit("merge", ["hidden", "base"]), commit("base")], { filtered: true });
    expect(rows[1].outgoingEdges).toEqual([{ lane: 1, colorIndex: rows[1].colorIndex }]);
    expect(rows[1].after.map(lane => lane.hash)).toEqual(["base", "base"]);
    const segments = graphRowSegments(rows[1], lane => lane * 14, 26);
    expect(segments.find(edge => edge.key === "parent-0")?.d).toBe("M 14 13 L 14 26");
    expect(segments.filter(edge => edge.key.startsWith("parent-"))).toHaveLength(1);
    for (const row of rows) {
      row.after.forEach((lane, index) => {
        // Every bottom lane has either an outgoing edge or a continuing top lane.
        expect(graphRowSegments(row, x => x * 14, 26).some(edge => edge.colorIndex === lane.colorIndex && edge.d.endsWith(`${index * 14} 26`))).toBe(true);
      });
    }
    expect(rows.at(-1)?.after).toEqual([]);
  });
  it("keeps octopus merge parents in their Git order", () => {
    const [row] = buildGraphRows([commit("merge", ["first", "second", "third", "fourth"])]);
    expect(row.after.map(lane => lane.hash)).toEqual(["first", "second", "third", "fourth"]);
    expect(row.outgoingEdges.map(edge => edge.lane)).toEqual([0, 1, 2, 3]);
  });
  it("keeps the first-parent chain straight regardless of intermediate branch refs", () => {
    const rows = buildGraphRows(chain);
    expect(rows.map(row => row.lane)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(rows.every(row => row.before.length === 1)).toBe(true);
    expect(rows.slice(1).every(row => row.incoming)).toBe(true);
  });
  it("resolves explicit HEAD before attached or detached decorations", () => {
    expect(resolveHeadHash({ headHash: "explicit", commits: chain })).toBe("explicit");
    expect(resolveHeadHash({ commits: chain })).toBe("b1");
    expect(resolveHeadHash({ commits: [commit("detached", [], ["HEAD"])] })).toBe("detached");
  });
  it("connects the working row directly to HEAD at row zero", () => {
    const [row] = buildGraphRows(chain, { showUncommittedRow: true, headHash: "iceberg-all" });
    expect(row.lane).toBe(0);
    expect(row.incomingLanes).toEqual([0]);
    expect(graphRowSegments(row, lane => lane * 14 + 11, 26).find(edge => edge.isWorking)?.d).toBe("M 11 0 L 11 13");
    expect(row.after.some(lane => lane.isWorking)).toBe(false);
  });
  it("keeps working lane zero and all five commits ahead of HEAD on lane one, then joins both at HEAD", () => {
    const rows = buildGraphRows(chain, { showUncommittedRow: true, headHash: "b1" });
    expect(rows.map(row => row.lane)).toEqual([1, 1, 1, 1, 1, 0]);
    for (const row of rows.slice(0, 5)) {
      expect(row.before[0]).toMatchObject({ hash: "b1", isWorking: true });
      expect(row.after[0]).toMatchObject({ hash: "b1", isWorking: true });
      expect(graphRowSegments(row, lane => lane * 14 + 11, 26).find(edge => edge.isWorking)?.d).toBe("M 11 0 L 11 26");
    }
    expect(rows[5].incomingLanes).toEqual([0, 1]);
    expect(rows[5].after).toEqual([]);
    const incoming = graphRowSegments(rows[5], lane => lane * 14 + 11, 26);
    expect(incoming).toHaveLength(2);
    expect(incoming.every(edge => edge.d.endsWith("11 13"))).toBe(true);
  });
  it("draws no phantom top edge when HEAD is absent or filtered out", () => {
    const [row] = buildGraphRows(chain.slice(0, 2), { showUncommittedRow: true, headHash: "b1", filtered: true });
    expect(row.lane).toBe(0); expect(row.incoming).toBe(false);
    expect(graphRowSegments(row, x => x, 26).some(edge => edge.isWorking || edge.key.startsWith("in-"))).toBe(false);
    expect(buildGraphRows([], { showUncommittedRow: true, headHash: "absent" })).toEqual([]);
  });
  it("renders every incoming branch at a shared parent and every parent of a merge", () => {
    const rows = buildGraphRows([commit("merge", ["left", "right"]), commit("left", ["base"]), commit("right", ["base"]), commit("base")]);
    expect(graphRowSegments(rows[0], x => x * 14, 26).filter(edge => edge.key.startsWith("parent"))).toHaveLength(2);
    expect(rows[3].incomingLanes).toEqual([0, 1]);
    const incoming = graphRowSegments(rows[3], x => x * 14, 26);
    expect(incoming).toHaveLength(2);
    expect(incoming.every(edge => edge.d.endsWith("0 13"))).toBe(true);
    expect(rows[3].after).toEqual([]);
  });
});

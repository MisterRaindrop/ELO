import Foundation

public struct GitGraphCommit: Codable, Equatable, Identifiable, Sendable {
    public let hash: String
    public let shortHash: String
    public let parentHashes: [String]
    public let authorName: String
    public let authoredAt: String
    public let refs: [String]
    public let subject: String
    public var id: String { hash }

    public init(hash: String, shortHash: String, parentHashes: [String], authorName: String, authoredAt: String, refs: [String], subject: String) {
        self.hash = hash
        self.shortHash = shortHash
        self.parentHashes = parentHashes
        self.authorName = authorName
        self.authoredAt = authoredAt
        self.refs = refs
        self.subject = subject
    }
}

public enum GitGraphLayout {
    public struct Lane: Equatable, Sendable {
        public let hash: String
        public let colorIndex: Int
        public var isWorking = false
    }

    public struct Edge: Equatable, Sendable {
        public let lane: Int
        public let colorIndex: Int
    }

    public struct Segment: Equatable, Sendable {
        public let from: Int
        public let to: Int
        public let position: Position
        public let colorIndex: Int
        public var dashed = false
        public enum Position: Sendable { case incoming, through, outgoing }
    }

    public struct Row: Identifiable, Equatable, Sendable {
        public let commit: GitGraphCommit?
        public let lane: Int
        public let colorIndex: Int
        public let incomingLanes: [Int]
        public let before: [Lane]
        public let after: [Lane]
        public let outgoingEdges: [Edge]
        public var id: String { commit?.hash ?? "working-tree" }
        public var laneCount: Int { max(before.count, after.count, lane + 1) }

        public var segments: [Segment] {
            var result: [Segment] = []
            result.reserveCapacity(before.count + outgoingEdges.count)
            // Surviving lanes keep their relative order. Skip the newly inserted
            // parents once, instead of searching all of "after" for every lane.
            var next = 0
            for (index, track) in before.enumerated() {
                if track.hash == commit?.hash {
                    if !incomingLanes.isEmpty {
                        result.append(.init(from: index, to: lane, position: .incoming, colorIndex: track.colorIndex, dashed: track.isWorking))
                    }
                } else {
                    while next < after.count && after[next] != track { next += 1 }
                    if next < after.count {
                        result.append(.init(from: index, to: next, position: .through, colorIndex: track.colorIndex, dashed: track.isWorking))
                        next += 1
                    }
                }
            }
            for edge in outgoingEdges {
                result.append(.init(from: lane, to: edge.lane, position: .outgoing, colorIndex: edge.colorIndex, dashed: commit == nil))
            }
            return result
        }
    }

    public static func resolveHeadHash(_ hash: String?, commits: [GitGraphCommit]) -> String? {
        hash ?? commits.first { $0.refs.contains { $0 == "HEAD" || $0.hasPrefix("HEAD -> ") } }?.hash
    }

    /// Git supplies commits in topological order, with children before parents.
    public static func buildGraphRows(_ commits: [GitGraphCommit], filtered: Bool = false, headHash: String? = nil,
                                      showUncommittedRow: Bool = false) -> [Row] {
        let visible = filtered ? Set(commits.lazy.map(\.hash)) : []
        var rows: [Row] = []
        rows.reserveCapacity(commits.count + (showUncommittedRow ? 1 : 0))
        var lanes: [Lane] = []
        var nextColor = 0
        if showUncommittedRow {
            if let headHash, commits.contains(where: { $0.hash == headHash }) {
                lanes = [.init(hash: headHash, colorIndex: 0, isWorking: true)]
            }
            rows.append(.init(commit: nil, lane: 0, colorIndex: 0, incomingLanes: [], before: [], after: lanes,
                              outgoingEdges: lanes.isEmpty ? [] : [.init(lane: 0, colorIndex: 0)]))
        }
        for commit in commits {
            var incoming: [Int] = []
            var liveColor: Int?
            for index in lanes.indices where lanes[index].hash == commit.hash {
                incoming.append(index)
                if liveColor == nil && !lanes[index].isWorking { liveColor = lanes[index].colorIndex }
            }
            let lane = incoming.first ?? lanes.count
            let color = liveColor ?? nextColor
            if liveColor == nil { nextColor += 1 }
            if incoming.isEmpty { lanes.append(.init(hash: commit.hash, colorIndex: color)) }
            let before = lanes
            let parents = filtered ? commit.parentHashes.filter(visible.contains) : commit.parentHashes
            var edges: [Edge] = []
            if incoming.count > 1 {
                lanes.removeAll { $0.hash == commit.hash }
            } else if parents.isEmpty {
                lanes.remove(at: lane)
            }
            if let parent = parents.first {
                let first = Lane(hash: parent, colorIndex: color)
                if incoming.count > 1 {
                    lanes.insert(first, at: lane)
                } else {
                    lanes[lane] = first
                }
                edges.append(.init(lane: lane, colorIndex: color))
                if parents.count > 1 {
                    // The first parent inherits this lane even if another track
                    // already points at it. Secondary parents reuse live tracks.
                    var known = Set(lanes.lazy.filter { !$0.isWorking }.map(\.hash))
                    var inserted: [Lane] = []
                    for parent in parents.dropFirst() where known.insert(parent).inserted {
                        inserted.append(.init(hash: parent, colorIndex: nextColor))
                        nextColor += 1
                    }
                    lanes.insert(contentsOf: inserted, at: lane + 1)
                    var targets: [String: Edge] = [:]
                    for (index, track) in lanes.enumerated() where !track.isWorking && targets[track.hash] == nil {
                        targets[track.hash] = .init(lane: index, colorIndex: track.colorIndex)
                    }
                    for parent in parents.dropFirst() {
                        if let edge = targets[parent] { edges.append(edge) }
                    }
                }
            }
            rows.append(.init(commit: commit, lane: lane, colorIndex: color, incomingLanes: incoming, before: before,
                              after: lanes, outgoingEdges: edges))
        }
        return rows
    }
}

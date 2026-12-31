import Foundation
import ImageIO
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class RemoteStructuredChatTests: XCTestCase {
    func testNewWorkStartsInTerminalAndChatDoesNotLeakAcrossHosts() {
        let flow = NewWorkFlowModel()
        let launch = NewWorkFlowModel.Launch()
        XCTAssertEqual(launch.mode, .terminal)
        launch.mode = .chat
        XCTAssertEqual(launch.mode, .chat)
        XCTAssertEqual(NewWorkFlowModel.Launch().mode, .terminal)
        launch.reset()
        XCTAssertEqual(launch.mode, .terminal)
        XCTAssertFalse(flow.supportsChat(in: WorkspaceStore(initialSnapshot: .empty)))
    }

    func testCreatePayloadUsesCheckoutAndLaunchValues() {
        let flow = NewWorkFlowModel()
        flow.env = .init(kind: .ssh, label: "Atlas", hostID: "uplink:a")
        flow.dir = .init(name: "ELO", path: "/src/ELO", isGit: true, branch: "release")
        flow.branch = "新建 Worktree"
        flow.permission = .ask
        flow.draftText = "  Fix queue  "
        let image = DailyChatImage(name: "input.jpg", mimeType: "image/jpeg", data: "AQ==")
        let agent = MinimalAgentOption(id: "codex:m", brand: "codex", provider: "Codex", model: "M", shortLabel: "M",
                                       isClaude: false, agentCLI: "codex", dailyChatModelID: nil, launchModelID: "m",
                                       supportedEfforts: [.high])
        let input = flow.remoteChatInput(images: [image], option: agent, level: .high)
        XCTAssertEqual(input, [
            "directory": "/src/ELO", "checkout": "worktree", "baseRef": "release",
            "taskName": "Fix-queue", "branchName": "", "agent": "codex", "model": "m",
            "effort": "high", "permission": "default", "prompt": "Fix queue", "images": [image.payload],
            "deferDelivery": true
        ])
        flow.branch = "release"
        flow.permission = .full
        let current = flow.remoteChatInput(images: [])
        XCTAssertEqual(current["checkout"], "current")
        XCTAssertEqual(current["permission"], "full")
        for field in ["baseRef", "taskName", "branchName"] { XCTAssertEqual(current[field], .null) }
        flow.dir = .init(name: "Home", path: "~", isGit: false, branch: nil)
        XCTAssertEqual(flow.remoteChatInput(images: [])["directory"], .null)
    }

    func testChatAndTerminalInterleaveByActivityInHomeAndDrawer() throws {
        var workspace = WorkspaceSnapshot.empty
        workspace.hosts = [.init(id: "atlas", name: "Atlas", address: "atlas.test", username: "dev", port: 22, online: true)]
        func make(_ id: String, minute: Int, chat: Bool = false) -> TerminalSession {
            TerminalSession(id: id, hostID: "atlas", name: id, kind: chat ? .structuredChat : .tmux, directory: "/src/ELO",
                            state: "running", agentType: "codex", lastActivityAt: "2026-12-31T10:0\(minute):00Z",
                            title: chat ? "Review changes" : id)
        }
        workspace.sessions = [make("old", minute: 1), make("new", minute: 3), make("chat:c", minute: 2, chat: true)]
        let topology = WorkspaceTopology(snapshot: workspace, preferences: Preferences())
        let expected = ["new", "chat:c", "old"]
        for group in [SidebarGroupBy.host, .project] {
            let groups = SidebarGroupingEngine.buildGroups(topology: topology, macName: "Studio", groupBy: group,
                                                            sortBy: .recent, hideIdle: false)
            XCTAssertEqual(groups.count, 1)
            let rows = try XCTUnwrap(groups.first?.items)
            XCTAssertEqual(rows.map(\.id), expected)
            XCTAssertEqual(rows.first { $0.id == "chat:c" }?.title, "Review changes")
        }
        let home = WorkHomeEngine.build(topology: topology, isRemote: true, macName: "Studio",
                                        botSnapshot: [:], botStatuses: [:], localBots: [], localMessages: [])
        XCTAssertEqual(home.active.map(\.target), expected.map { .session(id: $0) })
        let live = try MobileInboxSnapshot.parse([
            "items": [[
                "source": "structured_chat", "threadKey": "chat:c", "sessionId": "chat:c", "eventId": "v2",
                "hostId": "atlas", "title": "Review changes", "bucket": "working", "state": "running",
                "timestamp": .number(try XCTUnwrap(workspace.sessions.last?.activityDate).timeIntervalSince1970 * 1000),
                "priority": 0, "archived": false, "unread": false, "bell": false, "actions": ["open"]
            ]], "badgeCount": 0, "updatedAt": "2026-12-31T10:04:00Z"
        ])
        for inbox in [nil, live] {
            let projection = WorkHomeEngine.buildInbox(inboxSnapshot: inbox, topology: topology, isRemote: true,
                                                       macName: "Studio", botSnapshot: [:], botStatuses: [:],
                                                       localBots: [], localMessages: [])
            XCTAssertEqual(projection.working.compactMap(\.sessionID), expected)
        }
    }

    func testConditionalRefreshAndPagedHistory() throws {
        func response(_ version: Int, _ ids: [String], earlier: Bool) throws -> RemoteChatSnapshotResponse {
            let events = ids.map { #"{"id":"\#($0)","kind":"user","text":"\#($0)"}"# }.joined(separator: ",")
            return try JSONDecoder().decode(RemoteChatSnapshotResponse.self, from: Data("""
            {"chatId":"c","version":\(version),"snapshot":{"agent":"codex","status":"working",
             "hasEarlier":\(earlier),"events":[\(events)]}}
            """.utf8))
        }
        var timeline = RemoteChatTimeline()
        try timeline.update(response(2, ["c", "d"], earlier: true))
        timeline.prepend(try XCTUnwrap(response(2, ["a", "b"], earlier: false).snapshot), before: "c")
        try timeline.update(response(3, ["d", "e"], earlier: true))
        try timeline.update(JSONDecoder().decode(RemoteChatSnapshotResponse.self,
            from: Data(#"{"unchanged":true,"chatId":"c","version":3}"#.utf8)))
        XCTAssertEqual(timeline.events.map(\.id), ["a", "b", "c", "d", "e"])
        XCTAssertFalse(timeline.hasEarlier)
        XCTAssertEqual(RemoteChatTimeline.pollDelay(for: "working"), .milliseconds(1200))
        XCTAssertEqual(RemoteChatTimeline.pollDelay(for: "starting"), .milliseconds(1200))
        XCTAssertEqual(RemoteChatTimeline.pollDelay(for: "waiting"), .seconds(4))
        XCTAssertNil(RemoteChatTimeline.pollDelay(for: "idle"))
    }

    func testPhotoBudget() throws {
        let width = 2048, height = 1536
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                             bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                             bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        let pixels = try XCTUnwrap(context.data).bindMemory(to: UInt32.self, capacity: width * height)
        var seed: UInt32 = 1
        for i in 0..<(width * height) {
            seed = seed &* 1664525 &+ 1013904223
            pixels[i] = seed
        }
        let input = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(input, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(destination, try XCTUnwrap(context.makeImage()), nil)
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        XCTAssertGreaterThan(input.length, 1_500_000)
        let photo = try XCTUnwrap(RemoteChatPhotos.compressed(input as Data))
        XCTAssertEqual(photo.mimeType, "image/jpeg")
        XCTAssertLessThanOrEqual(photo.data.utf8.count, 1_500_000)
        XCTAssertLessThan(photo.data.utf8.count * RemoteChatPhotos.limit, 3 * 1024 * 1024)
        let bytes = try XCTUnwrap(Data(base64Encoded: photo.data))
        let decoded = try XCTUnwrap(CGImageSourceCreateWithData(bytes as CFData, nil))
        XCTAssertNotNil(CGImageSourceCreateImageAtIndex(decoded, 0, nil))
        XCTAssertNil(RemoteChatPhotos.compressed(Data()))
    }

    func testPrivateDiagnosticDetails() throws {
        let health = try JSONDecoder().decode(RemoteChatHostHealth.self, from: Data(#"""
        {"available":false,"scriptPresent":false,"reason":"Bearer sensitive","nodeVersion":"v25.9.0"}
        """#.utf8))
        XCTAssertTrue(health.statusText(.zhHans).contains("未部署"))
        XCTAssertTrue(health.statusText(.zhHans).contains("Bearer sensitive"))
        XCTAssertFalse(health.statusText(.zhHans, forReport: true).contains("sensitive"))
    }
}

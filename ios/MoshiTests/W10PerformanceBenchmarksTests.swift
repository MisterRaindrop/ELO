import SwiftUI
import XCTest
@testable import Moshi
import MoshiCore

@MainActor final class W10PerformanceBenchmarksTests: XCTestCase {
    func testDecode4096FragmentedANSIFrames() {
        let text = String(repeating: "\u{1B}[32m通过\u{1B}[0m  swift test  ✅\r\n", count: 32)
        let payload = Data(text.utf8)
        var wire = Data()
        for cursor in 1...4096 {
            wire.append(contentsOf: [1, 0]) // data, uncompressed
            withUnsafeBytes(of: UInt64(cursor).bigEndian) { wire.append(contentsOf: $0) }
            withUnsafeBytes(of: UInt32(payload.count).bigEndian) { wire.append(contentsOf: $0) }
            wire.append(payload)
        }
        // Deliberately split both headers and UTF-8 payloads across reads.
        let chunks = stride(from: 0, to: wire.count, by: 4093).map {
            wire[$0..<min($0 + 4093, wire.count)]
        }
        print("TerminalStreamDecoder: \(wire.count) wire bytes per iteration")
        measure {
            var decoder = TerminalStreamDecoder()
            var count = 0
            var last: TerminalStreamEvent?
            do {
                for chunk in chunks {
                    let events = try decoder.append(chunk)
                    count += events.count
                    last = events.last ?? last
                }
            } catch { XCTFail("Decode failed: \(error)") }
            XCTAssertEqual(count, 4096)
            XCTAssertEqual(last, .data(cursor: 4096, text: text, truncated: false))
        }
    }

    private var messages: [String] {
        (0..<128).map { index in
            "第 \(index) 轮 **构建结果**，请检查 `swift test` 和 [日志](https://example.org)。\n\n" +
                String(repeating: "缓存命中后继续处理下一批数据。", count: 1 + index % 8)
        }
    }

    private func layout(_ messages: [String], with engine: ChatTextLayoutEngine) -> Int {
        messages.reduce(into: 0) { count, text in
            if let row = engine.proseLayout(for: text, width: 354, dark: false, category: .large),
               row.height > 0 { count += 1 }
        }
    }

    func testColdMarkdownAndTextLayout128Rows() {
        let input = messages
        measure {
            // Both levels must be cold, including after XCTest's warm-up iteration.
            let engine = ChatTextLayoutEngine(markdown: ChatMarkdownCache())
            XCTAssertEqual(layout(input, with: engine), input.count)
        }
    }

    func testCachedTextLayout128Rows() {
        let input = messages
        let engine = ChatTextLayoutEngine(markdown: ChatMarkdownCache())
        XCTAssertEqual(layout(input, with: engine), input.count)
        measure {
            XCTAssertEqual(layout(input, with: engine), input.count)
        }
    }

    private func withLongFeed(_ inspect: (ChatFeedView, Int) -> Void) {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 740))
        let host = UIViewController()
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        let items = messages.enumerated().map { index, text in
            ChatFeedRowItem(id: "entry-\(index)", contentSignature: index, proseText: text)
        }
        let feed = ChatFeedCollectionView(
            items: items, dark: false, spacing: 8, horizontalInset: 12, verticalInset: 8,
            leadingMargin: 0, trailingMargin: 0, startAtBottom: true, centersShortContent: false,
            accessibilityID: "test.feed", scrollCommand: nil, onVisibleIDsChanged: nil, onAtBottomChanged: nil,
            onUserScrollingChanged: nil, followsBottom: { true }, onTapBackground: nil, onOpenURL: nil,
            onOpenFile: nil, onCopyText: nil, onSpeakText: nil, makeRowView: { Text($0) }
        )
        let coordinator = feed.makeCoordinator()
        let view = ChatFeedView(frame: window.bounds, collectionViewLayout: coordinator.makeLayout())
        host.view.addSubview(view)
        coordinator.attach(to: view)
        coordinator.apply(parent: feed, to: view)
        view.layoutIfNeeded()
        XCTAssertGreaterThan(view.contentSize.height, view.bounds.height * 2)
        withExtendedLifetime(coordinator) { inspect(view, items.count) }
    }

    // XCUITest samples after a tap has finished. Check the actual UIKit feed
    // before the run loop can perform a delayed scroll or animate from row zero.
    func testFirstLayoutAnchorsLongSessionWithoutAnimatedScroll() {
        withLongFeed { view, count in
            XCTAssertEqual(view.contentOffset.y + view.bounds.height,
                           view.contentSize.height + view.adjustedContentInset.bottom, accuracy: 1)
            XCTAssertTrue(view.indexPathsForVisibleItems.contains(IndexPath(item: count - 1, section: 0)))
            XCTAssertFalse(view.isScrollAnimating)
        }
    }

    func testDisplayLinkCadenceWhileScrollingThroughLongFeed() {
        withLongFeed { view, count in
            let sample = FeedScrollSample(view: view)
            let link = CADisplayLink(target: sample, selector: #selector(FeedScrollSample.tick))
            link.add(to: .main, forMode: .common)
            defer { link.invalidate() }
            guard XCTWaiter.wait(for: [sample.finished], timeout: 15) == .completed else {
                return XCTFail("Display link stalled after \(sample.intervals.count) frames")
            }
            XCTAssertTrue(sample.reachedFirstRow)
            XCTAssertTrue(view.indexPathsForVisibleItems.contains(IndexPath(item: count - 1, section: 0)))
            // Shared simulator load varies, so use a conservative simulator floor
            // and a separate P95 stall bound below.
            let intervals = sample.intervals.sorted()
            let hz = Double(intervals.count) / intervals.reduce(0, +)
            let p95 = intervals[Int(ceil(Double(intervals.count) * 0.95)) - 1]
            print(String(format: "W10 feed: %d display intervals, %.2f Hz, p95 %.2f ms",
                         intervals.count, hz, p95 * 1000))
            XCTAssertGreaterThanOrEqual(hz, 15, "Display-link callbacks fell below the usable scrolling floor")
            XCTAssertLessThanOrEqual(p95, 0.20, "P95 display-link interval indicates severe simulator stalling")

            // The transport must merge bursts and drain them at a bounded
            // frame size instead of accumulating one queued draw per packet.
            var buffer = TerminalFrameBuffer()
            var flushes = 0
            var largestBatch = 0
            for _ in 0..<4_096 {
                var packet = Data("frame".utf8)
                if buffer.fill(from: &packet) {
                    let batch = buffer.take()
                    largestBatch = max(largestBatch, batch.count)
                    flushes += 1
                }
            }
            if !buffer.isEmpty {
                largestBatch = max(largestBatch, buffer.take().count)
                flushes += 1
            }
            XCTAssertGreaterThan(flushes, 0)
            XCTAssertLessThan(flushes, 4_096, "Frame buffer failed to coalesce transport packets")
            XCTAssertLessThanOrEqual(largestBatch, TerminalFrameBuffer.byteLimit,
                                     "A drained frame exceeded the bounded transport batch")
        }
    }

    func testRestoreWorkspaceAndResolve1000Sessions() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let disk = FileWorkspacePersistence(url: directory.appending(path: "workspace.json"))
        var snapshot = PreviewData.workspace()
        let session = snapshot.sessions[0], task = snapshot.tasks[0]
        snapshot.sessions = (0..<1000).map { index in
            var item = session
            item.id = "session-\(index)"
            item.name = item.id
            item.hostID = snapshot.hosts[index % snapshot.hosts.count].id
            item.directory = "/work/repo-\(index % 40)/branch-\(index)"
            return item
        }
        snapshot.tasks = snapshot.sessions.map { session in
            var item = task
            item.id = "task-\(session.id)"
            item.sessionID = session.id
            return item
        }
        try await disk.save(WorkspaceDocument(snapshot: snapshot))
        measure {
            let restored = XCTestExpectation(description: "Workspace restored and indexed")
            Task.detached {
                defer { restored.fulfill() }
                do {
                    let document = try await disk.load()
                    let loaded = try XCTUnwrap(document)
                    let topology = WorkspaceTopology(snapshot: loaded.snapshot, preferences: loaded.preferences)
                    XCTAssertEqual(topology.sessionsByID.count, 1000)
                    XCTAssertEqual(topology.sessionsByID["session-999"]?.task?.id, "task-session-999")
                } catch { XCTFail("Workspace restore failed: \(error)") }
            }
            XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 10), .completed)
        }
    }

    func testSessionInstantCacheSerializeAndRestore20Sessions() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let keys = (0..<20).map { SessionInstantCache.Key(pairingKey: "test", sessionID: "\($0)") }
        let cache = SessionInstantCache(directory: directory)
        var transcript = AgentTranscript()
        let events: [JSONValue] = messages.enumerated().map { index, text in
            ["id": .string("\(index)"), "kind": "assistant", "text": .string(text)]
        }
        try transcript.apply(["available": true, "identity": "test", "cursor": "end", "events": .array(events)])
        for key in keys {
            cache.storeChat(transcript, for: key)
            cache.storeTerminal(String(repeating: "output \(key.sessionID)\r\n", count: 3000), for: key)
        }
        await cache.waitForWrites()
        let snapshots = keys.compactMap(cache.peekMemory)
        XCTAssertEqual(snapshots.count, keys.count)
        XCTAssertTrue(snapshots.allSatisfy { $0.chat?.entries.count == 40 && $0.terminalText != nil })
        // Time the on-disk Codable format synchronously. Timing flush() alone only measures enqueue.
        measure {
            do {
                let encoder = JSONEncoder(), decoder = JSONDecoder()
                for snapshot in snapshots {
                    let data = try encoder.encode(snapshot)
                    let restored = try decoder.decode(SessionInstantCache.Snapshot.self, from: data)
                    XCTAssertEqual(restored, snapshot)
                }
            } catch { XCTFail("Cache round trip failed: \(error)") }
        }
    }

    func testDraftStoreFlushAndReload500Drafts() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appending(path: "drafts.json")
        let store = try DraftStore(fileURL: url)
        for index in 0..<500 {
            await store.setText("草稿 \(index)\n" + String(repeating: "待提交的变更 ", count: 32),
                                for: .sessionChat(sessionID: "\(index)"))
        }
        try await store.flush()
        let key = DraftKey.sessionChat(sessionID: "499")
        measure {
            let written = XCTestExpectation(description: "Draft persisted and reloaded")
            // The measured work runs entirely off the waiting test thread.
            Task.detached {
                defer { written.fulfill() }
                do {
                    let text = UUID().uuidString // A changed record forces the real atomic write.
                    await store.setText(text, for: key)
                    try await store.flush()
                    let reopened = try DraftStore(fileURL: url)
                    let record = await reopened.record(for: key)
                    XCTAssertEqual(record?.text, text)
                } catch { XCTFail("Draft round trip failed: \(error)") }
            }
            XCTAssertEqual(XCTWaiter.wait(for: [written], timeout: 10), .completed)
        }
    }
}

@MainActor private final class FeedScrollSample: NSObject {
    let view: ChatFeedView
    let finished = XCTestExpectation(description: "Feed scrolled from the last row to the first and back")
    var intervals = [TimeInterval]()
    var reachedFirstRow = false
    private var previous: TimeInterval?

    init(view: ChatFeedView) { self.view = view }

    @objc func tick(_ link: CADisplayLink) {
        if let previous { intervals.append(link.timestamp - previous) }
        previous = link.timestamp
        let steps = 60
        let fraction = CGFloat(abs(intervals.count - steps)) / CGFloat(steps)
        let top = -view.adjustedContentInset.top
        let bottom = view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom
        view.contentOffset.y = top + (bottom - top) * fraction
        view.layoutIfNeeded()
        if intervals.count == steps {
            reachedFirstRow = view.indexPathsForVisibleItems.contains(IndexPath(item: 0, section: 0))
        } else if intervals.count == steps * 2 {
            link.invalidate()
            finished.fulfill()
        }
    }
}

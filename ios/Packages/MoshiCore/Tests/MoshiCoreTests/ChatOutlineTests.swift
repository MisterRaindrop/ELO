import MoshiCore
import Testing

struct ChatOutlineTests {
    @Test func extractsUserAnchorsUsingOriginalIndicesAndShortPreviews() throws {
        var transcript = AgentTranscript()
        let long = String(repeating: "🙂", count: 100)
        try transcript.apply(page([
            ["id": "u1", "kind": "user", "text": "  检查\n\t这个  文件  "],
            ["id": "a1", "kind": "assistant", "text": "好"],
            ["id": "u2", "kind": "user", "text": .string(long)],
            ["id": "u3", "kind": "user", "text": "\n  "],
        ]))
        let anchors = ChatOutline.jumpAnchors(in: transcript)
        #expect(anchors.map(\.entryID) == ["u1", "u2", "u3"])
        #expect(anchors.map(\.id) == ["u1", "u2", "u3"])
        #expect(anchors.map(\.index) == [0, 2, 3])
        #expect(anchors.map(\.preview) == ["检查 这个 文件", String(long.prefix(79)) + "…", ""])
        #expect(ChatOutline.jumpAnchors(in: transcript.entries) == anchors)
    }

    @Test(arguments: [false, true]) func emptyAnchorsDisableBothDirections(atBottom: Bool) {
        expectNavigation(
            anchors: [], visibleIndices: [0], selectedIndex: 0, atBottom: atBottom,
            currentIndex: nil, up: .none, down: .none
        )
    }

    @Test func bottomDisablesDownAndUsesTheLastAnchorWhenItIsOffscreen() {
        expectNavigation(
            anchors: navigationAnchors, visibleIndices: [1], selectedIndex: 0, atBottom: true,
            currentIndex: 1, up: .scrollToAnchor(index: 3, entryID: "u3"), down: .none
        )
        expectNavigation(
            anchors: navigationAnchors, atBottom: true,
            currentIndex: nil, up: .scrollToAnchor(index: 3, entryID: "u3"), down: .none
        )
    }

    @Test func upAtBottomStepsAboveTheFirstVisibleAnchorWhenTheLastIsVisible() {
        expectNavigation(
            anchors: navigationAnchors, visibleIndices: [3], atBottom: true,
            currentIndex: 3, up: .scrollToAnchor(index: 2, entryID: "u2"), down: .none
        )
        expectNavigation(
            anchors: navigationAnchors, visibleIndices: [2, 3], atBottom: true,
            currentIndex: 2, up: .scrollToAnchor(index: 1, entryID: "u1"), down: .none
        )
        expectNavigation(
            anchors: navigationAnchors, visibleIndices: [0, 1, 2, 3], atBottom: true,
            currentIndex: 0, up: .scrollToAnchor(index: 3, entryID: "u3"), down: .none
        )
    }

    @Test func singleAnchorCanBeReachedFromBottomAndCanScrollBackToBottom() {
        let anchors = Array(navigationAnchors.prefix(1))
        expectNavigation(
            anchors: anchors, visibleIndices: [0], atBottom: true,
            currentIndex: 0, up: .scrollToAnchor(index: 0, entryID: "u0"), down: .none
        )
        expectNavigation(
            anchors: anchors, visibleIndices: [0],
            currentIndex: 0, up: .none, down: .scrollToBottom
        )
    }

    @Test func manualScrollingUsesTheVisibleRangeBeforeTheSelection() {
        expectNavigation(
            anchors: navigationAnchors, visibleIndices: [1, 2], selectedIndex: 0,
            currentIndex: 1, up: .scrollToAnchor(index: 0, entryID: "u0"),
            down: .scrollToAnchor(index: 3, entryID: "u3")
        )
        expectNavigation(
            anchors: navigationAnchors, visibleIndices: [0, 1], selectedIndex: 3,
            currentIndex: 0, up: .none, down: .scrollToAnchor(index: 2, entryID: "u2")
        )
        expectNavigation(
            anchors: navigationAnchors, visibleIndices: [2, 3], selectedIndex: 0,
            currentIndex: 2, up: .scrollToAnchor(index: 1, entryID: "u1"), down: .scrollToBottom
        )
    }

    @Test func emptyViewportFallsBackToSelectionOrDirectionalDefault() {
        expectNavigation(
            anchors: navigationAnchors, selectedIndex: 1,
            currentIndex: 1, up: .scrollToAnchor(index: 0, entryID: "u0"),
            down: .scrollToAnchor(index: 2, entryID: "u2")
        )
        expectNavigation(
            anchors: navigationAnchors, currentIndex: nil,
            up: .scrollToAnchor(index: 3, entryID: "u3"), down: .scrollToAnchor(index: 0, entryID: "u0")
        )
    }

    @Test func longAnswersNavigateRelativeToTheirTurn() {
        expectNavigation(anchors: navigationAnchors, insertion: 0,
                         currentIndex: nil, up: .none, down: .scrollToAnchor(index: 0, entryID: "u0"))
        expectNavigation(anchors: navigationAnchors, insertion: 2,
                         currentIndex: nil, up: .scrollToAnchor(index: 1, entryID: "u1"),
                         down: .scrollToAnchor(index: 2, entryID: "u2"))
        expectNavigation(anchors: navigationAnchors, insertion: 4,
                         currentIndex: nil, up: .scrollToAnchor(index: 3, entryID: "u3"), down: .scrollToBottom)
        expectNavigation(anchors: navigationAnchors, selectedIndex: 1, insertion: 4,
                         currentIndex: 1, up: .scrollToAnchor(index: 0, entryID: "u0"),
                         down: .scrollToAnchor(index: 2, entryID: "u2"))
    }

    @Test func repeatedStepsReachFirstAnchorAndThenScrollPastLastToBottom() throws {
        let anchors = navigationAnchors
        var selectedIndex: Int?
        var atBottom = true
        for expectedIndex in anchors.indices.reversed() {
            let step = ChatAnchorNavigator.step(
                direction: -1, anchors: anchors, visibleIndices: [], selectedIndex: selectedIndex, atBottom: atBottom
            )
            try #require(step == .scrollToAnchor(index: expectedIndex, entryID: anchors[expectedIndex].entryID))
            guard case .scrollToAnchor(let index, _) = step else { return }
            selectedIndex = index
            atBottom = false
        }
        expectNavigation(
            anchors: anchors, selectedIndex: selectedIndex,
            currentIndex: 0, up: .none, down: .scrollToAnchor(index: 1, entryID: "u1")
        )

        for expectedIndex in anchors.indices.dropFirst() {
            let step = ChatAnchorNavigator.step(
                direction: 1, anchors: anchors, visibleIndices: [], selectedIndex: selectedIndex, atBottom: atBottom
            )
            try #require(step == .scrollToAnchor(index: expectedIndex, entryID: anchors[expectedIndex].entryID))
            guard case .scrollToAnchor(let index, _) = step else { return }
            selectedIndex = index
        }
        expectNavigation(
            anchors: anchors, selectedIndex: selectedIndex,
            currentIndex: 3, up: .scrollToAnchor(index: 2, entryID: "u2"), down: .scrollToBottom
        )
        expectNavigation(
            anchors: anchors, selectedIndex: selectedIndex, atBottom: true,
            currentIndex: 3, up: .scrollToAnchor(index: 3, entryID: "u3"), down: .none
        )
    }

    @Test func outOfRangeSelectionCannotProduceAnInvalidDestination() {
        expectNavigation(
            anchors: navigationAnchors, selectedIndex: Int.max,
            currentIndex: nil, up: .scrollToAnchor(index: 3, entryID: "u3"), down: .scrollToBottom
        )
        expectNavigation(
            anchors: navigationAnchors, selectedIndex: Int.min,
            currentIndex: nil, up: .none, down: .scrollToAnchor(index: 0, entryID: "u0")
        )
    }

    @Test(arguments: [-2, 0, 2]) func unsupportedDirectionsDoNothing(direction: Int) {
        #expect(ChatAnchorNavigator.step(
            direction: direction, anchors: navigationAnchors, visibleIndices: [1], selectedIndex: nil, atBottom: false
        ) == .none)
    }

    @Test func summarizesConsecutiveToolsAndOnlyMarksPendingCallsInTheCurrentTurn() throws {
        var transcript = AgentTranscript()
        try transcript.apply(page([
            ["id": "u0", "kind": "user"],
            ["id": "old", "kind": "tool", "name": "Bash", "text": #"{"command":"make test"}"#],
            ["id": "a0", "kind": "assistant", "text": "Ready"],
            ["id": "u1", "kind": "user"],
            ["id": "t1", "kind": "tool", "name": "Read", "text": #"{"file_path":"/a.swift"}"#],
            ["id": "t2", "kind": "tool", "name": "read", "text": #"{"file_path":"/a.swift"}"#],
            ["id": "t3", "kind": "tool", "name": "Read", "text": #"{"file_path":"/b.swift"}"#],
            ["id": "t4", "kind": "tool", "name": "View", "text": #"{"file_path":"/c.swift"}"#],
            ["id": "t5", "kind": "tool", "name": "Grep", "failed": true],
            ["id": "t6", "kind": "tool", "name": "Glob"],
            ["id": "a1", "kind": "assistant", "text": "Still checking"],
            ["id": "t7", "kind": "tool", "name": "Edit", "callID": "call"],
            ["id": "r7", "kind": "result", "callID": "call", "text": ""],
        ], state: "working"))
        let groups = ChatOutline.toolGroups(in: transcript)
        #expect(groups.map(\.id) == ["tools-old", "tools-t1", "tools-t7"])
        #expect(groups.map(\.entryRange) == [1..<2, 4..<10, 11..<12])
        #expect(groups.map(\.count) == [1, 6, 1])
        #expect(groups.map(\.label) == ["运行 1 条命令", "读取 3 个文件 · 搜索 2 次", "修改 1 次"])
        #expect(groups.map(\.toolNames) == [["Bash"], ["Read", "View", "Grep"], ["Edit"]])
        #expect(groups.map(\.hasError) == [false, true, false])
        #expect(groups.map(\.isRunning) == [false, true, false])
        #expect(ChatOutline.toolGroups(in: transcript.entries).allSatisfy { !$0.isRunning })
    }

    @Test func extractsOnlyClosedTopLevelSpecialMarkdownBlocks() {
        let markdown = """
        ````text
        ```mermaid
        ignore me
        ```
        ````
        > ```math
        > also ignored
        > ```
          ~~~Mermaid title
          graph TD
            A --> B
          ~~~~
        ``` LaTeX
        x^2 + y^2
        ```
        $$
        z = 3
        $$
        ```math
        unfinished
        """
        #expect(ChatOutline.specialBlocks(in: markdown) == [.mermaid("graph TD\n  A --> B"), .math("x^2 + y^2"), .math("z = 3")])
        #expect(SpecialMarkdownBlock(language: " math equation ", content: "x+1") == .math("x+1"))
        #expect(SpecialMarkdownBlock(language: "swift", content: "let x = 1") == nil)
    }

    private func page(_ events: [JSONValue], state: String = "idle") -> JSONValue {
        ["available": true, "identity": "outline", "cursor": "next", "state": .string(state), "events": .array(events)]
    }

    private var navigationAnchors: [ChatJumpAnchor] {
        let entries: [JSONValue] = [
            ["id": "a0", "kind": "assistant"],
            ["id": "u0", "kind": "user"],
            ["id": "a1", "kind": "assistant"],
            ["id": "u1", "kind": "user"],
            ["id": "u2", "kind": "user"],
            ["id": "u3", "kind": "user"],
        ]
        return ChatOutline.jumpAnchors(in: entries.map(AgentTranscriptEntry.init))
    }

    private func expectNavigation(
        anchors: [ChatJumpAnchor], visibleIndices: Set<Int> = [], selectedIndex: Int? = nil, atBottom: Bool = false,
        insertion: Int? = nil,
        currentIndex: Int?, up: ChatAnchorStep, down: ChatAnchorStep, sourceLocation: SourceLocation = #_sourceLocation
    ) {
        let state = ChatAnchorNavigator.state(
            anchorCount: anchors.count, visibleIndices: visibleIndices, selectedIndex: selectedIndex, atBottom: atBottom,
            anchorInsertionIndex: insertion
        )
        #expect(state.currentIndex == currentIndex, sourceLocation: sourceLocation)
        #expect(state.canStepUp == (up != .none), sourceLocation: sourceLocation)
        #expect(state.canStepDown == (down != .none), sourceLocation: sourceLocation)
        #expect(ChatAnchorNavigator.step(
            direction: -1, anchors: anchors, visibleIndices: visibleIndices, selectedIndex: selectedIndex, atBottom: atBottom,
            anchorInsertionIndex: insertion
        ) == up, sourceLocation: sourceLocation)
        #expect(ChatAnchorNavigator.step(
            direction: 1, anchors: anchors, visibleIndices: visibleIndices, selectedIndex: selectedIndex, atBottom: atBottom,
            anchorInsertionIndex: insertion
        ) == down, sourceLocation: sourceLocation)
    }
}

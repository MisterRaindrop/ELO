import MoshiCore
import Observation

/// Read the observed values in the floating controls. Scroll callbacks update this state.
@Observable @MainActor final class ChatScrollHUDState {
    private(set) var visibleAnchorIndices: Set<Int> = []
    private(set) var topVisibleAnchorInsertionIndex: Int?
    var readingRowID: String?
    private(set) var atBottom = true
    var following = true
    var jumpAnchorIndex: Int?
    @ObservationIgnored private var selectedEntryID: String?

    @ObservationIgnored var userScrolling = false
    @ObservationIgnored private var pausedByDisclosure = false

    func updateVisibleBlockIDs(
        _ visibleIDs: [String], anchorIndexByID: [String: Int], insertionByBlockID: [String: Int]
    ) {
        if let selectedEntryID, let selected = jumpAnchorIndex, anchorIndexByID[selectedEntryID] != selected {
            jumpAnchorIndex = anchorIndexByID[selectedEntryID]
        }
        var indices: Set<Int> = []
        var insertion: Int?
        for id in visibleIDs {
            if let index = anchorIndexByID[id] { indices.insert(index) }
            if insertion == nil { insertion = insertionByBlockID[id] }
        }
        if visibleAnchorIndices != indices { visibleAnchorIndices = indices }
        if topVisibleAnchorInsertionIndex != insertion { topVisibleAnchorInsertionIndex = insertion }
    }

    func updateScrollPhase(isScrolling: Bool) {
        guard userScrolling != isScrolling else { return }
        userScrolling = isScrolling
        if isScrolling { pausedByDisclosure = false }
        if isScrolling, jumpAnchorIndex != nil { jumpAnchorIndex = nil }
    }

    /// Only resume after a collapse if expanding the row paused following.
    func didResizeDisclosure(atBottom: Bool) {
        guard !userScrolling else { return }
        if following && !atBottom {
            pausedByDisclosure = true
            following = false
        } else if atBottom && pausedByDisclosure {
            pausedByDisclosure = false
            following = true
        }
    }

    func updateAtBottom(_ measuredBottom: Bool) {
        if atBottom != measuredBottom { atBottom = measuredBottom }
        // Layout changes and history inserts can temporarily report a short
        // feed. Only the reader or an explicit jump can resume following.
        if userScrolling, following != measuredBottom { following = measuredBottom }
    }

    func anchorState(anchorCount: Int) -> ChatAnchorState {
        ChatAnchorNavigator.state(
            anchorCount: anchorCount,
            visibleIndices: visibleAnchorIndices,
            selectedIndex: jumpAnchorIndex,
            atBottom: atBottom,
            anchorInsertionIndex: topVisibleAnchorInsertionIndex
        )
    }

    func step(direction: Int, anchors: [ChatJumpAnchor]) -> ChatAnchorStep {
        pausedByDisclosure = false
        let destination = ChatAnchorNavigator.step(
            direction: direction,
            anchors: anchors,
            visibleIndices: jumpAnchorIndex == nil ? visibleAnchorIndices : [],
            selectedIndex: jumpAnchorIndex,
            atBottom: atBottom,
            anchorInsertionIndex: topVisibleAnchorInsertionIndex
        )
        switch destination {
        case .scrollToAnchor(let index, let id):
            selectedEntryID = id
            if jumpAnchorIndex != index { jumpAnchorIndex = index }
            if following { following = false }
        case .scrollToBottom:
            resetForScrollToBottom()
        case .none:
            break
        }
        return destination
    }

    func resetForScrollToBottom() {
        pausedByDisclosure = false
        if !following { following = true }
        if jumpAnchorIndex != nil { jumpAnchorIndex = nil }
    }
}

@Observable @MainActor final class DailyChatScrollHUDState {
    var readingRowID: String?
    private(set) var atBottom = true
    var following = true

    @ObservationIgnored var userScrolling = false {
        didSet { if userScrolling { pausedByDisclosure = false } }
    }
    @ObservationIgnored private var pausedByDisclosure = false

    func didResizeDisclosure(atBottom: Bool) {
        guard !userScrolling else { return }
        if following && !atBottom {
            pausedByDisclosure = true
            following = false
        } else if pausedByDisclosure && atBottom {
            pausedByDisclosure = false
            following = true
        }
    }

    func jump(follow: Bool) {
        pausedByDisclosure = false
        following = follow
    }

    func updateAtBottom(_ bottom: Bool, paging: Bool) {
        if atBottom != bottom { atBottom = bottom }
        if !paging, userScrolling, following != bottom {
            following = bottom
        }
    }
}

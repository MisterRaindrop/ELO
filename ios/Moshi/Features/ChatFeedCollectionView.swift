import MoshiCore
import SwiftUI
import UIKit

extension EnvironmentValues {
    /// Hosting cells call this before a local disclosure changes their intrinsic height.
    @Entry var chatRowWillResize: @MainActor @Sendable () -> Void = {}
}

enum ChatLatestTurnLayout {
    static func reserve(viewport: CGFloat, tail: CGFloat) -> CGFloat {
        guard viewport.isFinite, tail.isFinite, viewport > 0, tail >= 0 else { return 0 }
        return max(0, (viewport * 0.75 - 50).rounded() - tail)
    }
}

/// Programmatic scroll command delivered to `ChatFeedCollectionView`.
struct ChatFeedScrollCommand: Equatable {
    enum Target: Equatable {
        case bottom(animated: Bool)
        case item(id: String, position: UICollectionView.ScrollPosition, animated: Bool)
        case preserve(previousID: String, id: String)
    }

    let token: UUID
    let target: Target

    var isBottom: Bool {
        if case .bottom = target { return true }
        return false
    }

    static func bottom(animated: Bool = false) -> Self {
        Self(token: UUID(), target: .bottom(animated: animated))
    }

    static func item(_ id: String, position: UICollectionView.ScrollPosition = .top, animated: Bool = false) -> Self {
        Self(token: UUID(), target: .item(id: id, position: position, animated: animated))
    }

    static func preserve(previousID: String, id: String) -> Self {
        Self(token: UUID(), target: .preserve(previousID: previousID, id: id))
    }
}

/// Lightweight descriptor. A session window publishes only the indices touched by a page.
struct ChatFeedRowItem: Identifiable {
    let id: String
    /// Stable content hash; unchanged rows skip cell reconfiguration completely.
    let contentSignature: Int
    /// Non-nil for assistant pure-prose candidates eligible for zero-HostingController UIKit cells.
    let proseText: String?
    enum Accessory: Equatable {
        case sender(String)
        case turnEnd(id: String, at: String?, language: ResolvedAppLanguage, model: String? = nil)
    }
    let accessory: Accessory?
    /// Text used by native copy / voice summary context menus on prose cells.
    let copyText: String?
    /// Optional text to warm in `ChatTextLayoutEngine` / `ChatMarkdownCache` ahead of scroll.
    let prefetchText: String?
    /// Whether this row has an expanded state (tracked in `ChatTextLayoutEngine.HeightKey`).
    let expanded: Bool
    /// Only rows whose full sizing state is in the signature may skip fitting.
    let stableHeight: Bool
    /// Paging controls should not become the anchor when rows appear below them.
    let anchorsViewport: Bool

    init(
        id: String,
        contentSignature: Int,
        proseText: String? = nil,
        accessory: Accessory? = nil,
        copyText: String? = nil,
        prefetchText: String? = nil,
        expanded: Bool = false,
        stableHeight: Bool = false,
        anchorsViewport: Bool = true
    ) {
        self.id = id
        self.contentSignature = contentSignature
        self.proseText = proseText.flatMap { $0.utf8.count <= ChatTextLayoutEngine.maxNativeBytes ? $0 : nil }
        self.accessory = accessory
        self.copyText = copyText
        self.prefetchText = (prefetchText ?? proseText).flatMap {
            $0.utf8.count <= ChatTextLayoutEngine.maxNativeBytes ? $0 : nil
        }
        self.expanded = expanded
        self.stableHeight = stableHeight
        self.anchorsViewport = anchorsViewport
    }
}

/// Value snapshots let SwiftUI coalesce revisions safely. Copy-on-write only
/// touches the index of pages and the 64-row pages that actually changed.
struct ChatFeedWindow {
    private static let size = 64
    private var pages: [[ChatFeedRowItem]] = []
    private(set) var count = 0
    private(set) var version = UUID()
    private(set) var base: UUID?
    private(set) var unchangedPrefix = 0
    private(set) var edits: [Int] = []

    subscript(index: Int) -> ChatFeedRowItem {
        pages[index / Self.size][index % Self.size]
    }

    mutating func update(keeping prefix: Int?, edits: Set<Int> = [], count: Int,
                         overlap: ChatTranscriptPresentation.Overlap? = nil, row: (Int) -> ChatFeedRowItem) {
        let previous = overlap == nil ? nil : self
        base = prefix == nil ? nil : version
        version = UUID()
        unchangedPrefix = prefix ?? 0
        self.edits = edits.filter { $0 >= 0 && $0 < unchangedPrefix }.sorted()
        for index in self.edits { pages[index / Self.size][index % Self.size] = row(index) }
        if self.count > unchangedPrefix {
            let n = (unchangedPrefix + Self.size - 1) / Self.size
            pages.removeLast(pages.count - n)
            let partial = unchangedPrefix % Self.size
            if partial > 0 { pages[n - 1].removeLast(pages[n - 1].count - partial) }
        }
        var index = unchangedPrefix
        while index < count {
            if let previous, let overlap, index >= overlap.newStart, index < overlap.newStart + overlap.count {
                let old = index - overlap.newStart + overlap.oldStart
                if index.isMultiple(of: Self.size), old.isMultiple(of: Self.size),
                   index + Self.size <= overlap.newStart + overlap.count {
                    pages.append(previous.pages[old / Self.size])
                    index += Self.size
                    continue
                }
                if index.isMultiple(of: Self.size) { pages.append([]) }
                pages[index / Self.size].append(previous[old])
                index += 1
                continue
            }
            if index.isMultiple(of: Self.size) { pages.append([]) }
            pages[index / Self.size].append(row(index))
            index += 1
        }
        self.count = count
    }
}

/// Keep the intersection of two ordered windows, including fixed headers
/// and footers. UIKit expects deletions in old coordinates and insertions
/// in new coordinates. Input IDs have already been deduplicated.
struct ChatFeedIdentityDiff {
    let indices: [String: Int]
    let removed: [Int]
    let inserted: [Int]

    init(from old: [String], to new: [String]) {
        indices = Dictionary(uniqueKeysWithValues: new.enumerated().map { ($0.element, $0.offset) })
        var deletes: [Int] = []
        var inserts: [Int] = []
        var next = 0
        for (i, id) in old.enumerated() {
            guard let j = indices[id] else { deletes.append(i); continue }
            guard j >= next else {
                // An actual reorder is not a sliding window. Retain the
                // common outer rows and replace the reordered middle.
                let common = min(old.count, new.count)
                var head = 0
                var tail = 0
                while head < common, old[head] == new[head] { head += 1 }
                while head + tail < common, old[old.count - 1 - tail] == new[new.count - 1 - tail] {
                    tail += 1
                }
                removed = Array(head..<(old.count - tail))
                inserted = Array(head..<(new.count - tail))
                return
            }
            if next < j { inserts.append(contentsOf: next..<j) }
            next = j + 1
        }
        inserts.append(contentsOf: next..<new.count)
        removed = deletes
        inserted = inserts
    }
}

/// UIKit owns the visible cells. The data source keeps a stable ID index and
/// applies inserts and edits directly without recreating a diffable snapshot.
struct ChatFeedCollectionView<RowContent: View>: UIViewRepresentable {
    var items: [ChatFeedRowItem] = []
    var window: ChatFeedWindow?
    let dark: Bool
    let spacing: CGFloat
    let horizontalInset: CGFloat
    let verticalInset: CGFloat
    var bottomExtraInset: CGFloat = 0
    let leadingMargin: CGFloat
    let trailingMargin: CGFloat
    let startAtBottom: Bool
    var centersShortContent = false
    var latestTurnAnchorID: String?
    var enableLatestTurnReserve = false
    let accessibilityID: String
    let scrollCommand: ChatFeedScrollCommand?
    let onVisibleIDsChanged: (([String]) -> Void)?
    let onAtBottomChanged: ((Bool) -> Void)?
    let onUserScrollingChanged: ((Bool) -> Void)?
    let followsBottom: () -> Bool
    var onApproachTop: (() -> Void)? = nil
    var onViewportChange: ((ChatTextLayoutEngine.Viewport) -> Void)? = nil
    var onRowResize: ((Bool) -> Void)? = nil
    var remapAnchor: ((String) -> String?)? = nil
    var onReadingRowChanged: ((String?) -> Void)? = nil
    var onQuoteMessage: ((String) -> Void)? = nil
    let onTapBackground: (() -> Void)?
    let onOpenURL: ((URL) -> Void)?
    let onOpenFile: ((String) -> Void)?
    let onCopyText: ((String) -> Void)?
    let onSpeakText: ((String) -> Void)?
    @ViewBuilder let makeRowView: (String) -> RowContent

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> UICollectionView {
        let coordinator = context.coordinator
        let collectionView = ChatFeedView(frame: .zero, collectionViewLayout: coordinator.makeLayout())
        collectionView.backgroundColor = .clear
        collectionView.alwaysBounceVertical = true
        collectionView.keyboardDismissMode = .interactive
        collectionView.isPrefetchingEnabled = true
        collectionView.contentInsetAdjustmentBehavior = .automatic
        collectionView.accessibilityIdentifier = accessibilityID
        collectionView.delegate = coordinator
        collectionView.prefetchDataSource = coordinator

        let tap = UITapGestureRecognizer(target: coordinator, action: #selector(Coordinator.handleBackgroundTap))
        tap.cancelsTouchesInView = false
        tap.delegate = coordinator
        collectionView.addGestureRecognizer(tap)

        coordinator.attach(to: collectionView)
        coordinator.apply(parent: self, to: collectionView)
        return collectionView
    }

    func updateUIView(_ collectionView: UICollectionView, context: Context) {
        if collectionView.accessibilityIdentifier != accessibilityID {
            collectionView.accessibilityIdentifier = accessibilityID
        }
        context.coordinator.apply(parent: self, to: collectionView)
    }

    @MainActor final class Coordinator: NSObject, UICollectionViewDelegate, UICollectionViewDataSource, UICollectionViewDataSourcePrefetching,
                                        UIGestureRecognizerDelegate {
        private var parent: ChatFeedCollectionView
        private weak var collectionView: UICollectionView?
        private var makeCell: ((UICollectionView, IndexPath, String) -> UICollectionViewCell)!
        private var indexByID: [String: Int] = [:]
        private var appliedVersion: UUID?
        private var readyIDs = Set<String>()
        private var reconfiguring = Set<String>()
        private var refreshScheduled = false
        private var itemsByID: [String: ChatFeedRowItem] = [:]
        private var orderedIDs: [String] = []
        private var isProseByID: [String: Bool] = [:]
        private var lastDark: Bool
        private var lastSpacing: CGFloat
        private var lastHorizontalInset: CGFloat
        private var lastVerticalInset: CGFloat
        private var lastBottomExtraInset: CGFloat
        private var lastLeadingMargin: CGFloat
        private var lastTrailingMargin: CGFloat
        private var lastScrollCommandToken: UUID?
        private var didInitialBottomAnchor = false
        private var lastReportedAtBottom: Bool?
        private var lastReportedVisibleIDs: [String] = []
        private var lastContentWidth: CGFloat = 0
        private var lastCategory: UIContentSizeCategory?
        private var lastViewportSize = CGSize.zero
        private var lastContentHeight: CGFloat = 0
        private var lastInsets = UIEdgeInsets.zero
        private var isUserScrolling = false
        private var isProgrammaticScroll = false
        private var appliedReserve: CGFloat = 0
        private var updatingReserve = false
        private var glide: UIViewPropertyAnimator?
        private var lastReadingID: String?
        private var lastPrefetchWindowSignature: Int = 0
        private var needsScrollMetrics = false
        private var needsGeometryUpdate = false
        private var applyingUpdate = false
        private var resizingIDs = Set<String>()
        private var requestedAtTop = false

        init(parent: ChatFeedCollectionView) {
            self.parent = parent
            self.lastDark = parent.dark
            self.lastSpacing = parent.spacing
            self.lastHorizontalInset = parent.horizontalInset
            self.lastVerticalInset = parent.verticalInset
            self.lastBottomExtraInset = parent.bottomExtraInset
            self.lastLeadingMargin = parent.leadingMargin
            self.lastTrailingMargin = parent.trailingMargin
            super.init()
        }

        func makeLayout() -> UICollectionViewCompositionalLayout {
            let configuration = UICollectionViewCompositionalLayoutConfiguration()
            configuration.interSectionSpacing = 0
            return UICollectionViewCompositionalLayout(sectionProvider: { [weak self] _, _ in
                let spacing = self?.parent.spacing ?? 12
                let horizontal = self?.parent.horizontalInset ?? 14
                let vertical = self?.parent.verticalInset ?? 8
                let bottomExtra = self?.parent.bottomExtraInset ?? 0
                let leading = horizontal + (self?.parent.leadingMargin ?? 0)
                let trailing = horizontal + (self?.parent.trailingMargin ?? 0)

                let itemSize = NSCollectionLayoutSize(
                    widthDimension: .fractionalWidth(1.0),
                    heightDimension: .estimated(88)
                )
                let item = NSCollectionLayoutItem(layoutSize: itemSize)
                let group = NSCollectionLayoutGroup.vertical(layoutSize: itemSize, subitems: [item])
                let section = NSCollectionLayoutSection(group: group)
                section.interGroupSpacing = spacing
                section.contentInsets = NSDirectionalEdgeInsets(
                    top: vertical, leading: leading, bottom: vertical + bottomExtra, trailing: trailing
                )
                return section
            }, configuration: configuration)
        }

        func attach(to collectionView: UICollectionView) {
            self.collectionView = collectionView
            let proseRegistration = UICollectionView.CellRegistration<ChatProseCollectionViewCell, String> {
                [weak self] cell, _, itemID in
                guard let self, let collectionView = self.collectionView, let item = self.itemsByID[itemID] else { return }
                let width = self.currentContentWidth(in: collectionView)
                let category = collectionView.traitCollection.preferredContentSizeCategory
                let layout = item.proseText.flatMap {
                    ChatTextLayoutEngine.shared.cachedProseLayout(
                        for: $0, width: width, dark: self.parent.dark, category: category
                    )
                }
                cell.layoutTask?.cancel()
                if layout == nil, let source = item.proseText {
                    let dark = self.parent.dark
                    cell.layoutTask = Task { [weak self] in
                        await ChatTextLayoutEngine.shared.prepareForDisplay(for: source, width: width, dark: dark, category: category)
                        guard !Task.isCancelled, let self, self.parent.dark == dark,
                              let view = self.collectionView, view.traitCollection.preferredContentSizeCategory == category,
                              !self.widthChanged(width), self.itemsByID[itemID]?.proseText == source else { return }
                        self.scheduleRefresh(itemID)
                    }
                }
                cell.configure(
                    attributed: layout?.attributed,
                    exactHeight: layout?.height ?? 66,
                    accessory: item.accessory, dark: self.parent.dark, width: width,
                    copyText: item.copyText ?? item.proseText,
                    onOpenURL: self.parent.onOpenURL,
                    onOpenFile: self.parent.onOpenFile,
                    onCopyText: self.parent.onCopyText,
                    onSpeakText: self.parent.onSpeakText, onQuoteMessage: self.parent.onQuoteMessage
                )
            }

            let hybridRegistration = UICollectionView.CellRegistration<ChatHybridCollectionViewCell, String> {
                [weak self] cell, _, itemID in
                guard let self, let collectionView = self.collectionView, let item = self.itemsByID[itemID] else { return }
                let width = self.currentContentWidth(in: collectionView)
                let heightKey = ChatTextLayoutEngine.widthBucket(for: width).map {
                    ChatTextLayoutEngine.HeightKey(
                        blockID: item.id,
                        contentSignature: item.contentSignature,
                        widthBucket: $0,
                        dark: self.parent.dark,
                        expanded: item.expanded,
                        category: collectionView.traitCollection.preferredContentSizeCategory
                    )
                }
                cell.heightKey = item.stableHeight ? heightKey : nil
                cell.contentConfiguration = UIHostingConfiguration {
                    self.parent.makeRowView(itemID)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .environment(\.chatRowWillResize, { [weak self] in self?.prepareResize(itemID) })
                        .id(itemID)
                }
                .margins(.all, 0)
            }

            makeCell = {
                [weak self] collectionView, indexPath, itemID in
                guard let self, let item = self.itemsByID[itemID] else {
                    return collectionView.dequeueConfiguredReusableCell(using: hybridRegistration, for: indexPath, item: itemID)
                }
                // A cache worker can finish between scheduling and dequeuing.
                // Reconfiguration must always return the same registration.
                let isProse = self.reconfiguring.contains(itemID) ? self.isProseByID[itemID] == true
                    : self.usesProseCell(item, in: collectionView)
                self.isProseByID[itemID] = isProse
                if isProse {
                    return collectionView.dequeueConfiguredReusableCell(using: proseRegistration, for: indexPath, item: itemID)
                }
                return collectionView.dequeueConfiguredReusableCell(using: hybridRegistration, for: indexPath, item: itemID)
            }

            collectionView.dataSource = self
            (collectionView as? ChatFeedView)?.onLayout = { [weak self] in self?.scheduleGeometryUpdate() }
            collectionView.registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) {
                [weak self] (_: UICollectionView, _: UITraitCollection) in self?.scheduleGeometryUpdate()
            }
        }

        func collectionView(_ collectionView: UICollectionView, numberOfItemsInSection section: Int) -> Int {
            orderedIDs.count
        }

        func collectionView(_ view: UICollectionView, cellForItemAt indexPath: IndexPath) -> UICollectionViewCell {
            makeCell(view, indexPath, orderedIDs[indexPath.item])
        }

        private func indexPath(for id: String) -> IndexPath? {
            indexByID[id].map { IndexPath(item: $0, section: 0) }
        }

        private func itemIdentifier(for path: IndexPath) -> String? {
            orderedIDs.indices.contains(path.item) ? orderedIDs[path.item] : nil
        }

        private func usesProseCell(_ item: ChatFeedRowItem, in collectionView: UICollectionView) -> Bool {
            guard let text = item.proseText, !text.isEmpty else { return false }
            return !ChatTextLayoutEngine.shared.requiresHybridCell(
                for: text, width: currentContentWidth(in: collectionView), dark: parent.dark,
                category: collectionView.traitCollection.preferredContentSizeCategory
            )
        }

        /// A disclosure is a local edit, even at the bottom of the feed.
        /// Measure only the affected cells and keep the reader's top edge fixed.
        private func prepareResize(_ id: String) {
            guard let view = collectionView else { return }
            let scheduled = !resizingIDs.isEmpty
            resizingIDs.insert(id)
            guard !scheduled else { return }
            let atTop = abs(view.contentOffset.y + view.adjustedContentInset.top) <= 0.5
            let anchor = atTop ? nil : viewportAnchor(for: nil, in: view)
            let command = parent.scrollCommand?.token
            DispatchQueue.main.async { [weak self, weak view] in
                guard let self, let view else { return }
                defer { self.resizingIDs.removeAll(keepingCapacity: true) }
                self.applyingUpdate = true
                UIView.performWithoutAnimation {
                    // SwiftUI already owns the local change. Keep the hosting
                    // configuration and its accessibility elements in place.
                    for id in self.resizingIDs {
                        guard let path = self.indexPath(for: id) else { continue }
                        view.cellForItem(at: path)?.invalidateIntrinsicContentSize()
                    }
                    view.layoutIfNeeded()
                    self.updateReserve(in: view)
                    guard !self.isUserScrolling, self.parent.scrollCommand?.token == command else { return }
                    if atTop {
                        self.setOffset(-view.adjustedContentInset.top, in: view, animated: false)
                    } else if let anchor {
                        self.restore(anchor, in: view)
                    }
                }
                self.applyingUpdate = false
                let bottom = self.isNearBottom(view, contentHeight: view.contentSize.height, height: view.bounds.height,
                                               insets: view.adjustedContentInset)
                self.parent.onRowResize?(bottom)
                self.scheduleScrollMetrics()
            }
        }

        private func scheduleRefresh(_ id: String) {
            readyIDs.insert(id)
            guard !refreshScheduled else { return }
            refreshScheduled = true
            DispatchQueue.main.async { [weak self] in
                guard let self, let view = self.collectionView else { return }
                self.refreshScheduled = false
                let ids = self.readyIDs
                self.readyIDs.removeAll()
                // UIKit can move before SwiftUI receives scroll metrics. A
                // completed layout must not pull an already scrolled reader back.
                let pinned = self.shouldPinBottom && self.isNearBottom(view, contentHeight: view.contentSize.height,
                                                                      height: view.bounds.height, insets: view.adjustedContentInset)
                let anchor = pinned ? nil : self.viewportAnchor(for: nil, in: view)
                self.applyingUpdate = true
                self.refresh(ids, in: view)
                if let anchor { self.restore(anchor, in: view) }
                else if pinned { self.pinBottomIfNeeded(in: view) }
                self.applyingUpdate = false
                self.scheduleScrollMetrics()
            }
        }

        private func refresh(_ ids: Set<String>, in view: UICollectionView) {
            var reload: [IndexPath] = []
            var configure: [IndexPath] = []
            for id in ids {
                guard let item = itemsByID[id], let path = indexPath(for: id) else { continue }
                if let wasProse = isProseByID[id], wasProse != usesProseCell(item, in: view) {
                    reload.append(path)
                } else {
                    if isProseByID[id] != nil { reconfiguring.insert(id) }
                    configure.append(path)
                }
            }
            UIView.performWithoutAnimation {
                if !reload.isEmpty { view.reloadItems(at: reload) }
                if !configure.isEmpty { view.reconfigureItems(at: configure) }
            }
            reconfiguring.removeAll(keepingCapacity: true)
        }

        func apply(parent: ChatFeedCollectionView, to collectionView: UICollectionView) {
            let layoutMetricsChanged = lastSpacing != parent.spacing
                || lastHorizontalInset != parent.horizontalInset
                || lastVerticalInset != parent.verticalInset
                || lastBottomExtraInset != parent.bottomExtraInset
                || lastLeadingMargin != parent.leadingMargin
                || lastTrailingMargin != parent.trailingMargin
            let darkChanged = lastDark != parent.dark

            let sameBuffer: Bool
            if let window = parent.window {
                sameBuffer = window.version == appliedVersion
            } else {
                sameBuffer = appliedVersion == nil && orderedIDs.count == parent.items.count
                    && self.parent.items.withUnsafeBufferPointer { old in
                        parent.items.withUnsafeBufferPointer { old.baseAddress == $0.baseAddress && old.count == $0.count }
                    }
            }
            let anchorChanged = self.parent.latestTurnAnchorID != parent.latestTurnAnchorID
                || self.parent.enableLatestTurnReserve != parent.enableLatestTurnReserve
            if anchorChanged { cancelGlide(in: collectionView) }
            let oldY = collectionView.contentOffset.y
            let arrived = anchorChanged && parent.enableLatestTurnReserve && parent.latestTurnAnchorID != nil
                && self.parent.latestTurnAnchorID != nil
                && didInitialBottomAnchor && parent.followsBottom() && !isUserScrolling
                && parent.latestTurnAnchorID.flatMap { indexPath(for: $0) } == nil
            self.parent = parent
            lastDark = parent.dark
            lastSpacing = parent.spacing
            lastHorizontalInset = parent.horizontalInset
            lastVerticalInset = parent.verticalInset
            lastBottomExtraInset = parent.bottomExtraInset
            lastLeadingMargin = parent.leadingMargin
            lastTrailingMargin = parent.trailingMargin

            let width = currentContentWidth(in: collectionView)
            let category = collectionView.traitCollection.preferredContentSizeCategory
            let sizingChanged = layoutMetricsChanged || widthChanged(width) || category != lastCategory
            let command = parent.scrollCommand.flatMap { $0.token == lastScrollCommandToken ? nil : $0 }
            guard anchorChanged || !sameBuffer || sizingChanged || darkChanged || command != nil else { return }
            applyingUpdate = true
            defer { applyingUpdate = false }
            lastContentWidth = width
            lastCategory = category
            if sizingChanged || darkChanged {
                parent.onViewportChange?(.init(width: width, dark: parent.dark, category: category))
            }
            if sameBuffer, !anchorChanged, !sizingChanged, !darkChanged, let command {
                let anchor = viewportAnchor(for: command, in: collectionView)
                if collectionView.bounds.height > 0, execute(command, preserved: anchor, in: collectionView) {
                    lastScrollCommandToken = command.token
                    didInitialBottomAnchor = true
                }
                scheduleScrollMetrics()
                return
            }

            var changed = Set<String>()
            var orderChanged = false
            var preserve: ViewportAnchor?
            let preservePosition = command != nil || isUserScrolling || !parent.followsBottom()
            func differs(_ a: ChatFeedRowItem, _ b: ChatFeedRowItem) -> Bool {
                a.contentSignature != b.contentSignature || a.proseText != b.proseText || a.accessory != b.accessory
            }
            if !sameBuffer, let window = parent.window, let base = window.base,
               base == appliedVersion, window.unchangedPrefix <= orderedIDs.count,
               window.edits.allSatisfy({ orderedIDs[$0] == window[$0].id }),
               validSuffix(window) {
                if preservePosition { preserve = viewportAnchor(for: command, in: collectionView) }
                let first = window.unchangedPrefix
                let oldCount = orderedIDs.count
                for i in window.edits {
                    let row = window[i]
                    if let old = itemsByID[row.id], differs(old, row) { changed.insert(row.id) }
                    itemsByID[row.id] = row
                }
                // Leave unchanged footer IDs in place when just an earlier tool completed.
                var start = first
                while start < min(oldCount, window.count), orderedIDs[start] == window[start].id {
                    let row = window[start]
                    if let old = itemsByID[row.id], differs(old, row) { changed.insert(row.id) }
                    itemsByID[row.id] = row
                    start += 1
                }
                if start != oldCount || start != window.count {
                    orderChanged = true
                    UIView.performWithoutAnimation {
                        collectionView.performBatchUpdates { [self] in
                            for i in start..<oldCount {
                                let id = orderedIDs[i]
                                itemsByID.removeValue(forKey: id)
                                indexByID.removeValue(forKey: id)
                                isProseByID.removeValue(forKey: id)
                            }
                            orderedIDs.removeLast(oldCount - start)
                            for i in start..<window.count {
                                let row = window[i]
                                itemsByID[row.id] = row
                                indexByID[row.id] = i
                                orderedIDs.append(row.id)
                            }
                            collectionView.deleteItems(at: (start..<oldCount).map { IndexPath(item: $0, section: 0) })
                            collectionView.insertItems(at: (start..<window.count).map { IndexPath(item: $0, section: 0) })
                        }
                    }
                }
            } else if !sameBuffer {
                // Rebuild only on initial load, discontinuous revisions, history or regrouping.
                let count = parent.window?.count ?? parent.items.count
                var lookup = [String: ChatFeedRowItem](minimumCapacity: count)
                var ids: [String] = []
                ids.reserveCapacity(count)
                for i in 0..<count {
                    let row = parent.window?[i] ?? parent.items[i]
                    guard lookup[row.id] == nil else { continue }
                    lookup[row.id] = row
                    ids.append(row.id)
                    if let old = itemsByID[row.id], differs(old, row) { changed.insert(row.id) }
                }
                if preservePosition { preserve = viewportAnchor(for: command, nextItems: lookup, in: collectionView) }
                orderChanged = ids != orderedIDs
                if !orderChanged {
                    itemsByID = lookup
                } else {
                    let diff = ChatFeedIdentityDiff(from: orderedIDs, to: ids)
                    UIView.performWithoutAnimation {
                        if diff.removed.count == orderedIDs.count {
                            itemsByID = lookup
                            orderedIDs = ids
                            indexByID = diff.indices
                            isProseByID.removeAll()
                            changed.removeAll()
                            collectionView.reloadData()
                        } else {
                            for i in diff.removed { isProseByID.removeValue(forKey: orderedIDs[i]) }
                            for i in diff.inserted { changed.remove(ids[i]) }
                            collectionView.performBatchUpdates { [self] in
                                itemsByID = lookup
                                orderedIDs = ids
                                indexByID = diff.indices
                                collectionView.deleteItems(at: diff.removed.map { IndexPath(item: $0, section: 0) })
                                collectionView.insertItems(at: diff.inserted.map { IndexPath(item: $0, section: 0) })
                            }
                        }
                    }
                }
            } else if preservePosition {
                preserve = viewportAnchor(for: command, in: collectionView)
            }
            appliedVersion = parent.window?.count == orderedIDs.count ? parent.window?.version : nil
            if sizingChanged || darkChanged {
                changed.formUnion(isProseByID.keys)
            }
            let snapshotChanged = orderChanged || !changed.isEmpty || darkChanged
            if !changed.isEmpty { refresh(changed, in: collectionView) }
            prewarmTailIfNeeded(in: collectionView)
            // Reconfigure already invalidates the affected self-sizing cells.
            // Invalidating the section here discards every other measured height.
            if sizingChanged { collectionView.collectionViewLayout.invalidateLayout() }

            if anchorChanged || appliedReserve > 0 {
                collectionView.layoutIfNeeded()
                updateReserve(in: collectionView)
            }
            if let command, collectionView.bounds.height > 0, execute(command, preserved: preserve, in: collectionView) {
                lastScrollCommandToken = command.token
                didInitialBottomAnchor = true
            } else if let preserve {
                restore(preserve, in: collectionView)
            } else if command == nil, anchorChanged || snapshotChanged || sizingChanged {
                pinBottomIfNeeded(in: collectionView)
            }
            if arrived, command == nil || command?.isBottom == true {
                startGlide(from: oldY, in: collectionView)
            }
            centerShortContent(in: collectionView)
            if orderChanged { lastReportedVisibleIDs = [] }
            scheduleScrollMetrics()
        }

        private func validSuffix(_ window: ChatFeedWindow) -> Bool {
            var seen = Set<String>()
            for i in window.unchangedPrefix..<window.count {
                let id = window[i].id
                if let old = indexByID[id], old < window.unchangedPrefix { return false }
                if !seen.insert(id).inserted { return false }
            }
            return true
        }

        private func widthChanged(_ width: CGFloat) -> Bool {
            ChatTextLayoutEngine.widthBucket(for: width) != ChatTextLayoutEngine.widthBucket(for: lastContentWidth)
        }

        private func currentContentWidth(in collectionView: UICollectionView) -> CGFloat {
            let boundsWidth = collectionView.bounds.width
            let effectiveWidth = boundsWidth > 0 ? boundsWidth : UIScreen.main.bounds.width
            let insets = (parent.horizontalInset * 2) + parent.leadingMargin + parent.trailingMargin
            return max(1, effectiveWidth - insets - collectionView.adjustedContentInset.left - collectionView.adjustedContentInset.right)
        }

        private func scheduleGeometryUpdate() {
            guard let collectionView, !updatingReserve else { return }
            let size = collectionView.bounds.size
            let contentHeight = collectionView.contentSize.height
            let insets = collectionView.adjustedContentInset
            let category = collectionView.traitCollection.preferredContentSizeCategory
            guard size != lastViewportSize || contentHeight != lastContentHeight || insets != lastInsets
                    || category != lastCategory else { return }
            // Compare against the previous bottom before storing new heights.
            // Following is a preference, not proof the user is still there.
            let wasPinned = !didInitialBottomAnchor || lastViewportSize.height == 0 ||
                isNearBottom(collectionView, contentHeight: lastContentHeight, height: lastViewportSize.height, insets: lastInsets)
            lastViewportSize = size
            lastContentHeight = contentHeight
            lastInsets = insets
            let pendingCommand = parent.scrollCommand.map { $0.token != lastScrollCommandToken } == true
            if !applyingUpdate, !pendingCommand, size.height > 0 {
                // Self-sizing, keyboard and safe-area changes settle in this
                // layout pass. Never enqueue a stale bottom correction.
                updateReserve(in: collectionView)
                if shouldPinBottom && wasPinned {
                    didInitialBottomAnchor = true
                    setOffset(.greatestFiniteMagnitude, in: collectionView, animated: false)
                }
                centerShortContent(in: collectionView)
            }
            scheduleScrollMetrics()
            guard !needsGeometryUpdate, size.width > 0, size.height > 0,
                  widthChanged(currentContentWidth(in: collectionView)) || category != lastCategory || pendingCommand else { return }
            // Only a new cell configuration needs to leave layoutSubviews.
            needsGeometryUpdate = true
            DispatchQueue.main.async { [weak self, weak collectionView] in
                guard let self, let collectionView else { return }
                self.needsGeometryUpdate = false
                self.apply(parent: self.parent, to: collectionView)
            }
        }

        private func prewarmTailIfNeeded(in collectionView: UICollectionView) {
            guard !orderedIDs.isEmpty else { return }
            let tailIDs = orderedIDs.suffix(36)
            var hasher = Hasher()
            hasher.combine(parent.dark)
            hasher.combine(collectionView.traitCollection.preferredContentSizeCategory)
            hasher.combine(ChatTextLayoutEngine.widthBucket(for: currentContentWidth(in: collectionView)) ?? 0)
            hasher.combine(tailIDs.count)
            if let first = tailIDs.first { hasher.combine(first) }
            if let last = tailIDs.last {
                hasher.combine(last)
                hasher.combine(itemsByID[last]?.contentSignature)
            }
            let signature = hasher.finalize()
            guard signature != lastPrefetchWindowSignature else { return }
            lastPrefetchWindowSignature = signature

            prefetch(tailIDs.reversed(), in: collectionView)
        }

        private func prefetch(_ ids: some Sequence<String>, in view: UICollectionView) {
            var native: [(id: String, text: String)] = []
            var markdown: [String] = []
            for id in ids {
                guard let item = itemsByID[id], let text = item.prefetchText, !text.isEmpty else { continue }
                if item.proseText != nil { native.append((id, text)) }
                else { markdown.append(text) }
            }
            if !native.isEmpty {
                ChatTextLayoutEngine.shared.prefetch(items: native, width: currentContentWidth(in: view),
                                                     dark: parent.dark, category: view.traitCollection.preferredContentSizeCategory)
            }
            if !markdown.isEmpty {
                ChatMarkdownCache.shared.prewarmWindow(sources: markdown, dark: parent.dark, priority: .utility,
                                                       mode: .markdownOnly)
            }
        }

        private struct ViewportAnchor {
            let id: String
            let distanceFromTop: CGFloat
        }

        private func viewportAnchor(
            for command: ChatFeedScrollCommand?, nextItems: [String: ChatFeedRowItem]? = nil, in collectionView: UICollectionView
        ) -> ViewportAnchor? {
            var previousID: String?
            var replacementID: String?
            if let command {
                guard case let .preserve(previous, id) = command.target else { return nil }
                previousID = previous
                replacementID = id
            }
            let top = collectionView.contentOffset.y + collectionView.adjustedContentInset.top
            let firstMessage = previousID.flatMap { indexPath(for: $0)?.item } ?? 0
            for indexPath in collectionView.indexPathsForVisibleItems.sorted() where indexPath.item >= firstMessage {
                guard let oldID = itemIdentifier(for: indexPath),
                      let frame = collectionView.layoutAttributesForItem(at: indexPath)?.frame,
                      frame.maxY > top else { continue }
                guard itemsByID[oldID]?.anchorsViewport != false else { continue }
                let newID = oldID == previousID ? replacementID ?? oldID : oldID
                if (nextItems ?? itemsByID)[newID] != nil {
                    return ViewportAnchor(id: newID, distanceFromTop: frame.minY - top)
                }
                if let remapped = parent.remapAnchor?(oldID), (nextItems ?? itemsByID)[remapped] != nil {
                    return ViewportAnchor(id: remapped, distanceFromTop: frame.minY - top)
                }
            }
            return replacementID.map { ViewportAnchor(id: $0, distanceFromTop: 0) }
        }

        private func restore(_ anchor: ViewportAnchor, in view: UICollectionView) {
            guard let indexPath = indexPath(for: anchor.id) else { return }
            // Resolve the destination directly. No intermediate scroll-to-top.
            // A newly visible estimated cell may self-size once during the move.
            for _ in 0..<2 {
                view.layoutIfNeeded()
                updateReserve(in: view)
                guard let frame = view.layoutAttributesForItem(at: indexPath)?.frame else { return }
                let y = frame.minY - view.adjustedContentInset.top - anchor.distanceFromTop
                guard abs(view.contentOffset.y - y) > 0.5 else { return }
                setOffset(y, in: view, animated: false)
            }
        }

        @discardableResult
        private func execute(
            _ command: ChatFeedScrollCommand, preserved: ViewportAnchor?, in collectionView: UICollectionView
        ) -> Bool {
            cancelGlide(in: collectionView)
            switch command.target {
            case .bottom(let animated):
                guard !orderedIDs.isEmpty else { return false }
                if parent.enableLatestTurnReserve {
                    let y = collectionView.contentOffset.y
                    scrollToBottom(in: collectionView, animated: false)
                    if animated { startGlide(from: y, in: collectionView) }
                } else {
                    scrollToBottom(in: collectionView, animated: animated)
                }
            case .item(let id, let position, let animated):
                guard let indexPath = indexPath(for: id) else { return false }
                collectionView.layoutIfNeeded()
                isProgrammaticScroll = false
                let reduceMotion = parent.enableLatestTurnReserve && UIAccessibility.isReduceMotionEnabled
                collectionView.scrollToItem(at: indexPath, at: position, animated: animated && !reduceMotion)
            case .preserve(_, let id):
                let anchor = preserved ?? ViewportAnchor(id: id, distanceFromTop: 0)
                guard indexPath(for: anchor.id) != nil else { return false }
                isProgrammaticScroll = false
                restore(anchor, in: collectionView)
            }
            return true
        }

        private var shouldPinBottom: Bool {
            resizingIDs.isEmpty && parent.startAtBottom && !orderedIDs.isEmpty && !isUserScrolling && !isProgrammaticScroll
                && (!didInitialBottomAnchor || parent.followsBottom())
        }

        private func pinBottomIfNeeded(in collectionView: UICollectionView) {
            guard shouldPinBottom, collectionView.bounds.height > 0 else { return }
            didInitialBottomAnchor = true
            scrollToBottom(in: collectionView, animated: false)
        }

        private func scrollToBottom(in collectionView: UICollectionView, animated: Bool) {
            collectionView.layoutIfNeeded()
            if !animated, let last = orderedIDs.last, let indexPath = indexPath(for: last),
               collectionView.cellForItem(at: indexPath) == nil {
                // Materialize the final rows so estimated heights cannot overshoot the end.
                collectionView.scrollToItem(at: indexPath, at: .bottom, animated: false)
                collectionView.layoutIfNeeded()
            }
            updateReserve(in: collectionView)
            setOffset(.greatestFiniteMagnitude, in: collectionView, animated: animated)
        }

        /// Use the adjusted viewport, excluding our own inset. As rows self-size,
        /// their measured growth consumes the reservation before the feed moves.
        private func updateReserve(in view: UICollectionView) {
            guard !updatingReserve, parent.enableLatestTurnReserve || appliedReserve > 0 else { return }
            updatingReserve = true
            defer { updatingReserve = false }
            var next: CGFloat = 0
            if parent.enableLatestTurnReserve, let id = parent.latestTurnAnchorID,
               let path = indexPath(for: id), let frame = view.layoutAttributesForItem(at: path)?.frame {
                let insets = view.adjustedContentInset
                let available = view.bounds.height - insets.top - insets.bottom + appliedReserve
                let tail = view.contentSize.height - frame.minY - parent.verticalInset - parent.bottomExtraInset
                next = ChatLatestTurnLayout.reserve(viewport: available, tail: max(frame.height, tail))
            }
            guard abs(next - appliedReserve) > 0.5 || (next == 0 && appliedReserve > 0) else { return }
            let delta = next - appliedReserve
            appliedReserve = next
            view.contentInset.bottom += delta
            lastInsets = view.adjustedContentInset
        }

        private func cancelGlide(in view: UIScrollView) {
            guard let animator = glide else { return }
            let current = view.layer.presentation()?.bounds.origin
            glide = nil
            animator.stopAnimation(true)
            isProgrammaticScroll = false
            if let current { view.setContentOffset(current, animated: false) }
        }

        private func startGlide(from oldY: CGFloat, in view: UICollectionView) {
            let destination = view.contentOffset
            guard glide == nil, !UIAccessibility.isReduceMotionEnabled, !isUserScrolling,
                  destination.y - oldY > 4, view.window != nil else { return }
            // Resolve the final self-sized layout first, then invert the visual
            // displacement for the glide. Never animate through screens of history.
            let start = max(oldY, destination.y - view.bounds.height, -view.adjustedContentInset.top)
            isProgrammaticScroll = true
            view.setContentOffset(CGPoint(x: destination.x, y: start), animated: false)
            let timing = UICubicTimingParameters(controlPoint1: CGPoint(x: 0.22, y: 1),
                                                controlPoint2: CGPoint(x: 0.36, y: 1))
            let animator = UIViewPropertyAnimator(duration: 0.4, timingParameters: timing)
            glide = animator
            animator.addAnimations { [weak view] in view?.contentOffset = destination }
            animator.addCompletion { [weak self, weak view] _ in
                guard let self, let view else { return }
                self.glide = nil
                self.isProgrammaticScroll = false
                self.pinBottomIfNeeded(in: view)
                self.scheduleScrollMetrics()
            }
            animator.startAnimation()
        }

        private func setOffset(_ y: CGFloat, in collectionView: UICollectionView, animated: Bool) {
            let minimum = -collectionView.adjustedContentInset.top
            let maximum = max(minimum, collectionView.contentSize.height
                              + collectionView.adjustedContentInset.bottom - collectionView.bounds.height)
            let target = min(maximum, max(minimum, y))
            guard abs(target - collectionView.contentOffset.y) > 0.5 else { return }
            isProgrammaticScroll = animated
            collectionView.setContentOffset(CGPoint(x: collectionView.contentOffset.x, y: target), animated: animated)
        }

        private func centerShortContent(in collectionView: UICollectionView) {
            var inset = collectionView.contentInset
            let available = collectionView.bounds.height - collectionView.adjustedContentInset.bottom
                - (collectionView.adjustedContentInset.top - inset.top)
            let top = parent.centersShortContent ? max(0, (available - collectionView.contentSize.height) / 2) : 0
            if abs(inset.top - top) > 0.5 {
                inset.top = top
                collectionView.contentInset = inset
                setOffset(-collectionView.adjustedContentInset.top, in: collectionView, animated: false)
            }
        }

        // MARK: UICollectionViewDataSourcePrefetching

        func collectionView(_ collectionView: UICollectionView, prefetchItemsAt indexPaths: [IndexPath]) {
            guard !indexPaths.isEmpty else { return }
            var indices = Set(indexPaths.map(\.item))
            if let minIndex = indices.min(), let maxIndex = indices.max() {
                let extraStart = max(0, minIndex - 10)
                let extraEnd = min(orderedIDs.count - 1, maxIndex + 10)
                if extraStart <= extraEnd {
                    for idx in extraStart...extraEnd { indices.insert(idx) }
                }
            }
            prefetch(indices.sorted().compactMap { orderedIDs.indices.contains($0) ? orderedIDs[$0] : nil },
                     in: collectionView)
        }

        func collectionView(_ collectionView: UICollectionView, cancelPrefetchingForItemsAt indexPaths: [IndexPath]) {
            let ids = indexPaths.compactMap { indexPath -> String? in
                orderedIDs.indices.contains(indexPath.item) ? orderedIDs[indexPath.item] : nil
            }
            if !ids.isEmpty {
                ChatTextLayoutEngine.shared.cancelPrefetch(ids: ids)
            }
        }

        // MARK: UIScrollViewDelegate

        func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
            cancelGlide(in: scrollView)
            isProgrammaticScroll = false
            requestedAtTop = false
            if !isUserScrolling {
                isUserScrolling = true
                parent.onUserScrollingChanged?(true)
                if parent.enableLatestTurnReserve {
                    // A drag can take over a glide between two metric reports.
                    // Recheck the visible position under user control.
                    lastReportedAtBottom = nil
                    scheduleScrollMetrics()
                }
            }
        }

        func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
            if !decelerate, isUserScrolling {
                if let collectionView { reportScrollMetrics(in: collectionView) }
                isUserScrolling = false
                parent.onUserScrollingChanged?(false)
            }
        }

        func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
            if isUserScrolling {
                if let collectionView { reportScrollMetrics(in: collectionView) }
                isUserScrolling = false
                parent.onUserScrollingChanged?(false)
            }
        }

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            scheduleScrollMetrics()
        }

        func scrollViewDidChangeAdjustedContentInset(_ scrollView: UIScrollView) {
            scheduleGeometryUpdate()
        }

        func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
            isProgrammaticScroll = false
            if let collectionView { pinBottomIfNeeded(in: collectionView) }
        }

        private func scheduleScrollMetrics() {
            guard !needsScrollMetrics else { return }
            needsScrollMetrics = true
            DispatchQueue.main.async { [weak self] in
                guard let self, let collectionView = self.collectionView else { return }
                self.needsScrollMetrics = false
                self.reportScrollMetrics(in: collectionView)
            }
        }

        private func isNearBottom(_ view: UICollectionView, contentHeight: CGFloat, height: CGFloat, insets: UIEdgeInsets) -> Bool {
            let bottom = max(-insets.top, contentHeight + insets.bottom - height)
            let tolerance: CGFloat = !parent.enableLatestTurnReserve && parent.onApproachTop == nil ? 65 : 2
            return view.contentOffset.y >= bottom - tolerance
        }

        private func reportScrollMetrics(in collectionView: UICollectionView) {
            let height = collectionView.bounds.height
            if height > 0 {
                let atBottom = isNearBottom(collectionView, contentHeight: collectionView.contentSize.height, height: height,
                                            insets: collectionView.adjustedContentInset)
                if lastReportedAtBottom != atBottom {
                    lastReportedAtBottom = atBottom
                    parent.onAtBottomChanged?(atBottom)
                }
            }

            if isUserScrolling, !requestedAtTop, height > 0,
               collectionView.contentOffset.y + collectionView.adjustedContentInset.top <= 180,
               lastReportedAtBottom == false {
                requestedAtTop = true
                parent.onApproachTop?()
            }
            if let report = parent.onReadingRowChanged {
                let probe = collectionView.contentOffset.y + collectionView.adjustedContentInset.top
                    + min(64, height * 0.14)
                let visible = collectionView.indexPathsForVisibleItems.sorted()
                let path = visible.last { (collectionView.layoutAttributesForItem(at: $0)?.frame.minY ?? .infinity) <= probe }
                    ?? visible.first
                let id = path.flatMap { itemIdentifier(for: $0) }
                if lastReadingID != id { lastReadingID = id; report(id) }
            }
            if parent.onVisibleIDsChanged != nil {
                let visibleIDs = collectionView.indexPathsForVisibleItems
                    .sorted()
                    .compactMap { itemIdentifier(for: $0) }
                if visibleIDs != lastReportedVisibleIDs {
                    lastReportedVisibleIDs = visibleIDs
                    parent.onVisibleIDsChanged?(visibleIDs)
                }
            }
        }

        // MARK: Tap-to-Dismiss Keyboard

        @objc func handleBackgroundTap() {
            parent.onTapBackground?()
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            if touch.view is UIControl { return false }
            return true
        }
    }
}

@MainActor final class ChatFeedView: UICollectionView {
    var onLayout: (() -> Void)?

    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?()
    }
}

/// Native text cell with optional small metadata views for Daily and Bot.
/// Uses pre-measured heights so scrolling skips Auto Layout entirely.
@MainActor private final class ChatProseCollectionViewCell: UICollectionViewCell, UITextViewDelegate, UIContextMenuInteractionDelegate {
    private let textView = UITextView(usingTextLayoutManager: true)
    private let decorations = CAShapeLayer()
    private var decoratedWidth: CGFloat?
    var layoutTask: Task<Void, Never>?
    isolated deinit { layoutTask?.cancel() }
    private var cachedHeight: CGFloat?
    private var metadataView: UIView?
    private var headerHeight: CGFloat = 0
    private var footerHeight: CGFloat = 0
    private var copyText: String?
    private var onOpenURL: ((URL) -> Void)?
    private var onOpenFile: ((String) -> Void)?
    private var onCopyText: ((String) -> Void)?
    private var onSpeakText: ((String) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        contentView.backgroundColor = .clear

        textView.backgroundColor = .clear
        textView.isEditable = false
        textView.isScrollEnabled = false
        textView.isSelectable = true
        textView.textContainerInset = .zero
        textView.textContainer.lineFragmentPadding = 0
        textView.linkTextAttributes = [:]
        textView.delegate = self
        textView.layer.addSublayer(decorations)
        contentView.addSubview(textView)

        let menu = UIContextMenuInteraction(delegate: self)
        contentView.addInteraction(menu)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func prepareForReuse() {
        super.prepareForReuse()
        layoutTask?.cancel()
        layoutTask = nil
        cachedHeight = nil
        copyText = nil
        onOpenURL = nil
        onOpenFile = nil
        onCopyText = nil
        onSpeakText = nil
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let frame = contentView.bounds.inset(by: .init(top: headerHeight, left: 0, bottom: footerHeight, right: 0))
        if textView.frame != frame { textView.frame = frame }
        if frame.width > 0, decoratedWidth != frame.width { updateDecorations() }
        if let metadataView {
            metadataView.frame = CGRect(x: 0, y: headerHeight > 0 ? 0 : frame.maxY + 4,
                                        width: frame.width, height: max(headerHeight - 8, footerHeight - 10))
        }
    }

    /// Use actual line fragments so wrapped quotes have one continuous bar, even
    /// when the font size, line count or width changes. No extra glyphs to copy.
    private func updateDecorations() {
        typealias Decoration = ChatTextLayoutEngine.Decoration
        decoratedWidth = textView.bounds.width
        decorations.path = nil
        guard let text = textView.attributedText, let layout = textView.textLayoutManager else { return }
        let path = CGMutablePath()
        let width = textView.bounds.width
        text.enumerateAttribute(Decoration.key, in: NSRange(location: 0, length: text.length)) { value, range, _ in
            guard let raw = value as? String, let decoration = Decoration(rawValue: raw) else { return }
            if path.isEmpty { layout.ensureLayout(for: layout.documentRange) }
            let origin = layout.documentRange.location
            guard let start = layout.location(origin, offsetBy: range.location),
                  let end = layout.location(origin, offsetBy: NSMaxRange(range) - 1),
                  let first = layout.textLayoutFragment(for: start),
                  let last = layout.textLayoutFragment(for: end),
                  let top = first.textLineFragments.first?.typographicBounds.minY,
                  let bottom = last.textLineFragments.last?.typographicBounds.maxY else { return }
            let y = first.layoutFragmentFrame.minY + top
            let height = last.layoutFragmentFrame.minY + bottom - y
            switch decoration {
            case .quote:
                path.addRoundedRect(in: CGRect(x: 0, y: y, width: 2.5, height: height),
                                    cornerWidth: 1.5, cornerHeight: 1.5)
            case .rule:
                path.addRect(CGRect(x: 0, y: y, width: width, height: 0.5))
            }
        }
        decorations.frame = textView.bounds
        decorations.path = path
    }

    func configure(
        attributed: NSAttributedString?,
        exactHeight: CGFloat?,
        accessory: ChatFeedRowItem.Accessory?, dark: Bool, width: CGFloat,
        copyText: String?,
        onOpenURL: ((URL) -> Void)?,
        onOpenFile: ((String) -> Void)?,
        onCopyText: ((String) -> Void)?,
        onSpeakText: ((String) -> Void)?,
        onQuoteMessage: ((String) -> Void)? = nil
    ) {
        metadataView?.removeFromSuperview()
        metadataView = nil
        headerHeight = 0
        footerHeight = 0
        let palette = Palette(dark: dark)
        switch accessory {
        case .sender(let name):
            headerHeight = ceil(UIFont.preferredFont(forTextStyle: .caption1, compatibleWith: traitCollection).lineHeight) + 8
            metadataView = UIHostingConfiguration {
                Text(name).font(.caption.weight(.semibold)).foregroundStyle(palette.secondary)
                    .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
            }.margins(.all, 0).makeContentView()
        case .turnEnd(let id, let at, let language, let model):
            let event = ChatRowEvent(id: id, kind: "assistant", text: copyText ?? "", at: at)
            metadataView = UIHostingConfiguration {
                ChatMessageActionsView(event: event, onQuote: { onQuoteMessage?(event.id) },
                                       onSpeak: { onSpeakText?(event.text) }, modelLabel: model)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .environment(\.moshiPalette, palette).environment(\.eloLanguage, language)
            }.margins(.all, 0).makeContentView()
        case nil: break
        }
        if let metadataView {
            metadataView.backgroundColor = .clear
            contentView.addSubview(metadataView)
            // Sender and model names may wrap to several lines at accessibility sizes.
            let height = ceil(metadataView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height)
            if headerHeight > 0 { headerHeight = max(headerHeight, height + 8) }
            else { footerHeight = max(footerHeight, height + 10) }
        }
        let measured = exactHeight.map { $0 + headerHeight + footerHeight }
        if self.cachedHeight != measured {
            self.cachedHeight = measured
            contentView.invalidateIntrinsicContentSize()
        }
        self.copyText = copyText
        self.onOpenURL = onOpenURL
        self.onOpenFile = onOpenFile
        self.onCopyText = onCopyText
        self.onSpeakText = onSpeakText
        decorations.fillColor = UIColor(palette.line).cgColor
        if textView.attributedText != attributed {
            textView.attributedText = attributed
            decoratedWidth = nil
        }
        setNeedsLayout()
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        if let cachedHeight, let attributes = layoutAttributes.copy() as? UICollectionViewLayoutAttributes {
            // Allow for the text view's final pixel rounding.
            attributes.frame.size.height = max(1, cachedHeight + 1)
            return attributes
        }
        let attributes = super.preferredLayoutAttributesFitting(layoutAttributes)
        let targetWidth = layoutAttributes.frame.width
        if targetWidth > 0 {
            let fitted = textView.sizeThatFits(CGSize(width: targetWidth, height: .greatestFiniteMagnitude))
            attributes.frame.size.height = ceil(fitted.height)
        }
        return attributes
    }

    // MARK: UITextViewDelegate

    func textView(
        _ textView: UITextView,
        primaryActionFor textItem: UITextItem,
        defaultAction: UIAction
    ) -> UIAction? {
        guard case .link(let url) = textItem.content else { return defaultAction }
        let link = ChatLink(url: url)
        if case .file(let path) = link, let onOpenFile, onOpenURL == nil || ChatLink.fileLine(in: url) == nil {
            return UIAction { _ in onOpenFile(path) }
        }
        if let onOpenURL, link != nil {
            return UIAction { _ in onOpenURL(url) }
        }
        if link != nil || url.scheme == "mailto" {
            return defaultAction
        }
        return nil
    }

    // MARK: UIContextMenuInteractionDelegate

    func contextMenuInteraction(
        _ interaction: UIContextMenuInteraction,
        configurationForMenuAtLocation location: CGPoint
    ) -> UIContextMenuConfiguration? {
        guard let text = copyText, !text.isEmpty, (onCopyText != nil || onSpeakText != nil) else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            var actions: [UIAction] = []
            if let onCopy = self?.onCopyText {
                actions.append(UIAction(title: "复制", image: UIImage(systemName: "doc.on.doc")) { _ in onCopy(text) })
            }
            if let onSpeak = self?.onSpeakText {
                actions.append(UIAction(title: "语音朗读摘要", image: UIImage(systemName: "speaker.wave.2")) { _ in onSpeak(text) })
            }
            return UIMenu(children: actions)
        }
    }
}

/// Recycled SwiftUI hybrid cell backed by `UIHostingConfiguration` + CoreText/layout height cache.
@MainActor private final class ChatHybridCollectionViewCell: UICollectionViewCell {
    var heightKey: ChatTextLayoutEngine.HeightKey?

    override func prepareForReuse() {
        super.prepareForReuse()
        heightKey = nil
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        guard let key = heightKey,
              key.widthBucket == ChatTextLayoutEngine.widthBucket(for: layoutAttributes.size.width),
              key.category == traitCollection.preferredContentSizeCategory else {
            return super.preferredLayoutAttributesFitting(layoutAttributes)
        }
        let engine = ChatTextLayoutEngine.shared
        if let height = engine.measuredHeight(forKey: key),
           let attributes = layoutAttributes.copy() as? UICollectionViewLayoutAttributes {
            attributes.size.height = height
            return attributes
        }
        let attributes = super.preferredLayoutAttributesFitting(layoutAttributes)
        if attributes.size.height > 0 { engine.storeMeasuredHeight(attributes.size.height, forKey: key) }
        return attributes
    }
}

import MoshiCore
import SwiftUI
import UIKit

/// Programmatic scroll command delivered to `ChatFeedCollectionView`.
struct ChatFeedScrollCommand: Equatable {
    enum Target: Equatable {
        case bottom(animated: Bool)
        case item(id: String, position: UICollectionView.ScrollPosition, animated: Bool)
        case preserve(previousID: String, id: String)
    }

    let token: UUID
    let target: Target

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

/// Lightweight row descriptor diffed in O(N) by `ChatFeedCollectionView`.
struct ChatFeedRowItem: Identifiable {
    let id: String
    /// Stable content hash; unchanged rows skip cell reconfiguration completely.
    let contentSignature: Int
    /// Non-nil for assistant pure-prose candidates eligible for zero-HostingController UIKit cells.
    let proseText: String?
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
        copyText: String? = nil,
        prefetchText: String? = nil,
        expanded: Bool = false,
        stableHeight: Bool = false,
        anchorsViewport: Bool = true
    ) {
        self.id = id
        self.contentSignature = contentSignature
        self.proseText = proseText
        self.copyText = copyText
        self.prefetchText = prefetchText ?? proseText
        self.expanded = expanded
        self.stableHeight = stableHeight
        self.anchorsViewport = anchorsViewport
    }
}

/// High-frequency 120Hz ProMotion chat list built on `UICollectionView`,
/// `UICollectionViewDiffableDataSource`, `UICollectionViewDataSourcePrefetching`,
/// native UIKit prose cells with exact CoreText heights, and recycled `UIHostingConfiguration` hybrid cells.
struct ChatFeedCollectionView<RowContent: View>: UIViewRepresentable {
    let items: [ChatFeedRowItem]
    let dark: Bool
    let spacing: CGFloat
    let horizontalInset: CGFloat
    let verticalInset: CGFloat
    var bottomExtraInset: CGFloat = 0
    let leadingMargin: CGFloat
    let trailingMargin: CGFloat
    let startAtBottom: Bool
    var centersShortContent = false
    let accessibilityID: String
    let scrollCommand: ChatFeedScrollCommand?
    let onVisibleIDsChanged: (([String]) -> Void)?
    let onAtBottomChanged: ((Bool) -> Void)?
    let onUserScrollingChanged: ((Bool) -> Void)?
    let followsBottom: () -> Bool
    var onApproachTop: (() -> Void)? = nil
    var onViewportChange: ((ChatTextLayoutEngine.Viewport) -> Void)? = nil
    var remapAnchor: ((String) -> String?)? = nil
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

    @MainActor final class Coordinator: NSObject, UICollectionViewDelegate, UICollectionViewDataSourcePrefetching,
                                        UIGestureRecognizerDelegate {
        private var parent: ChatFeedCollectionView
        private weak var collectionView: UICollectionView?
        private var dataSource: UICollectionViewDiffableDataSource<Int, String>?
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
        private var lastPrefetchWindowSignature: Int = 0
        private var needsScrollMetrics = false
        private var needsGeometryUpdate = false
        private var applyingUpdate = false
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
                    ChatTextLayoutEngine.shared.proseLayout(
                        for: $0, width: width, dark: self.parent.dark, category: category
                    )
                }
                cell.configure(
                    attributed: layout?.attributed,
                    exactHeight: layout?.height,
                    copyText: item.copyText ?? item.proseText,
                    onOpenURL: self.parent.onOpenURL,
                    onOpenFile: self.parent.onOpenFile,
                    onCopyText: self.parent.onCopyText,
                    onSpeakText: self.parent.onSpeakText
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
                        .id(itemID)
                }
                .margins(.all, 0)
            }

            dataSource = UICollectionViewDiffableDataSource<Int, String>(collectionView: collectionView) {
                [weak self] collectionView, indexPath, itemID in
                guard let self, let item = self.itemsByID[itemID] else {
                    return collectionView.dequeueConfiguredReusableCell(using: hybridRegistration, for: indexPath, item: itemID)
                }
                let isProse = self.usesProseCell(item, in: collectionView)
                self.isProseByID[itemID] = isProse
                if isProse {
                    return collectionView.dequeueConfiguredReusableCell(using: proseRegistration, for: indexPath, item: itemID)
                }
                return collectionView.dequeueConfiguredReusableCell(using: hybridRegistration, for: indexPath, item: itemID)
            }

            (collectionView as? ChatFeedView)?.onLayout = { [weak self] in self?.scheduleGeometryUpdate() }
            collectionView.registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) {
                [weak self] (_: UICollectionView, _: UITraitCollection) in self?.scheduleGeometryUpdate()
            }
        }

        private func usesProseCell(_ item: ChatFeedRowItem, in collectionView: UICollectionView) -> Bool {
            guard let text = item.proseText, !text.isEmpty else { return false }
            return ChatTextLayoutEngine.shared.proseLayout(
                for: text, width: currentContentWidth(in: collectionView), dark: parent.dark,
                category: collectionView.traitCollection.preferredContentSizeCategory
            ) != nil
        }

        func apply(parent: ChatFeedCollectionView, to collectionView: UICollectionView) {
            let layoutMetricsChanged = lastSpacing != parent.spacing
                || lastHorizontalInset != parent.horizontalInset
                || lastVerticalInset != parent.verticalInset
                || lastBottomExtraInset != parent.bottomExtraInset
                || lastLeadingMargin != parent.leadingMargin
                || lastTrailingMargin != parent.trailingMargin
            let darkChanged = lastDark != parent.dark

            let sameBuffer = orderedIDs.count == parent.items.count && self.parent.items.withUnsafeBufferPointer { old in
                parent.items.withUnsafeBufferPointer { old.baseAddress == $0.baseAddress && old.count == $0.count }
            }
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
            guard !sameBuffer || sizingChanged || darkChanged || command != nil else { return }
            applyingUpdate = true
            defer { applyingUpdate = false }
            lastContentWidth = width
            lastCategory = category
            if sizingChanged || darkChanged {
                parent.onViewportChange?(.init(width: width, dark: parent.dark, category: category))
            }
            if sameBuffer, !sizingChanged, !darkChanged, let command {
                let anchor = viewportAnchor(for: command, nextItems: itemsByID, in: collectionView)
                if collectionView.bounds.height > 0, execute(command, preserved: anchor, in: collectionView) {
                    lastScrollCommandToken = command.token
                    didInitialBottomAnchor = true
                }
                scheduleScrollMetrics()
                return
            }

            var nextByID: [String: ChatFeedRowItem] = Dictionary(minimumCapacity: parent.items.count)
            var nextOrderedIDs: [String] = []
            nextOrderedIDs.reserveCapacity(parent.items.count)
            var changedIDs: [String] = []
            var reloadedIDs: [String] = []

            for item in parent.items {
                guard nextByID[item.id] == nil else { continue }
                nextByID[item.id] = item
                nextOrderedIDs.append(item.id)
                guard let previous = itemsByID[item.id],
                      previous.contentSignature != item.contentSignature || previous.proseText != item.proseText
                        || darkChanged || sizingChanged else { continue }
                // Reconfiguration requires the same reuse registration. This includes cells UIKit has prefetched.
                if previous.proseText != item.proseText, let wasProse = isProseByID[item.id],
                   wasProse != usesProseCell(item, in: collectionView) {
                    reloadedIDs.append(item.id)
                } else {
                    changedIDs.append(item.id)
                }
            }

            let orderChanged = nextOrderedIDs != orderedIDs
            let snapshotChanged = orderChanged || !changedIDs.isEmpty || !reloadedIDs.isEmpty
            let preserve: ViewportAnchor?
            if let command {
                preserve = viewportAnchor(for: command, nextItems: nextByID, in: collectionView)
            } else if snapshotChanged || sizingChanged, isUserScrolling || !parent.followsBottom() {
                preserve = viewportAnchor(for: nil, nextItems: nextByID, in: collectionView)
            } else {
                preserve = nil
            }
            itemsByID = nextByID
            orderedIDs = nextOrderedIDs
            prewarmTailIfNeeded(in: collectionView)

            if let dataSource, snapshotChanged {
                var snapshot: NSDiffableDataSourceSnapshot<Int, String>
                if orderChanged {
                    isProseByID = isProseByID.filter { nextByID[$0.key] != nil }
                    snapshot = NSDiffableDataSourceSnapshot()
                    snapshot.appendSections([0])
                    snapshot.appendItems(nextOrderedIDs, toSection: 0)
                } else {
                    snapshot = dataSource.snapshot()
                }
                snapshot.reloadItems(reloadedIDs)
                snapshot.reconfigureItems(changedIDs)
                UIView.performWithoutAnimation {
                    dataSource.apply(snapshot, animatingDifferences: false)
                }
            }
            // Reconfigure already invalidates the affected self-sizing cells.
            // Invalidating the section here discards every other measured height.
            if sizingChanged { collectionView.collectionViewLayout.invalidateLayout() }

            if let command, collectionView.bounds.height > 0, execute(command, preserved: preserve, in: collectionView) {
                lastScrollCommandToken = command.token
                didInitialBottomAnchor = true
            } else if let preserve {
                restore(preserve, in: collectionView)
            } else if command == nil, snapshotChanged || sizingChanged {
                pinBottomIfNeeded(in: collectionView)
            }
            centerShortContent(in: collectionView)
            if orderChanged { lastReportedVisibleIDs = [] }
            scheduleScrollMetrics()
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
            guard let collectionView else { return }
            let size = collectionView.bounds.size
            let contentHeight = collectionView.contentSize.height
            let insets = collectionView.adjustedContentInset
            let category = collectionView.traitCollection.preferredContentSizeCategory
            guard size != lastViewportSize || contentHeight != lastContentHeight || insets != lastInsets
                    || category != lastCategory else { return }
            lastViewportSize = size
            lastContentHeight = contentHeight
            lastInsets = insets
            let pendingCommand = parent.scrollCommand.map { $0.token != lastScrollCommandToken } == true
            if !applyingUpdate, !pendingCommand, size.height > 0 {
                // Self-sizing, keyboard and safe-area changes settle in this
                // layout pass. Never enqueue a stale bottom correction.
                if shouldPinBottom {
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

            let width = currentContentWidth(in: collectionView)
            let category = collectionView.traitCollection.preferredContentSizeCategory
            let prefetchItems: [(id: String, text: String)] = tailIDs.reversed().compactMap { id in
                guard let text = itemsByID[id]?.prefetchText, !text.isEmpty else { return nil }
                return (id: id, text: text)
            }
            if !prefetchItems.isEmpty {
                ChatTextLayoutEngine.shared.prefetch(
                    items: prefetchItems, width: width, dark: parent.dark, category: category
                )
            }
        }

        private struct ViewportAnchor {
            let id: String
            let distanceFromTop: CGFloat
        }

        private func viewportAnchor(
            for command: ChatFeedScrollCommand?, nextItems: [String: ChatFeedRowItem], in collectionView: UICollectionView
        ) -> ViewportAnchor? {
            var previousID: String?
            var replacementID: String?
            if let command {
                guard case let .preserve(previous, id) = command.target else { return nil }
                previousID = previous
                replacementID = id
            }
            let top = collectionView.contentOffset.y + collectionView.adjustedContentInset.top
            let firstMessage = previousID.flatMap { dataSource?.indexPath(for: $0)?.item } ?? 0
            for indexPath in collectionView.indexPathsForVisibleItems.sorted() where indexPath.item >= firstMessage {
                guard let oldID = dataSource?.itemIdentifier(for: indexPath),
                      let frame = collectionView.layoutAttributesForItem(at: indexPath)?.frame,
                      frame.maxY > top else { continue }
                guard itemsByID[oldID]?.anchorsViewport != false else { continue }
                let newID = oldID == previousID ? replacementID ?? oldID : oldID
                if nextItems[newID] != nil {
                    return ViewportAnchor(id: newID, distanceFromTop: frame.minY - top)
                }
                if let remapped = parent.remapAnchor?(oldID), nextItems[remapped] != nil {
                    return ViewportAnchor(id: remapped, distanceFromTop: frame.minY - top)
                }
            }
            return replacementID.map { ViewportAnchor(id: $0, distanceFromTop: 0) }
        }

        private func restore(_ anchor: ViewportAnchor, in view: UICollectionView) {
            guard let indexPath = dataSource?.indexPath(for: anchor.id) else { return }
            // Resolve the destination directly. No intermediate scroll-to-top.
            // A newly visible estimated cell may self-size once during the move.
            for _ in 0..<2 {
                view.layoutIfNeeded()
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
            switch command.target {
            case .bottom(let animated):
                guard !orderedIDs.isEmpty else { return false }
                scrollToBottom(in: collectionView, animated: animated)
            case .item(let id, let position, let animated):
                guard let indexPath = dataSource?.indexPath(for: id) else { return false }
                collectionView.layoutIfNeeded()
                isProgrammaticScroll = false
                collectionView.scrollToItem(at: indexPath, at: position, animated: animated)
            case .preserve(_, let id):
                let anchor = preserved ?? ViewportAnchor(id: id, distanceFromTop: 0)
                guard dataSource?.indexPath(for: anchor.id) != nil else { return false }
                isProgrammaticScroll = false
                restore(anchor, in: collectionView)
            }
            return true
        }

        private var shouldPinBottom: Bool {
            parent.startAtBottom && !orderedIDs.isEmpty && !isUserScrolling && !isProgrammaticScroll
                && (!didInitialBottomAnchor || parent.followsBottom())
        }

        private func pinBottomIfNeeded(in collectionView: UICollectionView) {
            guard shouldPinBottom, collectionView.bounds.height > 0 else { return }
            didInitialBottomAnchor = true
            scrollToBottom(in: collectionView, animated: false)
        }

        private func scrollToBottom(in collectionView: UICollectionView, animated: Bool) {
            collectionView.layoutIfNeeded()
            if !animated, let last = orderedIDs.last, let indexPath = dataSource?.indexPath(for: last),
               collectionView.cellForItem(at: indexPath) == nil {
                // Materialize the final rows so estimated heights cannot overshoot the end.
                collectionView.scrollToItem(at: indexPath, at: .bottom, animated: false)
                collectionView.layoutIfNeeded()
            }
            setOffset(.greatestFiniteMagnitude, in: collectionView, animated: animated)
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
            let width = currentContentWidth(in: collectionView)
            let category = collectionView.traitCollection.preferredContentSizeCategory
            var indices = Set(indexPaths.map(\.item))
            if let minIndex = indices.min(), let maxIndex = indices.max() {
                let extraStart = max(0, minIndex - 10)
                let extraEnd = min(orderedIDs.count - 1, maxIndex + 10)
                if extraStart <= extraEnd {
                    for idx in extraStart...extraEnd { indices.insert(idx) }
                }
            }
            let pairs: [(id: String, text: String)] = indices.sorted().compactMap { idx in
                guard orderedIDs.indices.contains(idx) else { return nil }
                let id = orderedIDs[idx]
                guard let text = itemsByID[id]?.prefetchText, !text.isEmpty else { return nil }
                return (id: id, text: text)
            }
            guard !pairs.isEmpty else { return }
            ChatTextLayoutEngine.shared.prefetch(items: pairs, width: width, dark: parent.dark, category: category)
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
            isProgrammaticScroll = false
            requestedAtTop = false
            if !isUserScrolling {
                isUserScrolling = true
                parent.onUserScrollingChanged?(true)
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

        private func reportScrollMetrics(in collectionView: UICollectionView) {
            let height = collectionView.bounds.height
            if height > 0 {
                let insets = collectionView.adjustedContentInset
                let bottom = max(-insets.top, collectionView.contentSize.height + insets.bottom - height)
                let tolerance: CGFloat = parent.onApproachTop == nil ? 65 : 2
                let atBottom = collectionView.contentOffset.y >= bottom - tolerance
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
            if parent.onVisibleIDsChanged != nil {
                let visibleIDs = collectionView.indexPathsForVisibleItems
                    .sorted()
                    .compactMap { dataSource?.itemIdentifier(for: $0) }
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

/// Zero-HostingController native UIKit cell for pure-prose Markdown messages.
/// Uses exact CoreText pre-measured heights so scrolling skips Auto Layout entirely.
@MainActor private final class ChatProseCollectionViewCell: UICollectionViewCell, UITextViewDelegate, UIContextMenuInteractionDelegate {
    private let textView = UITextView()
    private var cachedHeight: CGFloat?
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
        contentView.addSubview(textView)

        let menu = UIContextMenuInteraction(delegate: self)
        contentView.addInteraction(menu)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func prepareForReuse() {
        super.prepareForReuse()
        cachedHeight = nil
        copyText = nil
        onOpenURL = nil
        onOpenFile = nil
        onCopyText = nil
        onSpeakText = nil
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if textView.frame != contentView.bounds {
            textView.frame = contentView.bounds
        }
    }

    func configure(
        attributed: NSAttributedString?,
        exactHeight: CGFloat?,
        copyText: String?,
        onOpenURL: ((URL) -> Void)?,
        onOpenFile: ((String) -> Void)?,
        onCopyText: ((String) -> Void)?,
        onSpeakText: ((String) -> Void)?
    ) {
        if self.cachedHeight != exactHeight {
            self.cachedHeight = exactHeight
            contentView.invalidateIntrinsicContentSize()
        }
        self.copyText = copyText
        self.onOpenURL = onOpenURL
        self.onOpenFile = onOpenFile
        self.onCopyText = onCopyText
        self.onSpeakText = onSpeakText
        if textView.attributedText != attributed {
            textView.attributedText = attributed
        }
        setNeedsLayout()
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        if let cachedHeight, let attributes = layoutAttributes.copy() as? UICollectionViewLayoutAttributes {
            // Bypass Auto Layout for an already measured CoreText paragraph.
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

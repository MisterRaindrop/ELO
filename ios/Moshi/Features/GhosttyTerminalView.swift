import SwiftUI
import UIKit
import MoshiCore
import GhosttyTerminal

/// The holder slides the full-height terminal above the keyboard without resizing its grid.
struct NativeTerminal: UIViewRepresentable {
    let model: LiveTerminalModel
    let font: TerminalFont
    let size: Int
    let foreground: UIColor
    let background: UIColor
    var directInput = false
    /// The terminal's height while the keyboard is up. Nil fills the holder.
    var height: CGFloat?
    var lift: CGFloat = 0
    /// The holder may stay mounted behind another session view.
    var renderingVisible = true

    func makeUIView(context: Context) -> TerminalHolder {
        let view = WarmSessionPool.shared.terminalSurface(for: model)
        let holder = TerminalHolder(terminal: view)
        apply(holder, animated: false)
        return holder
    }
    func updateUIView(_ holder: TerminalHolder, context: Context) { apply(holder, animated: true) }
    func makeCoordinator() -> Coordinator { Coordinator(model: model) }
    static func dismantleUIView(_ holder: TerminalHolder, coordinator: Coordinator) {
        guard holder.terminal.superview === holder else { return }
        if WarmSessionPool.shared.retainsTerminalSurface(holder.terminal, for: coordinator.model) {
            holder.terminal.resignFirstResponder()
            holder.terminal.renderingVisible = false
            return
        }
        holder.terminal.stop()
        if coordinator.model.view === holder.terminal { coordinator.model.view = nil }
    }
    private func apply(_ holder: TerminalHolder, animated: Bool) {
        guard holder.terminal.superview === holder else { return }
        holder.terminal.renderingVisible = renderingVisible
        holder.terminal.directInput = directInput
        holder.terminal.applyAppearance(font: font, size: size, foreground: foreground, background: background)
        holder.place(height: height, lift: lift, animated: animated)
    }
    @MainActor final class Coordinator {
        let model: LiveTerminalModel
        init(model: LiveTerminalModel) { self.model = model }
    }
}

final class TerminalHolder: UIView {
    let terminal: NativeTerminalSurface
    private var height: CGFloat?
    private var lift: CGFloat = 0
    private static let inset: CGFloat = 8

    init(terminal: NativeTerminalSurface) {
        self.terminal = terminal
        super.init(frame: .zero)
        clipsToBounds = true
        addSubview(terminal)
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func place(height: CGFloat?, lift: CGFloat, animated: Bool) {
        guard height != self.height || lift != self.lift else { return }
        let liftChanged = lift != self.lift
        let keyboardChanged = (height == nil) != (self.height == nil)
        self.height = height
        self.lift = lift
        if animated && keyboardChanged && liftChanged && window != nil {
            UIView.animate(withDuration: 0.25, delay: 0, options: [.curveEaseOut, .beginFromCurrentState]) {
                self.layoutTerminal()
            }
        } else {
            setNeedsLayout()
        }
    }
    override func layoutSubviews() {
        super.layoutSubviews()
        layoutTerminal()
    }
    private func layoutTerminal() {
        guard terminal.superview === self, !bounds.isEmpty else { return }
        let frame = CGRect(x: Self.inset, y: -lift, width: max(0, bounds.width - 2 * Self.inset), height: height ?? bounds.height)
        guard !frame.isEmpty else { return }
        if terminal.frame != frame { terminal.frame = frame }
        // The keyboard can change the clip rect without changing the grid.
        terminal.layoutPredictedEcho()
    }
}

/// The host transports bytes only. Ghostty owns the terminal grid, glyphs,
/// preedit, cursor and live scrolling; there is no UIKit cursor overlay.
@MainActor final class NativeTerminalSurface: UITerminalView, TerminalSurfaceScrollbarDelegate, TerminalSurfaceGridResizeDelegate,
                                              TerminalSurfaceClipboardConfirmationDelegate, TerminalSurfaceOpenURLDelegate {
    private enum HostEvent: Sendable {
        case input(Data)
        case resize(Int, Int)
    }
    private var session: InMemoryTerminalSession?
    private var eventLoop: Task<Void, Never>?
    private var remountResize: Task<Void, Never>?
    private var eventContinuation: AsyncStream<HostEvent>.Continuation?
    private var modeTracker = TerminalModeTracker()
    private struct Appearance: Equatable {
        let font: TerminalFont
        let size: Int
        let foreground: UIColor
        let background: UIColor
    }
    private var appearance: Appearance?
    private var scrollbar: TerminalScrollbar?
    private(set) var cellHeight: CGFloat = 20
    private(set) var cellWidth: CGFloat = 9
    private weak var model: LiveTerminalModel?
    private var pinchResize: (Int, Int)?
    var canDisplayOutput: Bool { renderingVisible && window != nil }
    var pendingOutputByteCount: Int { session?.pendingOutputByteCount ?? 0 }
    var outputPresented: Bool { session?.outputProgress.isPresented == true }
    var isAtBottom: Bool { scrollbar.map { $0.offset + $0.len >= $0.total } ?? true }
    var bracketedPasteEnabled: Bool { modeTracker.bracketedPaste }
    var alternateScreenEnabled: Bool { modeTracker.alternateScreen }
    var renderingVisible = true {
        didSet {
            guard renderingVisible != oldValue else { return }
            setSurfaceVisible(renderingVisible)
            model?.surfaceVisibilityChanged()
            updatePredictedEcho(model?.predictedEchoText ?? "")
        }
    }
    var directInput = false {
        didSet {
            guard directInput != oldValue else { return }
            if !directInput { resignFirstResponder() }
            reloadInputViews()
            updatePredictedEcho(model?.predictedEchoText ?? "")
        }
    }
    override var inputView: UIView? { directInput ? nil : emptyKeyboard }
    private let emptyKeyboard = UIView(frame: .zero)
    private let predictedEchoBadge: UILabel = {
        let label = UILabel()
        label.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        label.lineBreakMode = .byTruncatingHead
        label.isUserInteractionEnabled = false
        label.isAccessibilityElement = false
        label.layer.cornerRadius = 3
        label.clipsToBounds = true
        label.isHidden = true
        return label
    }()

    func updatePredictedEcho(_ text: String) {
        let badge = predictedEchoBadge
        guard directInput, renderingVisible, !alternateScreenEnabled, !text.isEmpty else {
            if !badge.isHidden {
                badge.isHidden = true
                badge.attributedText = nil
            }
            return
        }
        if badge.superview == nil { addSubview(badge) }
        if badge.isHidden { bringSubviewToFront(badge) }
        badge.attributedText = NSAttributedString(string: text, attributes: [
            .underlineStyle: NSUnderlineStyle.single.rawValue,
        ])
        badge.isHidden = false
        layoutPredictedEcho()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        layoutPredictedEcho()
    }

    fileprivate func layoutPredictedEcho() {
        guard !predictedEchoBadge.isHidden else { return }
        let visibleBottom = min(bounds.maxY, superview.map { $0.bounds.height - frame.minY } ?? bounds.maxY)
        let availableWidth = max(0, bounds.width - 16)
        let size = predictedEchoBadge.sizeThatFits(CGSize(width: availableWidth, height: bounds.height))
        predictedEchoBadge.frame = CGRect(x: 8, y: visibleBottom - ceil(size.height) - 6,
                                          width: min(availableWidth, ceil(size.width)), height: ceil(size.height))
    }

    override func didMoveToWindow() {
        remountResize?.cancel()
        let needsLayout = window != nil && surface != nil && bounds.isEmpty
        deferSurfaceMetricSync(needsLayout)
        super.didMoveToWindow()
        model?.surfaceVisibilityChanged()
        guard needsLayout else { return }
        // Let UIKit lay out a reparented surface with empty initial bounds.
        remountResize = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(16)) } catch { return }
            self?.deferSurfaceMetricSync(false)
        }
    }

    func bind(to model: LiveTerminalModel) {
        guard self.model !== model || session == nil else { return }
        self.model = model
        updatePredictedEcho(model.predictedEchoText)
        let (events, continuation) = AsyncStream<HostEvent>.makeStream()
        eventContinuation = continuation
        let session = InMemoryTerminalSession(
            write: { continuation.yield(.input($0)) },
            resize: { continuation.yield(.resize(Int($0.columns), Int($0.rows))) },
            suppressesPixelOnlyResizes: true
        )
        self.session = session
        delegate = self
        inputAccessoryItems = []
        pinchZoomEnded = { [weak self] in self?.pinchDidEnd() }
        configuration = TerminalSurfaceOptions(backend: .inMemory(session))
        eventLoop = Task { @MainActor [weak self] in
            for await event in events {
                guard !Task.isCancelled, let self else { return }
                switch event {
                case .input(let data):
                    let text = String(decoding: data, as: UTF8.self)
                    // SGR and classic X10 mouse coordinates belong to a
                    // specific grid. They must not stall the host event loop.
                    if text.hasPrefix("\u{1b}[<") || (text.hasPrefix("\u{1b}[M") && data.count >= 6) {
                        Task { [weak model = self.model] in await model?.sendMouseReport(text) }
                        continue
                    }
                    // Ghostty also sends escape-prefixed protocol replies on this callback.
                    let startsWithText = text.unicodeScalars.first.map { $0.properties.generalCategory != .control } ?? false
                    let editingKey = text == "\u{7f}" || text == "\u{08}" || text == "\r" || text == "\n"
                    self.model?.send(text, userInitiated: self.directInput && (startsWithText || editingKey))
                case .resize(let columns, let rows):
                    // Keep the latest grid size until the pinch ends.
                    if self.isPinchZooming { self.pinchResize = (columns, rows) }
                    else { self.model?.resize(columns: columns, rows: rows) }
                }
            }
        }
    }

    override func terminalSurfaceDidRender() {
        guard let model, model.view === self else { return }
        model.terminalSurfaceDidRender()
    }
    func applyAppearance(font: TerminalFont, size: Int, foreground: UIColor, background: UIColor) {
        let next = Appearance(font: font, size: size, foreground: foreground.resolvedColor(with: traitCollection),
                              background: background.resolvedColor(with: traitCollection))
        guard appearance != next else { return }
        appearance = next
        let family: String = switch font {
        case .sfMono: UIFont.monospacedSystemFont(ofSize: CGFloat(size), weight: .regular).familyName
        case .menlo: "Menlo"
        case .courier: "Courier"
        }
        // Calibrate Ghostty’s font-size units to the app’s UIKit point sizes.
        // Mounted-surface tests compare the actual cell width with UIFont.
        let engineSize = Double(size) * Self.engineScale
        let foregroundHex = next.foreground.terminalHex
        let config = """
        font-family = \(family)
        font-size = \(engineSize)
        font-thicken = false
        foreground = \(foregroundHex)
        background = \(next.background.terminalHex)
        cursor-color = \(foregroundHex)
        cursor-style = bar
        cursor-style-blink = true
        window-padding-x = 0
        window-padding-y = 0
        clipboard-read = deny
        clipboard-write = ask
        """
        backgroundColor = background
        predictedEchoBadge.textColor = foreground.withAlphaComponent(0.60)
        predictedEchoBadge.backgroundColor = background.withAlphaComponent(0.85)
        if let controller {
            controller.updateConfigSource(.generated(config))
        } else {
            controller = TerminalController(configSource: .generated(config), theme: TerminalTheme())
        }
    }

    func resetOutput() {
        modeTracker = TerminalModeTracker()
        session?.receive(Data([0x18, 0x1b, 0x63]))
        accessibilityValue = "普通终端"
    }

    #if DEBUG
    // Renderer fixtures also feed raw terminal strings without a transport.
    func receiveOutput(_ text: String) {
        var modes = modeTracker
        modes.feed(text)
        receiveOutput(Data(text.utf8), modes: modes)
    }
    #endif

    func receiveOutput(_ bytes: Data, modes: TerminalModeTracker) {
        let wasAlternate = alternateScreenEnabled
        modeTracker = modes
        session?.receive(bytes)
        if wasAlternate != alternateScreenEnabled || accessibilityValue == nil {
            accessibilityValue = alternateScreenEnabled ? "全屏终端" : "普通终端"
        }
    }

    private func pinchDidEnd() {
        if let (columns, rows) = pinchResize {
            pinchResize = nil
            model?.resize(columns: columns, rows: rows)
        }
        if let size = fontSize { model?.fontSizeChanged?(Int((Double(size) / Self.engineScale).rounded())) }
    }
    static let engineScale = 0.75

    func returnToLive() { _ = surface?.performBindingAction("scroll_to_bottom") }

    /// Only rows below both the clip edge and the cursor can add to the lift.
    func contentBottom(visibleHeight: CGFloat) -> CGFloat {
        let cursor = cursorBottom ?? 0
        if alternateScreenEnabled { return max(cursor, bounds.height) }
        guard cellHeight > 0, visibleHeight > 0, visibleHeight < bounds.height else { return cursor }
        // At exactly one cell from the bottom, a final occupied row can still be hidden.
        if cursor > 0, cursor > bounds.height - cellHeight { return cursor }
        let firstRow = Int(max(visibleHeight, cursor) / cellHeight)
        guard let last = surface?.lastNonBlankViewportRow(startingAt: firstRow) else { return cursor }
        return max(cursor, CGFloat(last + 1) * cellHeight)
    }

    override func becomeFirstResponder() -> Bool {
        if directInput { returnToLive() }
        return super.becomeFirstResponder()
    }
    override func toggleSoftwareKeyboard() {
        if directInput { super.toggleSoftwareKeyboard() }
        else if model?.draftFocused == true || model?.draftEditorView?.isFirstResponder == true {
            model?.draftFocused = false; model?.draftEditorView?.resignFirstResponder()
        }
        // The draft row may be showing 按住说话 instead of the field; then there is nothing to focus.
        else if model?.draftEditorView?.window != nil { model?.draftFocused = true }
    }
    override func insertText(_ text: String) {
        returnToLive()
        // A toolbar ctrl/alt/shift turns the next typed letter into a chord.
        if let model, !model.activeModifiers.isEmpty, text.count == 1, let key = TerminalKey.named(text.lowercased()) {
            model.sendKey(key, modifiers: model.consumeModifiers())
            return
        }
        super.insertText(text)
    }
    override func deleteBackward() {
        returnToLive()
        super.deleteBackward()
    }
    override func paste(_ sender: Any?) {
        if directInput { super.paste(sender) }
        else if let text = UIPasteboard.general.string {
            model?.draft += text
            model?.draftFocused = true
        }
    }
    override func touchMenuItems(for context: TerminalTouchMenuContext) -> [UIMenuElement] {
        linkAction(for: detectedLink(at: context.sourcePoint)) + routePaste(super.touchMenuItems(for: context))
    }

    private func detectedLink(at point: CGPoint) -> TerminalLinkTarget? {
        guard bounds.contains(point), let cell = viewportCell(at: point),
              let viewport = session?.readViewportLinesWithWraps() else { return nil }
        return TerminalFilePathDetector.detectLink(inViewportLines: viewport.lines,
                                                   row: cell.row, column: cell.column, softWraps: viewport.softWraps)
    }

    func viewportLinks() -> [TerminalLinkTarget] {
        guard let viewport = session?.readViewportLinesWithWraps() else { return [] }
        return TerminalFilePathDetector.extractLinks(from: viewport.lines.joined(separator: "\n"), limit: .max,
                                                     softWraps: viewport.softWraps)
    }

    override func handleDirectTap(at point: CGPoint) -> Bool {
        guard surface?.isMouseCaptured != true, let target = detectedLink(at: point) else { return false }
        return model?.openLink(target) == true
    }

    func terminalDidRequestOpenURL(_ urlString: String, kind: TerminalOpenURLKind) {
        guard let url = URL(string: urlString), let link = ChatLink(url: url) else { return }
        switch link {
        case .file(let path): model?.openFilePath(path, line: ChatLink.fileLine(in: url))
        case .localWeb, .publicWeb: model?.openURL(url)
        }
    }

    override func touchSelectionMenuItems(for context: TerminalTouchSelectionMenuContext) -> [UIMenuElement] {
        let target = TerminalFilePathDetector.extractLinks(from: context.selectedText, limit: 1).first
        return linkAction(for: target) + routePaste(super.touchSelectionMenuItems(for: context))
    }

    private func linkAction(for target: TerminalLinkTarget?) -> [UIMenuElement] {
        guard let target else { return [] }
        let label: (title: String, icon: String)
        switch target {
        case .file where model?.onOpenDetectedFile != nil: label = ("查看文件", "doc.text.magnifyingglass")
        case .url where model?.onOpenDetectedURL != nil: label = ("打开网页", "globe")
        default: return []
        }
        return [UIAction(title: label.title, image: UIImage(systemName: label.icon)) { [weak self] _ in
            self?.model?.openLink(target)
        }]
    }
    private func routePaste(_ items: [UIMenuElement]) -> [UIMenuElement] {
        items.map { item in
            guard let action = item as? UIAction, action.identifier.rawValue == "terminal.paste" else { return item }
            return UIAction(title: action.title, image: action.image, identifier: action.identifier) { [weak self] _ in self?.paste(nil) }
        }
    }
    func terminalDidResize(_ size: TerminalGridMetrics) {
        // UI metrics are for layout only. Only the in-memory IO callback above
        // changes the remote PTY size, after Ghostty has applied the grid resize.
        let scale = window?.screen.scale ?? UIScreen.main.scale
        cellHeight = CGFloat(size.cellHeightPixels) / scale
        if size.cellWidthPixels > 0 {
            cellWidth = CGFloat(size.cellWidthPixels) / scale
        }
    }
    func terminalDidRequestClipboardConfirmation(_ request: TerminalClipboardConfirmationRequest) {
        guard let model else {
            request.respond(allow: false)
            return
        }
        let allowed = request.kind == .osc52Write
            && model.acceptsClipboardWrites
            && WarmSessionPool.shared.allowsClipboardWrites(for: model)
        request.respond(allow: allowed)
    }
    func terminalDidUpdateScrollbar(_ scrollbar: TerminalScrollbar) { self.scrollbar = scrollbar }
    func assistantScreen() -> (text: String, atBottom: Bool) {
        (Self.viewportTail(session?.readViewportText() ?? ""), isAtBottom)
    }

    /// Ghostty keeps the surface alive for this thread-safe, row-by-row read.
    /// Discard a late capture if the session or grid changed during the read.
    func previewText() async -> String? {
        guard let session, let surface, isAtBottom else { return nil }
        let progress = session.outputProgress
        guard progress.isPresented else { return nil }
        let text = await Self.readPreview(session)
        guard self.session === session, self.surface === surface, isAtBottom, session.outputProgress == progress else { return nil }
        return text
    }

    @concurrent private static func readPreview(_ session: InMemoryTerminalSession) async -> String? {
        guard let text = session.readViewportText(), text.contains(where: { !$0.isWhitespace }) else { return nil }
        return viewportTail(text)
    }

    nonisolated private static func viewportTail(_ text: String) -> String {
        // UTF-8 length is an upper bound on the number of UTF-16 units.
        guard text.utf8.count > 16_000 else { return text }
        var units = 0
        let scalars = text.unicodeScalars.reversed().prefix { scalar in
            units += scalar.value > 0xffff ? 2 : 1
            return units <= 16_000
        }
        return String(String.UnicodeScalarView(scalars.reversed()))
    }
    func stop() {
        resignFirstResponder()
        remountResize?.cancel()
        remountResize = nil
        renderingVisible = false
        eventContinuation?.finish()
        eventLoop?.cancel()
        eventLoop = nil
        model = nil
        session = nil
        appearance = nil
        controller = nil
    }
}

private extension UIColor {
    var terminalHex: String {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        return String(format: "#%02x%02x%02x", Int(red * 255), Int(green * 255), Int(blue * 255))
    }
}

/// Only observes DEC modes needed by the host's draft submission. Rendering
/// remains entirely in Ghostty. State survives split transport chunks; OSC/DCS
/// payloads cannot masquerade as mode changes.
struct TerminalModeTracker: Sendable {
    private enum State { case text, escape, csi, string, stringEscape }
    private var state = State.text
    private var parameters: [UInt8] = []
    private(set) var bracketedPaste = false
    private(set) var alternateScreen = false

    mutating func feed(_ text: String) {
        if state == .text, !text.utf8.contains(27) { return }
        for byte in text.utf8 {
            switch state {
            case .text:
                if byte == 27 { state = .escape }
            case .escape:
                switch byte {
                case 91: parameters.removeAll(keepingCapacity: true); state = .csi
                case 93, 80, 94, 95: state = .string
                case 99: bracketedPaste = false; alternateScreen = false; state = .text
                case 27: break
                default: state = .text
                }
            case .csi:
                if byte == 27 { state = .escape; continue }
                if (0x40...0x7e).contains(byte) {
                    if (byte == 104 || byte == 108), parameters.first == 63 {
                        let enabled = byte == 104
                        for mode in parameters.dropFirst().split(separator: 59) {
                            if mode.elementsEqual("2004".utf8) { bracketedPaste = enabled }
                            if mode.elementsEqual("47".utf8) || mode.elementsEqual("1047".utf8) || mode.elementsEqual("1049".utf8) { alternateScreen = enabled }
                        }
                    }
                    state = .text
                } else if parameters.count < 128 {
                    parameters.append(byte)
                } else { state = .text }
            case .string:
                if byte == 7 { state = .text }
                else if byte == 27 { state = .stringEscape }
            case .stringEscape:
                if byte == 92 { state = .text }
                else if byte != 27 { state = .string }
            }
        }
    }
}

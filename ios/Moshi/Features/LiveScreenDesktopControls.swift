import SwiftUI
import UIKit
import MoshiCore

enum LiveScreenKind: String, Equatable, Sendable {
    case iosSimulator = "ios-simulator"
    case macWindow = "macos"
}

struct LiveScreenPermissions: Equatable, Sendable {
    var screenRecording: Bool
    var accessibility: Bool

    static let unknown = LiveScreenPermissions(screenRecording: true, accessibility: true)

    static func parse(_ json: JSONValue) -> LiveScreenPermissions {
        let permissions = json["permissions"]
        // Older hosts omit one or both flags. JSONValue.bool alone would report a denial.
        func granted(_ key: String) -> Bool {
            let flag = permissions[key]
            return flag == .null || flag.bool
        }
        return Self(screenRecording: granted("screenRecording"), accessibility: granted("accessibility"))
    }
}

enum LiveScreenPointerMode: String, CaseIterable, Equatable, Sendable {
    case direct, trackpad

    var title: String { self == .direct ? "直触" : "触控板" }
    var icon: String { self == .direct ? "hand.tap" : "cursorarrow.motionlines" }
}

// MARK: - Window and element inspection

struct LiveScreenInspection: Equatable, Sendable {
    let appName: String?
    let bundleID: String?
    let windowTitle: String?
    let windowWidth: Int?
    let windowHeight: Int?
    let axRole: String?
    let axSubrole: String?
    let axTitle: String?
    let axDescription: String?
    let axIdentifier: String?
    let axValue: String?
    let axPath: [String]
    let axFrameDesc: String?
    let cdpTag: String?
    let cdpSelector: String?
    let cdpClasses: String?
    let cdpText: String?
    let cdpStyles: [String: String]
    let warning: String?

    static func parse(_ json: JSONValue) -> LiveScreenInspection? {
        guard case .object = json, !json["unsupported"].bool else { return nil }
        let ax = json["ax"], cdp = json["cdp"]
        func string(_ value: JSONValue) -> String? {
            guard let text = value.string?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !text.isEmpty else { return nil }
            return text
        }
        let styles: [String: String]
        if case let .object(values) = cdp["styles"] {
            styles = values.compactMapValues(string)
        } else {
            styles = [:]
        }
        return Self(
            appName: string(json["appName"]), bundleID: string(json["bundleID"]),
            windowTitle: string(json["windowTitle"]),
            windowWidth: json["windowWidth"].number.flatMap(Int.init(exactly:)),
            windowHeight: json["windowHeight"].number.flatMap(Int.init(exactly:)),
            axRole: string(ax["role"]), axSubrole: string(ax["subrole"]),
            axTitle: string(ax["title"]), axDescription: string(ax["description"]),
            axIdentifier: string(ax["identifier"]), axValue: string(ax["value"]),
            axPath: ax["path"].array.compactMap(string),
            axFrameDesc: frameDescription(ax["pixelFrame"], pixels: true) ?? frameDescription(ax["frame"], pixels: false),
            cdpTag: string(cdp["tagName"]), cdpSelector: string(cdp["selector"]),
            cdpClasses: string(cdp["className"]), cdpText: string(cdp["text"]),
            cdpStyles: styles, warning: string(json["warning"])
        )
    }

    private static func frameDescription(_ frame: JSONValue, pixels: Bool) -> String? {
        guard let width = frame["width"].number, let height = frame["height"].number else { return nil }
        func length(_ value: Double) -> String {
            pixels ? String(format: "%.0f", value) : String(format: "%.1f%%", value * 100)
        }
        var size = "\(length(width))×\(length(height))" + (pixels ? " px" : "")
        if let x = frame["x"].number, let y = frame["y"].number {
            size += " (x=\(length(x)), y=\(length(y)))"
        }
        return size
    }

    private func singleLine(_ text: String, limit: Int = 160) -> String {
        let line = text.split(whereSeparator: \.isNewline).joined(separator: " ")
        return line.count <= limit ? line : String(line.prefix(limit - 1)) + "…"
    }

    var shortSummary: String? {
        if let element = cdpSelector?.components(separatedBy: " > ").last ?? cdpTag {
            let size = cdpStyles["fontSize"].map { " (\($0))" } ?? ""
            return singleLine(element + size, limit: 44)
        }
        let label = axTitle ?? axDescription ?? axIdentifier ?? axValue
        let summary = [axRole, label].compactMap { $0 }.joined(separator: " · ")
        return summary.isEmpty ? nil : singleLine(summary, limit: 44)
    }

    func promptDetailLines() -> [String] {
        var lines: [String] = []
        func append(_ label: String, _ parts: [String?]) {
            let details = parts.compactMap { $0 }.map { singleLine($0) }
            if !details.isEmpty { lines.append(label + " " + details.joined(separator: " · ")) }
        }

        var size: String?
        if let windowWidth, let windowHeight { size = "\(windowWidth)×\(windowHeight)" }
        append("应用", [appName, bundleID, windowTitle == appName ? nil : windowTitle, size])
        append("AX", [
            axRole, axSubrole, axTitle, axDescription == axTitle ? nil : axDescription,
            axIdentifier.map { "identifier=\($0)" }, axFrameDesc
        ])
        if let axValue, axValue != axTitle, axValue != axDescription {
            append("AX 值", [axValue])
        }
        if !axPath.isEmpty {
            lines.append("AX 路径 " + singleLine(axPath.joined(separator: " › "), limit: 400))
        }

        append("CDP 选择器", [cdpSelector ?? cdpTag, cdpClasses.map { "class=\($0)" }])
        if cdpText != axTitle, cdpText != axValue { append("网页文本", [cdpText]) }
        let keys = ["fontSize", "fontWeight", "color", "padding", "margin", "lineHeight",
                    "fontFamily", "backgroundColor", "borderRadius", "display", "gap"]
        append("CSS", keys.map { key in cdpStyles[key].map { "\(key)=\($0)" } })
        append("检查提示", [warning])
        return lines
    }
}

// MARK: - Mac window controls

// The Mac injector uses pixel deltas with positive wheel1 scrolling up.
private let desktopScrollStep: Double = 240

/// Sized to the displayed window. Finger movement is relative to the current pointer,
/// so lifting and repositioning a finger never moves the pointer on its own.
struct LiveScreenTrackpadOverlay: View {
    @Binding var cursorPosition: CGPoint
    let isEnabled: Bool
    let onInput: ([String: JSONValue]) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dragging = false
    @State private var lastHover: CGPoint?
    @State private var nextHoverTime: TimeInterval = 0
    @State private var ripple = 0

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            ZStack(alignment: .bottomTrailing) {
                if isEnabled {
                    TrackpadSurface(
                        onTap: { click($0 ? "doubleTap" : "tap") },
                        onPress: setDragging,
                        onMotion: { delta, final in move(by: delta, in: size, final: final) }
                    )
                    .frame(width: size.width, height: size.height)
                    .overlay(alignment: .bottomTrailing) {
                        shortcuts.padding(8)
                    }
                    .onDisappear { setDragging(false) }
                }
                cursor(in: size)
                    .opacity(isEnabled ? 1 : 0.5)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            .frame(width: size.width, height: size.height)
            .clipped()
        }
        .allowsHitTesting(isEnabled)
    }

    private var shortcuts: some View {
        HStack(spacing: 0) {
            Button("左键") { click("tap") }
            Button("右键") { click("rightClick") }
            Rectangle().fill(.white.opacity(0.18)).frame(width: 0.5, height: 14)
            Button("上滚") { send("scroll", at: cursorPosition, dy: desktopScrollStep) }
            Button("下滚") { send("scroll", at: cursorPosition, dy: -desktopScrollStep) }
        }
        .buttonStyle(TrackpadButtonStyle())
        .disabled(dragging)
        .padding(.horizontal, 3)
        .background(.black.opacity(0.78), in: Capsule())
        .overlay { Capsule().strokeBorder(.white.opacity(0.22), lineWidth: 0.5) }
    }

    private struct TrackpadButtonStyle: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .font(EloTypography.settingsBadge)
                .foregroundStyle(.white.opacity(configuration.isPressed ? 0.5 : 1))
                .frame(maxWidth: 38, minHeight: 34)
                .contentShape(Rectangle())
        }
    }

    private func cursor(in size: CGSize) -> some View {
        let point = CGPoint(x: cursorPosition.x * size.width, y: cursorPosition.y * size.height)
        // Keep the arrow visible near the edges without moving its tip off the target.
        let sx: CGFloat = point.x > size.width - 17 ? -1 : 1
        let sy: CGFloat = point.y > size.height - 22 ? -1 : 1
        return ZStack {
            Circle()
                .stroke(.black.opacity(0.65), lineWidth: 3)
                .overlay { Circle().stroke(.white, lineWidth: 1) }
                .frame(width: dragging ? 16 : 10, height: dragging ? 16 : 10)
            if !reduceMotion {
                Circle()
                    .stroke(.white, lineWidth: 1.5)
                    .frame(width: 40, height: 40)
                    .shadow(color: .black, radius: 1)
                    .keyframeAnimator(initialValue: CGFloat(1), trigger: ripple) { ring, progress in
                        ring.scaleEffect(progress).opacity(Double(1 - progress))
                    } keyframes: { _ in
                        MoveKeyframe(0.25)
                        CubicKeyframe(1, duration: 0.32)
                    }
            }
            Path { arrow in
                arrow.addLines([.zero, CGPoint(x: 0, y: 17), CGPoint(x: 4.5, y: 13),
                                CGPoint(x: 8, y: 21), CGPoint(x: 12, y: 19),
                                CGPoint(x: 8.5, y: 12), CGPoint(x: 15, y: 12)])
                arrow.closeSubpath()
            }
            .fill(.black)
            .stroke(.white, style: StrokeStyle(lineWidth: 1.35, lineJoin: .round))
            .frame(width: 16, height: 22)
            .scaleEffect(x: sx, y: sy)
            .offset(x: 8 * sx, y: 11 * sy)
            .shadow(color: .black.opacity(0.5), radius: 1, y: 1)
        }
        .position(point)
    }

    private func click(_ type: String) {
        guard isEnabled, !dragging else { return }
        send(type, at: cursorPosition)
        ripple &+= 1
        Haptics.tap()
    }

    private func setDragging(_ active: Bool) {
        guard active != dragging, isEnabled || !active else { return }
        dragging = active
        lastHover = nil
        send(active ? "begin" : "end", at: cursorPosition)
        if active { Haptics.tap() }
    }

    private func move(by delta: CGPoint, in size: CGSize, final: Bool) {
        guard isEnabled, size.width > 0, size.height > 0 else { return }
        let next = CGPoint(x: min(1, max(0, cursorPosition.x + delta.x / size.width)),
                           y: min(1, max(0, cursorPosition.y + delta.y / size.height)))
        if next != cursorPosition { cursorPosition = next }
        if dragging {
            send("move", at: next)
        } else {
            let now = ProcessInfo.processInfo.systemUptime
            guard next != lastHover, final || now >= nextHoverTime else { return }
            // Advance from the deadline to avoid losing a frame to small timing variations.
            let interval = 1.0 / 30
            nextHoverTime = (now - nextHoverTime >= interval || final ? now : nextHoverTime) + interval
            lastHover = next
            send("hover", at: next)
        }
    }

    private func send(_ type: String, at point: CGPoint, dy: Double? = nil) {
        var event: [String: JSONValue] = [
            "type": .string(type), "x": .number(Double(point.x)), "y": .number(Double(point.y))
        ]
        if let dy {
            event["dx"] = .number(0)
            event["dy"] = .number(dy)
        }
        onInput(event)
    }
}

/// Explicit touch counts leave two fingers available for the enclosing zoom gesture.
private struct TrackpadSurface: UIViewRepresentable {
    let onTap: (_ double: Bool) -> Void
    let onPress: (_ down: Bool) -> Void
    let onMotion: (_ delta: CGPoint, _ final: Bool) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isMultipleTouchEnabled = true
        let target = context.coordinator
        let single = UITapGestureRecognizer(target: target, action: #selector(Coordinator.tap))
        let double = UITapGestureRecognizer(target: target, action: #selector(Coordinator.tap))
        double.numberOfTapsRequired = 2
        single.require(toFail: double)
        let hold = UILongPressGestureRecognizer(target: target, action: #selector(Coordinator.hold))
        hold.minimumPressDuration = 0.35
        hold.allowableMovement = 6
        let pan = UIPanGestureRecognizer(target: target, action: #selector(Coordinator.pan))
        pan.maximumNumberOfTouches = 1
        pan.require(toFail: hold)
        for gesture in [single, double, hold, pan] { view.addGestureRecognizer(gesture) }
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        context.coordinator.surface = self
    }

    @MainActor final class Coordinator: NSObject {
        var surface: TrackpadSurface
        private var lastPressPoint: CGPoint?

        init(_ surface: TrackpadSurface) { self.surface = surface }

        @objc func tap(_ gesture: UITapGestureRecognizer) {
            surface.onTap(gesture.numberOfTapsRequired == 2)
        }

        @objc func pan(_ gesture: UIPanGestureRecognizer) {
            let delta = gesture.state == .cancelled ? .zero : gesture.translation(in: nil)
            gesture.setTranslation(.zero, in: nil)
            surface.onMotion(delta, gesture.state == .ended || gesture.state == .cancelled)
        }

        @objc func hold(_ gesture: UILongPressGestureRecognizer) {
            // The zoomed screen can pan under the finger while following the cursor.
            let point = gesture.location(in: nil)
            switch gesture.state {
            case .began:
                lastPressPoint = point
                surface.onPress(true)
            case .changed:
                guard let last = lastPressPoint else { return }
                lastPressPoint = point
                surface.onMotion(CGPoint(x: point.x - last.x, y: point.y - last.y), false)
            case .ended, .cancelled, .failed:
                lastPressPoint = nil
                surface.onPress(false)
            default:
                break
            }
        }
    }
}

struct LiveScreenDesktopKeyBar: View {
    @Binding var pointerMode: LiveScreenPointerMode
    @Binding var zoomScale: CGFloat
    let onResetZoom: () -> Void
    let onSendText: (String) -> Void
    let onSendKey: (_ key: String, _ modifiers: [String]) -> Void
    let onRightClick: () -> Void
    let onScroll: (_ dx: Double, _ dy: Double) -> Void
    var dark: Bool = true

    @State private var showingInput = false
    @State private var draft = ""
    @FocusState private var inputFocused: Bool
    private var palette: Palette { Palette(dark: dark) }
    private var canSend: Bool { (1...512).contains(draft.utf16.count) }

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                pill(pointerMode.title, icon: pointerMode.icon, active: pointerMode == .trackpad) {
                    pointerMode = pointerMode == .direct ? .trackpad : .direct
                    Haptics.select()
                }
                .accessibilityHint(pointerMode == .direct ? "切换到触控板" : "切换到直触")
                pill("输入", icon: "keyboard", active: showingInput) {
                    showingInput.toggle()
                    inputFocused = showingInput
                }
                if showingInput { textInput }
                if zoomScale > 1.02 {
                    pill("\(Int((zoomScale * 100).rounded()))%") {
                        onResetZoom()
                        if zoomScale != 1 { zoomScale = 1 }
                    }
                    .monospacedDigit()
                    .accessibilityHint("恢复原始大小")
                }
                pill("右键", action: onRightClick)
                pill("↑滚") { onScroll(0, desktopScrollStep) }.accessibilityLabel("向上滚动")
                pill("↓滚") { onScroll(0, -desktopScrollStep) }.accessibilityLabel("向下滚动")
                Rectangle().fill(palette.line).frame(width: 1, height: 15).padding(.horizontal, 2)
                pill("Esc") { onSendKey("escape", []) }
                pill("↩︎") { onSendKey("return", []) }.accessibilityLabel("回车")
                pill("⌫") { onSendKey("delete", []) }.accessibilityLabel("退格")
                pill("Tab") { onSendKey("tab", []) }
                pill("⌘R") { onSendKey("r", ["cmd"]) }
                pill("⌘Z") { onSendKey("z", ["cmd"]) }
                pill("⌘S") { onSendKey("s", ["cmd"]) }
                pill("⌘,") { onSendKey(",", ["cmd"]) }
            }
            .font(.system(size: 11.5, weight: .medium))
            .buttonStyle(.plain)
            .padding(.horizontal, 10)
        }
        .scrollIndicators(.hidden)
        .frame(height: 38)
        .background(palette.bgSoft)
        .environment(\.colorScheme, dark ? .dark : .light)
    }

    private func pill(_ title: String, icon: String? = nil, active: Bool = false,
                      action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if let icon { Image(systemName: icon).accessibilityHidden(true) }
                Text(verbatim: title).lineLimit(1)
            }
            .padding(.horizontal, 10)
            .frame(minWidth: 36)
            .frame(height: 28)
            .foregroundStyle(active ? palette.invertedFg : palette.ink)
            .background(active ? palette.invertedBg : palette.fill, in: Capsule())
            .padding(.vertical, 5)
            .contentShape(Rectangle())
        }
    }

    @ViewBuilder private var textInput: some View {
        TextField("输入到 Mac", text: $draft)
            .textFieldStyle(.plain)
            .font(EloTypography.settingsBody)
            .foregroundStyle(palette.ink)
            .tint(palette.ink)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.send)
            .focused($inputFocused)
            .onAppear { inputFocused = true }
            .onSubmit(sendText)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .containerRelativeFrame(.horizontal) { width, _ in min(148, max(88, width - 210)) }
            .background(palette.fill, in: Capsule())
            .overlay { Capsule().strokeBorder(palette.subtleLine, lineWidth: 0.5) }
        pill(draft.utf16.count > 512 ? "\(draft.utf16.count)/512" : "发送", active: canSend, action: sendText)
            .disabled(!canSend)
            .opacity(canSend ? 1 : 0.6)
    }

    private func sendText() {
        guard canSend else { return }
        onSendText(draft)
        draft = ""
        inputFocused = true
    }
}

struct LiveScreenPermissionsBanner: View {
    let permissions: LiveScreenPermissions
    @Environment(\.colorScheme) private var colorScheme
    private var palette: Palette { Palette(dark: colorScheme == .dark) }

    var body: some View {
        if !permissions.screenRecording || !permissions.accessibility {
            HStack(alignment: .top, spacing: 9) {
                EloLineIcon(kind: .shield, size: 16)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Mac 系统设置 → 隐私与安全性")
                        .font(EloTypography.settingsSectionHeader)
                    if !permissions.screenRecording {
                        Text("为 ELO 开启「屏幕录制」以查看窗口。")
                    }
                    if !permissions.accessibility {
                        Text("为 ELO 开启「辅助功能」以操作鼠标和键盘。")
                    }
                }
                .font(EloTypography.settingsSubtitle)
                .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(palette.ink)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.fill, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .accessibilityElement(children: .combine)
        }
    }
}

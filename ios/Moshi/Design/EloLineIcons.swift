import SwiftUI
import MoshiCore

// MARK: - 24x24 SVG Path Precision Canvas

/// Pure value-type helper that maps SVG 24x24 viewBox geometry (including W3C SVG 1.1
/// elliptical/circular arc endpoint-to-center parameterization) directly into a SwiftUI `Path`.
private struct SVG24Canvas {
    var path = Path()
    private let scale: CGFloat
    private let originX: CGFloat
    private let originY: CGFloat
    private var current = CGPoint.zero
    private var subpathStart = CGPoint.zero
    private var lastCubicControl: CGPoint?

    init(in rect: CGRect) {
        let side = min(rect.width, rect.height)
        self.scale = side / 24.0
        self.originX = rect.minX + (rect.width - side) * 0.5
        self.originY = rect.minY + (rect.height - side) * 0.5
    }

    private func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
        CGPoint(x: originX + x * scale, y: originY + y * scale)
    }

    mutating func move(_ x: CGFloat, _ y: CGFloat) {
        let p = CGPoint(x: x, y: y)
        path.move(to: pt(x, y))
        current = p
        subpathStart = p
        lastCubicControl = nil
    }

    mutating func relMove(_ dx: CGFloat, _ dy: CGFloat) {
        move(current.x + dx, current.y + dy)
    }

    mutating func line(_ x: CGFloat, _ y: CGFloat) {
        let p = CGPoint(x: x, y: y)
        path.addLine(to: pt(x, y))
        current = p
        lastCubicControl = nil
    }

    mutating func relLine(_ dx: CGFloat, _ dy: CGFloat) {
        line(current.x + dx, current.y + dy)
    }

    mutating func h(_ x: CGFloat) {
        line(x, current.y)
    }

    mutating func relH(_ dx: CGFloat) {
        line(current.x + dx, current.y)
    }

    mutating func v(_ y: CGFloat) {
        line(current.x, y)
    }

    mutating func relV(_ dy: CGFloat) {
        line(current.x, current.y + dy)
    }

    mutating func cubic(
        _ c1x: CGFloat, _ c1y: CGFloat,
        _ c2x: CGFloat, _ c2y: CGFloat,
        _ x: CGFloat, _ y: CGFloat
    ) {
        path.addCurve(to: pt(x, y), control1: pt(c1x, c1y), control2: pt(c2x, c2y))
        lastCubicControl = CGPoint(x: c2x, y: c2y)
        current = CGPoint(x: x, y: y)
    }

    mutating func relCubic(
        _ dc1x: CGFloat, _ dc1y: CGFloat,
        _ dc2x: CGFloat, _ dc2y: CGFloat,
        _ dx: CGFloat, _ dy: CGFloat
    ) {
        let bx = current.x
        let by = current.y
        cubic(bx + dc1x, by + dc1y, bx + dc2x, by + dc2y, bx + dx, by + dy)
    }

    mutating func relSmoothCubic(_ dc2x: CGFloat, _ dc2y: CGFloat, _ dx: CGFloat, _ dy: CGFloat) {
        let bx = current.x
        let by = current.y
        let c1: CGPoint
        if let prev = lastCubicControl {
            c1 = CGPoint(x: 2 * bx - prev.x, y: 2 * by - prev.y)
        } else {
            c1 = current
        }
        cubic(c1.x, c1.y, bx + dc2x, by + dc2y, bx + dx, by + dy)
    }

    mutating func close() {
        path.closeSubpath()
        current = subpathStart
        lastCubicControl = nil
    }

    mutating func segment(_ x1: CGFloat, _ y1: CGFloat, _ x2: CGFloat, _ y2: CGFloat) {
        move(x1, y1)
        line(x2, y2)
    }

    mutating func dot(_ x: CGFloat, _ y: CGFloat) {
        move(x, y)
        line(x + 0.01, y)
    }

    mutating func circle(cx: CGFloat, cy: CGFloat, r: CGFloat) {
        let rRect = CGRect(
            x: originX + (cx - r) * scale,
            y: originY + (cy - r) * scale,
            width: 2 * r * scale,
            height: 2 * r * scale
        )
        path.addEllipse(in: rRect)
        current = CGPoint(x: cx + r, y: cy)
        lastCubicControl = nil
    }

    mutating func ellipse(cx: CGFloat, cy: CGFloat, rx: CGFloat, ry: CGFloat) {
        let rRect = CGRect(
            x: originX + (cx - rx) * scale,
            y: originY + (cy - ry) * scale,
            width: 2 * rx * scale,
            height: 2 * ry * scale
        )
        path.addEllipse(in: rRect)
        current = CGPoint(x: cx + rx, y: cy)
        lastCubicControl = nil
    }

    mutating func roundedRect(x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat, rx: CGFloat) {
        let r = min(rx, width * 0.5, height * 0.5)
        let rRect = CGRect(
            x: originX + x * scale,
            y: originY + y * scale,
            width: width * scale,
            height: height * scale
        )
        path.addRoundedRect(in: rRect, cornerSize: CGSize(width: r * scale, height: r * scale))
        current = CGPoint(x: x + r, y: y)
        lastCubicControl = nil
    }

    mutating func arc(
        rx rx0: CGFloat,
        ry ry0: CGFloat,
        xAxisRotation: CGFloat = 0,
        largeArc: Bool,
        sweep: Bool,
        to x2: CGFloat,
        _ y2: CGFloat
    ) {
        let x1 = current.x
        let y1 = current.y
        if abs(x1 - x2) < 1e-6 && abs(y1 - y2) < 1e-6 {
            return
        }
        guard rx0 != 0 && ry0 != 0 else {
            line(x2, y2)
            return
        }

        var rx = abs(rx0)
        var ry = abs(ry0)
        let phi = xAxisRotation * .pi / 180.0
        let cosPhi = cos(phi)
        let sinPhi = sin(phi)

        let dx2 = (x1 - x2) * 0.5
        let dy2 = (y1 - y2) * 0.5
        let x1p = cosPhi * dx2 + sinPhi * dy2
        let y1p = -sinPhi * dx2 + cosPhi * dy2

        let lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
        if lambda > 1.0 {
            let root = sqrt(lambda)
            rx *= root
            ry *= root
        }

        let rx2 = rx * rx
        let ry2 = ry * ry
        let x1p2 = x1p * x1p
        let y1p2 = y1p * y1p

        let den = rx2 * y1p2 + ry2 * x1p2
        let num = max(0, rx2 * ry2 - den)
        let coef = (largeArc == sweep ? -1.0 : 1.0) * (den > 1e-12 ? sqrt(num / den) : 0.0)
        let cxp = coef * (rx * y1p / ry)
        let cyp = coef * -(ry * x1p / rx)

        let cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) * 0.5
        let cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) * 0.5

        func vectorAngle(_ ux: CGFloat, _ uy: CGFloat, _ vx: CGFloat, _ vy: CGFloat) -> CGFloat {
            let dot = ux * vx + uy * vy
            let mag = sqrt(ux * ux + uy * uy) * sqrt(vx * vx + vy * vy)
            let ratio = mag > 1e-12 ? max(-1.0, min(1.0, dot / mag)) : 1.0
            let sign: CGFloat = (ux * vy - uy * vx) < 0 ? -1.0 : 1.0
            return sign * acos(ratio)
        }

        let ux = (x1p - cxp) / rx
        let uy = (y1p - cyp) / ry
        let vx = (-x1p - cxp) / rx
        let vy = (-y1p - cyp) / ry

        let theta1 = vectorAngle(1, 0, ux, uy)
        var dTheta = vectorAngle(ux, uy, vx, vy)
        if !sweep && dTheta > 0 {
            dTheta -= 2 * .pi
        } else if sweep && dTheta < 0 {
            dTheta += 2 * .pi
        }

        let segmentCount = max(1, Int(ceil(abs(dTheta) / (.pi * 0.5))))
        let delta = dTheta / CGFloat(segmentCount)
        let alpha = (4.0 / 3.0) * tan(delta * 0.25)

        func mapPoint(_ u: CGFloat, _ v: CGFloat) -> (CGFloat, CGFloat) {
            let mx = cx + cosPhi * (rx * u) - sinPhi * (ry * v)
            let my = cy + sinPhi * (rx * u) + cosPhi * (ry * v)
            return (mx, my)
        }

        for index in 0..<segmentCount {
            let t1 = theta1 + CGFloat(index) * delta
            let t2 = t1 + delta
            let cos1 = cos(t1)
            let sin1 = sin(t1)
            let cos2 = cos(t2)
            let sin2 = sin(t2)

            let c1 = mapPoint(cos1 - alpha * sin1, sin1 + alpha * cos1)
            let c2 = mapPoint(cos2 + alpha * sin2, sin2 - alpha * cos2)
            let end: (CGFloat, CGFloat) = (index == segmentCount - 1) ? (x2, y2) : mapPoint(cos2, sin2)

            path.addCurve(
                to: pt(end.0, end.1),
                control1: pt(c1.0, c1.1),
                control2: pt(c2.0, c2.1)
            )
        }

        current = CGPoint(x: x2, y: y2)
        lastCubicControl = nil
    }

    mutating func relArc(
        rx: CGFloat,
        ry: CGFloat,
        xAxisRotation: CGFloat = 0,
        largeArc: Bool,
        sweep: Bool,
        dx: CGFloat,
        dy: CGFloat
    ) {
        arc(
            rx: rx,
            ry: ry,
            xAxisRotation: xAxisRotation,
            largeArc: largeArc,
            sweep: sweep,
            to: current.x + dx,
            current.y + dy
        )
    }

    /// Appends the exact ELO v6 Egg Companion path (`BotCompanionIcon` in desktop `icons.tsx`).
    mutating func appendEggCompanion() {
        move(12, 3.8)
        cubic(8.3, 3.8, 5.8, 8.2, 5.8, 13.2)
        relCubic(0, 3.9, 2.6, 6.8, 6.2, 6.8)
        relSmoothCubic(6.2, -2.9, 6.2, -6.8)
        relCubic(0, -5, -2.5, -9.4, -6.2, -9.4)
        close()
        segment(10, 12, 10, 14)
        segment(14, 12, 14, 14)
    }
}

/// Converts a 24x24 SVG viewBox `stroke-width` into scaled SwiftUI screen points matching WebKit SVG rendering.
private func scaledSVG24Stroke(_ strokeWidth24: CGFloat, size: CGFloat) -> CGFloat {
    strokeWidth24 * (size / 24.0)
}

// MARK: - 1. ELO v6 Egg Companion Icon

private struct EloBotCompanionShape: Shape {
    func path(in rect: CGRect) -> Path {
        var c = SVG24Canvas(in: rect)
        c.appendEggCompanion()
        return c.path
    }
}

/// Authentic ELO v6 Egg Companion line icon synced 1:1 from desktop `icons.tsx` `BotCompanionIcon`.
struct EloBotCompanionIcon: View {
    var size: CGFloat = 17
    var lineWidth: CGFloat = 1.75

    var body: some View {
        EloBotCompanionShape()
            .stroke(
                style: StrokeStyle(
                    lineWidth: scaledSVG24Stroke(lineWidth, size: size),
                    lineCap: .round,
                    lineJoin: .round
                )
            )
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

// MARK: - 2. Chrome Line Icon Library

enum EloLineIconKind: String, CaseIterable, Hashable, Sendable {
    case menu
    case plus
    case close
    case back
    case edit
    case search
    case home
    case board
    case bot
    case gear
    case folderOpen
    case folderClosed
    case folder
    case worktree
    case branch
    case sliders
    case laptop
    case server
    case cloud
    case terminalPrompt
    case terminalBox
    case chatBubble
    case more
    case arrowUp
    case mic
    case chevronRight
    case chevronDown
    case check
    case camera
    case photo
    case file
    case shield
    case code
    case diff
    case book
    case refresh
    case folderUp
    case copy
    case quote
    case speak
}

private struct EloMoreDotsShape: Shape {
    func path(in rect: CGRect) -> Path {
        var c = SVG24Canvas(in: rect)
        c.circle(cx: 6, cy: 12, r: 1.5)
        c.circle(cx: 12, cy: 12, r: 1.5)
        c.circle(cx: 18, cy: 12, r: 1.5)
        return c.path
    }
}

private struct EloLineIconShape: Shape {
    let kind: EloLineIconKind

    func path(in rect: CGRect) -> Path {
        var c = SVG24Canvas(in: rect)
        switch kind {
        case .menu:
            // Asymmetric 2-line hamburger: M4 8.5h16M4 15.5h11
            c.segment(4, 8.5, 20, 8.5)
            c.segment(4, 15.5, 15, 15.5)

        case .plus:
            c.segment(12, 5, 12, 19)
            c.segment(5, 12, 19, 12)

        case .close:
            c.segment(6, 6, 18, 18)
            c.segment(18, 6, 6, 18)

        case .back:
            c.move(15, 18)
            c.line(9, 12)
            c.line(15, 6)

        case .edit:
            // M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5
            c.move(11, 4)
            c.h(6)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -2, dy: 2)
            c.relV(12)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2, dy: 2)
            c.relH(12)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2, dy: -2)
            c.relV(-5)
            // M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z
            c.move(18.5, 2.5)
            c.relArc(rx: 2.1, ry: 2.1, largeArc: false, sweep: true, dx: 3, dy: 3)
            c.line(12, 15)
            c.relLine(-4, 1)
            c.relLine(1, -4)
            c.relLine(9.5, -9.5)
            c.close()

        case .search:
            c.circle(cx: 11, cy: 11, r: 6.8)
            c.segment(20, 20, 16.2, 16.2)

        case .home:
            // Authentic ELO desktop HomeIcon: M4 11.5L12 5l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5h-5v5H5a1 1 0 0 1-1-1z
            c.move(4, 11.5)
            c.line(12, 5)
            c.relLine(8, 6.5)
            c.v(19)
            c.relArc(rx: 1, ry: 1, largeArc: false, sweep: true, dx: -1, dy: 1)
            c.relH(-4.5)
            c.relV(-5)
            c.relH(-5)
            c.relV(5)
            c.h(5)
            c.relArc(rx: 1, ry: 1, largeArc: false, sweep: true, dx: -1, dy: -1)
            c.close()

        case .board:
            // square.grid.2x2
            c.roundedRect(x: 3.5, y: 3.5, width: 7, height: 7, rx: 1.8)
            c.roundedRect(x: 13.5, y: 3.5, width: 7, height: 7, rx: 1.8)
            c.roundedRect(x: 3.5, y: 13.5, width: 7, height: 7, rx: 1.8)
            c.roundedRect(x: 13.5, y: 13.5, width: 7, height: 7, rx: 1.8)

        case .bot:
            c.appendEggCompanion()

        case .gear:
            // Standard 6-tooth mechanical gear with inner ring (NEVER sun rays)
            c.move(12.22, 2)
            c.relH(-0.44)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -2, dy: 2)
            c.relV(0.18)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -1, dy: 1.73)
            c.relLine(-0.43, 0.25)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -2, dy: 0)
            c.relLine(-0.15, -0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -2.73, dy: 0.73)
            c.relLine(-0.22, 0.38)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 0.73, dy: 2.73)
            c.relLine(0.15, 0.1)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 1, dy: 1.72)
            c.relV(0.51)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -1, dy: 1.74)
            c.relLine(-0.15, 0.09)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -0.73, dy: 2.73)
            c.relLine(0.22, 0.38)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2.73, dy: 0.73)
            c.relLine(0.15, -0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 2, dy: 0)
            c.relLine(0.43, 0.25)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 1, dy: 1.73)
            c.v(20)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2, dy: 2)
            c.relH(0.44)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2, dy: -2)
            c.relV(-0.18)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 1, dy: -1.73)
            c.relLine(0.43, -0.25)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 2, dy: 0)
            c.relLine(0.15, 0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2.73, dy: -0.73)
            c.relLine(0.22, -0.39)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -0.73, dy: -2.73)
            c.relLine(-0.15, -0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -1, dy: -1.74)
            c.relV(-0.5)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 1, dy: -1.74)
            c.relLine(0.15, -0.09)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 0.73, dy: -2.73)
            c.relLine(-0.22, -0.38)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -2.73, dy: -0.73)
            c.relLine(-0.15, 0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -2, dy: 0)
            c.relLine(-0.43, -0.25)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -1, dy: -1.73)
            c.v(4)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -2, dy: -2)
            c.close()
            c.circle(cx: 12, cy: 12, r: 3)

        case .folderOpen:
            // Authentic desktop FolderOpenIcon:
            // M3.5 16.5v-9a2 2 0 0 1 2-2h4l2 2.2h6a2 2 0 0 1 2 2V11
            c.move(3.5, 16.5)
            c.relV(-9)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 2, dy: -2)
            c.relH(4)
            c.relLine(2, 2.2)
            c.relH(6)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 2, dy: 2)
            c.v(11)
            // M3.5 17.2 6 12.2a1.8 1.8 0 0 1 1.6-1h12.4a1.2 1.2 0 0 1 1.1 1.6l-2 5a2 2 0 0 1-1.9 1.2H5.4a1.9 1.9 0 0 1-1.9-1.8z
            c.move(3.5, 17.2)
            c.line(6, 12.2)
            c.relArc(rx: 1.8, ry: 1.8, largeArc: false, sweep: true, dx: 1.6, dy: -1)
            c.relH(12.4)
            c.relArc(rx: 1.2, ry: 1.2, largeArc: false, sweep: true, dx: 1.1, dy: 1.6)
            c.relLine(-2, 5)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -1.9, dy: 1.2)
            c.h(5.4)
            c.relArc(rx: 1.9, ry: 1.9, largeArc: false, sweep: true, dx: -1.9, dy: -1.8)
            c.close()

        case .folderClosed:
            // Authentic desktop FolderClosedIcon:
            // M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z + M3.5 10.5h17
            c.move(3.5, 7.5)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 2, dy: -2)
            c.relH(4)
            c.relLine(2, 2.2)
            c.relH(7)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 2, dy: 2)
            c.v(17)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -2, dy: 2)
            c.relH(-13)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -2, dy: -2)
            c.close()
            c.segment(3.5, 10.5, 20.5, 10.5)

        case .folder:
            // M3.5 7A2 2 0 0 1 5.5 5H10l2 2h6.5a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7z
            c.move(3.5, 7)
            c.arc(rx: 2, ry: 2, largeArc: false, sweep: true, to: 5.5, 5)
            c.h(10)
            c.relLine(2, 2)
            c.relH(6.5)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 2, dy: 2)
            c.relV(8)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -2, dy: 2)
            c.relH(-13)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -2, dy: -2)
            c.v(7)
            c.close()

        case .worktree:
            // Authentic desktop WorktreeBoardIcon: 3 nodes + curved merge branch
            c.circle(cx: 6, cy: 5.5, r: 2.2)
            c.circle(cx: 6, cy: 18.5, r: 2.2)
            c.circle(cx: 18, cy: 7.5, r: 2.2)
            c.segment(6, 7.7, 6, 16.3)
            c.move(18, 9.7)
            c.relCubic(0, 5, -6, 4, -11, 7.6)

        case .branch:
            // Git branch chip icon
            c.circle(cx: 6.5, cy: 6, r: 2.2)
            c.circle(cx: 17.5, cy: 8, r: 2.2)
            c.circle(cx: 6.5, cy: 18, r: 2.2)
            c.segment(6.5, 8.2, 6.5, 15.8)
            c.move(17.5, 10.2)
            c.relCubic(0, 3.8, -11, 2, -11, 5.6)

        case .sliders:
            // Authentic desktop SlidersIcon
            c.segment(4, 7, 13, 7)
            c.segment(17, 7, 20, 7)
            c.segment(4, 17, 7, 17)
            c.segment(11, 17, 20, 17)
            c.circle(cx: 15, cy: 7, r: 2)
            c.circle(cx: 9, cy: 17, r: 2)

        case .laptop:
            c.roundedRect(x: 4, y: 5, width: 16, height: 11, rx: 2)
            c.segment(2, 19, 22, 19)

        case .server:
            c.roundedRect(x: 4, y: 4.5, width: 16, height: 6, rx: 1.6)
            c.roundedRect(x: 4, y: 13.5, width: 16, height: 6, rx: 1.6)
            c.dot(8, 7.5)
            c.dot(8, 16.5)

        case .cloud:
            // Authentic desktop CloudIcon: M6.5 18.5a4.5 4.5 0 0 1-.7-8.95 6.5 6.5 0 0 1 12.7.95 4 4 0 0 1-.5 8z
            c.move(6.5, 18.5)
            c.relArc(rx: 4.5, ry: 4.5, largeArc: false, sweep: true, dx: -0.7, dy: -8.95)
            c.relArc(rx: 6.5, ry: 6.5, largeArc: false, sweep: true, dx: 12.7, dy: 0.95)
            c.relArc(rx: 4, ry: 4, largeArc: false, sweep: true, dx: -0.5, dy: 8)
            c.close()

        case .terminalPrompt:
            // Authentic desktop TerminalPromptIcon: bare `>_`
            c.move(4, 17)
            c.line(10, 11)
            c.line(4, 5)
            c.segment(12, 19, 20, 19)

        case .terminalBox:
            // Framed terminal box (`I.term` / `TerminalIcon`)
            c.roundedRect(x: 3, y: 4.5, width: 18, height: 15, rx: 3)
            c.move(7.5, 10)
            c.relLine(3, 2.5)
            c.relLine(-3, 2.5)
            c.segment(12.5, 15, 16.5, 15)

        case .chatBubble:
            // M4.5 6.5A3.5 3.5 0 0 1 8 3h8a3.5 3.5 0 0 1 3.5 3.5v7A3.5 3.5 0 0 1 16 17h-5.5L6 20.5V17A3.5 3.5 0 0 1 4.5 13.5v-7z
            c.move(4.5, 6.5)
            c.arc(rx: 3.5, ry: 3.5, largeArc: false, sweep: true, to: 8, 3)
            c.relH(8)
            c.relArc(rx: 3.5, ry: 3.5, largeArc: false, sweep: true, dx: 3.5, dy: 3.5)
            c.relV(7)
            c.arc(rx: 3.5, ry: 3.5, largeArc: false, sweep: true, to: 16, 17)
            c.relH(-5.5)
            c.line(6, 20.5)
            c.v(17)
            c.arc(rx: 3.5, ry: 3.5, largeArc: false, sweep: true, to: 4.5, 13.5)
            c.relV(-7)
            c.close()

        case .more:
            // Rendered filled by EloMoreDotsShape in EloLineIcon.body
            break

        case .arrowUp:
            c.segment(12, 19, 12, 5)
            c.move(5.5, 11.5)
            c.line(12, 5)
            c.relLine(6.5, 6.5)

        case .mic:
            c.roundedRect(x: 9, y: 3, width: 6, height: 10.5, rx: 3)
            c.move(5.5, 10.5)
            c.relArc(rx: 6.5, ry: 6.5, largeArc: false, sweep: false, dx: 13, dy: 0)
            c.segment(12, 17, 12, 20.5)

        case .chevronRight:
            c.move(9, 6)
            c.relLine(6, 6)
            c.relLine(-6, 6)

        case .chevronDown:
            c.move(6, 9)
            c.relLine(6, 6)
            c.relLine(6, -6)

        case .check:
            c.move(5, 13)
            c.relLine(4.5, 4.5)
            c.line(19, 7.5)

        case .camera:
            // M4 8.5A2.5 2.5 0 0 1 6.5 6h2l1.4-2h4.2l1.4 2h2A2.5 2.5 0 0 1 20 8.5v9A2.5 2.5 0 0 1 17.5 20h-11A2.5 2.5 0 0 1 4 17.5v-9z
            c.move(4, 8.5)
            c.arc(rx: 2.5, ry: 2.5, largeArc: false, sweep: true, to: 6.5, 6)
            c.relH(2)
            c.relLine(1.4, -2)
            c.relH(4.2)
            c.relLine(1.4, 2)
            c.relH(2)
            c.arc(rx: 2.5, ry: 2.5, largeArc: false, sweep: true, to: 20, 8.5)
            c.relV(9)
            c.arc(rx: 2.5, ry: 2.5, largeArc: false, sweep: true, to: 17.5, 20)
            c.relH(-11)
            c.arc(rx: 2.5, ry: 2.5, largeArc: false, sweep: true, to: 4, 17.5)
            c.relV(-9)
            c.close()
            c.circle(cx: 12, cy: 13, r: 3.2)

        case .photo:
            c.roundedRect(x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.5)
            c.circle(cx: 9, cy: 10, r: 1.4)
            c.move(4, 17)
            c.relLine(4.5, -4.5)
            c.relLine(3.5, 3.5)
            c.relLine(2.5, -2.5)
            c.line(20, 18.5)

        case .file:
            // M7 3.5h7l4.5 4.5V19a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5z + M14 3.5V8h4.5
            c.move(7, 3.5)
            c.relH(7)
            c.relLine(4.5, 4.5)
            c.v(19)
            c.relArc(rx: 1.5, ry: 1.5, largeArc: false, sweep: true, dx: -1.5, dy: 1.5)
            c.h(7)
            c.arc(rx: 1.5, ry: 1.5, largeArc: false, sweep: true, to: 5.5, 19)
            c.v(5)
            c.arc(rx: 1.5, ry: 1.5, largeArc: false, sweep: true, to: 7, 3.5)
            c.close()
            c.move(14, 3.5)
            c.v(8)
            c.relH(4.5)

        case .shield:
            // M12 3l7 3v5.5c0 4.5-3 7.8-7 9.5-4-1.7-7-5-7-9.5V6l7-3z
            c.move(12, 3)
            c.relLine(7, 3)
            c.relV(5.5)
            c.relCubic(0, 4.5, -3, 7.8, -7, 9.5)
            c.relCubic(-4, -1.7, -7, -5, -7, -9.5)
            c.v(6)
            c.relLine(7, -3)
            c.close()

        case .code:
            c.move(9, 8)
            c.relLine(-4, 4)
            c.relLine(4, 4)
            c.move(15, 8)
            c.relLine(4, 4)
            c.relLine(-4, 4)

        case .diff:
            c.segment(12, 5, 12, 11)
            c.segment(9, 8, 15, 8)
            c.segment(9, 17, 15, 17)

        case .book:
            // M4.5 19.5v-15A2.5 2.5 0 0 1 7 2h12.5v20H7a2.5 2.5 0 0 1-2.5-2.5z + M4.5 19.5A2.5 2.5 0 0 1 7 17h12.5
            c.move(4.5, 19.5)
            c.relV(-15)
            c.arc(rx: 2.5, ry: 2.5, largeArc: false, sweep: true, to: 7, 2)
            c.relH(12.5)
            c.relV(20)
            c.h(7)
            c.relArc(rx: 2.5, ry: 2.5, largeArc: false, sweep: true, dx: -2.5, dy: -2.5)
            c.close()
            c.move(4.5, 19.5)
            c.arc(rx: 2.5, ry: 2.5, largeArc: false, sweep: true, to: 7, 17)
            c.relH(12.5)

        case .refresh:
            // Centered single-arrow circular refresh strictly inside 24x24 viewBox
            c.move(19.5, 11)
            c.relArc(rx: 7.5, ry: 7.5, largeArc: true, sweep: false, dx: -1.0, dy: 4.8)
            c.move(19.5, 4.5)
            c.relV(6.5)
            c.relH(-6.5)

        case .folderUp:
            c.segment(12, 19, 12, 5)
            c.move(6, 11)
            c.relLine(6, -6)
            c.relLine(6, 6)

        case .copy:
            // Two identical 12.25 cards, 4.75 apart. The rear one uses the front card's continuous
            // corner curve and stops inside its two hidden corners, leaving a clear gap.
            c.roundedRect(x: 3.5, y: 8.25, width: 12.25, height: 12.25, rx: 3)
            c.move(8.99, 4.53)
            c.cubic(9.59, 3.81, 10.59, 3.5, 12.09, 3.5)
            c.h(16.66)
            c.cubic(19.44, 3.5, 20.5, 4.56, 20.5, 7.34)
            c.v(11.91)
            c.cubic(20.5, 13.41, 20.19, 14.41, 19.47, 15.01)

        case .quote:
            // Message card holding two opening marks. Bare outlined marks read as the digits
            // "66" / "99" at 17pt; the card keeps the meaning and echoes `.copy`.
            c.move(3.9, 8.04)
            c.cubic(3.9, 5.27, 4.97, 4.2, 7.74, 4.2)
            c.h(16.26)
            c.cubic(19.03, 4.2, 20.1, 5.27, 20.1, 8.04)
            c.v(12.76)
            c.cubic(20.1, 15.53, 19.03, 16.6, 16.26, 16.6)
            c.h(10.2)
            c.cubic(9.4, 16.6, 8.75, 16.85, 8.15, 17.35)
            c.line(5.92, 19.23)
            c.cubic(5.1, 19.92, 3.9, 19.4, 3.9, 18.3)
            c.close()
            // Each mark: a small round head with a tail curling up and right.
            c.circle(cx: 8.9, cy: 11.85, r: 0.42)
            c.move(8.5, 11.7)
            c.relCubic(-0.25, -1.78, 0.81, -2.84, 2.1, -3.2)
            c.circle(cx: 13.85, cy: 11.85, r: 0.42)
            c.move(13.45, 11.7)
            c.relCubic(-0.25, -1.78, 0.81, -2.84, 2.1, -3.2)

        case .speak:
            // Speaker body drawn only with tangent arcs and lines, so no corner comes to a point.
            c.move(5.4, 8.8)
            c.h(6)
            c.arc(rx: 1.5, ry: 1.5, largeArc: false, sweep: false, to: 7.25, 8.14)
            c.line(9.26, 5.16)
            c.arc(rx: 1.5, ry: 1.5, largeArc: false, sweep: true, to: 12, 6)
            c.v(18)
            c.arc(rx: 1.5, ry: 1.5, largeArc: false, sweep: true, to: 9.26, 18.84)
            c.line(7.25, 15.86)
            c.arc(rx: 1.5, ry: 1.5, largeArc: false, sweep: false, to: 6, 15.2)
            c.h(5.4)
            c.arc(rx: 1.8, ry: 1.8, largeArc: false, sweep: true, to: 3.6, 13.4)
            c.v(10.6)
            c.arc(rx: 1.8, ry: 1.8, largeArc: false, sweep: true, to: 5.4, 8.8)
            c.close()
            // Sound arcs, both centred on (10.9, 12).
            c.move(15.08, 8.74)
            c.arc(rx: 5.3, ry: 5.3, largeArc: false, sweep: true, to: 15.08, 15.26)
            c.move(17.77, 5.59)
            c.arc(rx: 9.4, ry: 9.4, largeArc: false, sweep: true, to: 17.77, 18.41)
        }
        return c.path
    }
}

/// Precision monochrome line icon drawn on a 24x24 viewBox with crisp round caps & joins.
struct EloLineIcon: View {
    let kind: EloLineIconKind
    var size: CGFloat = 16
    var lineWidth: CGFloat = 1.8

    var body: some View {
        Group {
            switch kind {
            case .bot:
                EloBotCompanionIcon(size: size, lineWidth: lineWidth)
            case .more:
                EloMoreDotsShape()
                    .fill(style: FillStyle())
                    .frame(width: size, height: size)
            default:
                EloLineIconShape(kind: kind)
                    .stroke(
                        style: StrokeStyle(
                            lineWidth: scaledSVG24Stroke(lineWidth, size: size),
                            lineCap: .round,
                            lineJoin: .round
                        )
                    )
                    .frame(width: size, height: size)
            }
        }
        .accessibilityHidden(true)
    }
}

// MARK: - 3. Bare Organic Settings Line Icons (All 24 `MinimalSettingsIconKind` Cases)

private struct EloSettingsLineShape: Shape {
    let kind: MinimalSettingsIconKind

    func path(in rect: CGRect) -> Path {
        var c = SVG24Canvas(in: rect)
        switch kind {
        case .link:
            // Interlocking chain link matching HTML ICONS.link
            c.move(10, 13)
            c.relArc(rx: 5, ry: 5, largeArc: false, sweep: false, dx: 7.1, dy: 0)
            c.relLine(2.1, -2.1)
            c.relArc(rx: 5, ry: 5, largeArc: false, sweep: false, dx: -7.1, dy: -7.1)
            c.relLine(-1.2, 1.2)
            c.move(14, 11)
            c.relArc(rx: 5, ry: 5, largeArc: false, sweep: false, dx: -7.1, dy: 0)
            c.relLine(-2.1, 2.1)
            c.relArc(rx: 5, ry: 5, largeArc: false, sweep: false, dx: 7.1, dy: 7.1)
            c.relLine(1.2, -1.2)

        case .gear:
            // Standard 6-tooth mechanical gear with inner ring
            c.move(12.22, 2)
            c.relH(-0.44)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -2, dy: 2)
            c.relV(0.18)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -1, dy: 1.73)
            c.relLine(-0.43, 0.25)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -2, dy: 0)
            c.relLine(-0.15, -0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -2.73, dy: 0.73)
            c.relLine(-0.22, 0.38)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 0.73, dy: 2.73)
            c.relLine(0.15, 0.1)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 1, dy: 1.72)
            c.relV(0.51)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -1, dy: 1.74)
            c.relLine(-0.15, 0.09)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -0.73, dy: 2.73)
            c.relLine(0.22, 0.38)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2.73, dy: 0.73)
            c.relLine(0.15, -0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 2, dy: 0)
            c.relLine(0.43, 0.25)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 1, dy: 1.73)
            c.v(20)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2, dy: 2)
            c.relH(0.44)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2, dy: -2)
            c.relV(-0.18)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 1, dy: -1.73)
            c.relLine(0.43, -0.25)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 2, dy: 0)
            c.relLine(0.15, 0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 2.73, dy: -0.73)
            c.relLine(0.22, -0.39)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -0.73, dy: -2.73)
            c.relLine(-0.15, -0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -1, dy: -1.74)
            c.relV(-0.5)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: 1, dy: -1.74)
            c.relLine(0.15, -0.09)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: 0.73, dy: -2.73)
            c.relLine(-0.22, -0.38)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -2.73, dy: -0.73)
            c.relLine(-0.15, 0.08)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -2, dy: 0)
            c.relLine(-0.43, -0.25)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: true, dx: -1, dy: -1.73)
            c.v(4)
            c.relArc(rx: 2, ry: 2, largeArc: false, sweep: false, dx: -2, dy: -2)
            c.close()
            c.circle(cx: 12, cy: 12, r: 3)

        case .cloud:
            // M7 18h10a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.2 8.7 3.8 3.8 0 0 0 7 18z
            c.move(7, 18)
            c.relH(10)
            c.relArc(rx: 4, ry: 4, largeArc: false, sweep: false, dx: 0.8, dy: -7.9)
            c.arc(rx: 5.5, ry: 5.5, largeArc: false, sweep: false, to: 7.2, 8.7)
            c.arc(rx: 3.8, ry: 3.8, largeArc: false, sweep: false, to: 7, 18)
            c.close()

        case .pulse:
            // M3.5 12h3.4l2.3-5.8 3.6 11.6 2.3-5.8h5.4
            c.move(3.5, 12)
            c.relH(3.4)
            c.relLine(2.3, -5.8)
            c.relLine(3.6, 11.6)
            c.relLine(2.3, -5.8)
            c.relH(5.4)

        case .doctor:
            // M20 11.6a8 8 0 1 1-3.1-6.3 + M9.5 11.8l2.2 2.2 7.3-7.4
            c.move(20, 11.6)
            c.relArc(rx: 8, ry: 8, largeArc: true, sweep: true, dx: -3.1, dy: -6.3)
            c.move(9.5, 11.8)
            c.relLine(2.2, 2.2)
            c.relLine(7.3, -7.4)

        case .server:
            // Two pill-rounded rack units + dots
            c.roundedRect(x: 4, y: 4.5, width: 16, height: 6, rx: 3)
            c.roundedRect(x: 4, y: 13.5, width: 16, height: 6, rx: 3)
            c.dot(8.5, 7.5)
            c.dot(8.5, 16.5)

        case .mcp:
            // M9.5 3.5v4.5M14.5 3.5v4.5M7 8h10v3.2a5 5 0 0 1-10 0V8zM12 16.2V20.5
            c.segment(9.5, 3.5, 9.5, 8)
            c.segment(14.5, 3.5, 14.5, 8)
            c.move(7, 8)
            c.relH(10)
            c.relV(3.2)
            c.relArc(rx: 5, ry: 5, largeArc: false, sweep: true, dx: -10, dy: 0)
            c.v(8)
            c.close()
            c.segment(12, 16.2, 12, 20.5)

        case .spark:
            // M11 3.5c.7 4.2 2.8 6.3 7 7-4.2.7-6.3 2.8-7 7-.7-4.2-2.8-6.3-7-7 4.2-.7 6.3-2.8 7-7Z + twinkle
            c.move(11, 3.5)
            c.relCubic(0.7, 4.2, 2.8, 6.3, 7, 7)
            c.relCubic(-4.2, 0.7, -6.3, 2.8, -7, 7)
            c.relCubic(-0.7, -4.2, -2.8, -6.3, -7, -7)
            c.relCubic(4.2, -0.7, 6.3, -2.8, 7, -7)
            c.close()
            c.segment(18.5, 3.5, 18.5, 6.5)
            c.segment(17, 5, 20, 5)

        case .sliders:
            // M4 7.5h6M14 7.5h6M4 16.5h10M18 16.5h2 + circles (12, 7.5, 2.2) & (16, 16.5, 2.2)
            c.segment(4, 7.5, 10, 7.5)
            c.segment(14, 7.5, 20, 7.5)
            c.segment(4, 16.5, 14, 16.5)
            c.segment(18, 16.5, 20, 16.5)
            c.circle(cx: 12, cy: 7.5, r: 2.2)
            c.circle(cx: 16, cy: 16.5, r: 2.2)

        case .gauge:
            // M5 17.5a8.5 8.5 0 1 1 14 0 + M12 14.5l4-4.5 + circle (12, 14.5, 1.4)
            c.move(5, 17.5)
            c.relArc(rx: 8.5, ry: 8.5, largeArc: true, sweep: true, dx: 14, dy: 0)
            c.segment(12, 14.5, 16, 10)
            c.circle(cx: 12, cy: 14.5, r: 1.4)

        case .refresh:
            // Dual failover sync arcs
            // M19.5 10.5A7.8 7.8 0 0 0 6.2 6.8L4.5 8.5M4.5 4.8v3.7h3.7
            c.move(19.5, 10.5)
            c.arc(rx: 7.8, ry: 7.8, largeArc: false, sweep: false, to: 6.2, 6.8)
            c.line(4.5, 8.5)
            c.move(4.5, 4.8)
            c.relV(3.7)
            c.relH(3.7)
            // M4.5 13.5a7.8 7.8 0 0 0 13.3 3.7l1.7-1.7M19.5 19.2v-3.7h-3.7
            c.move(4.5, 13.5)
            c.relArc(rx: 7.8, ry: 7.8, largeArc: false, sweep: false, dx: 13.3, dy: 3.7)
            c.relLine(1.7, -1.7)
            c.move(19.5, 19.2)
            c.relV(-3.7)
            c.relH(-3.7)

        case .mic:
            c.roundedRect(x: 9, y: 3.5, width: 6, height: 10, rx: 3)
            c.move(5.8, 11)
            c.relArc(rx: 6.2, ry: 6.2, largeArc: false, sweep: false, dx: 12.4, dy: 0)
            c.segment(12, 17.2, 12, 20.5)

        case .bot:
            c.appendEggCompanion()

        case .branch:
            c.circle(cx: 6.8, cy: 6, r: 2.2)
            c.circle(cx: 17.2, cy: 8, r: 2.2)
            c.circle(cx: 6.8, cy: 18, r: 2.2)
            c.segment(6.8, 8.2, 6.8, 15.8)
            c.move(17.2, 10.2)
            c.relCubic(0, 3.9, -10.4, 2, -10.4, 5.6)

        case .book:
            // Open book: M12 6.5c-2.2-1.7-5.1-2.1-8-1.4v12.4c2.9-.7 5.8-.3 8 1.4
            //            m0-12.4c2.2-1.7 5.1-2.1 8-1.4v12.4c-2.9-.7-5.8-.3-8 1.4
            //            m0-12.4v12.4
            c.move(12, 6.5)
            c.relCubic(-2.2, -1.7, -5.1, -2.1, -8, -1.4)
            c.relV(12.4)
            c.relCubic(2.9, -0.7, 5.8, -0.3, 8, 1.4)
            c.relMove(0, -12.4)
            c.relCubic(2.2, -1.7, 5.1, -2.1, 8, -1.4)
            c.relV(12.4)
            c.relCubic(-2.9, -0.7, -5.8, -0.3, -8, 1.4)
            c.segment(12, 6.5, 12, 18.9)

        case .box:
            // Three stacked isometric layers
            c.move(12, 4.5)
            c.relLine(8, 4)
            c.relLine(-8, 4)
            c.relLine(-8, -4)
            c.close()
            c.move(4, 12.5)
            c.relLine(8, 4)
            c.relLine(8, -4)
            c.move(4, 16.5)
            c.relLine(8, 4)
            c.relLine(8, -4)

        case .folder:
            // M3.8 8A2.8 2.8 0 0 1 6.6 5.2h3.6l2 2.2h5.2A2.8 2.8 0 0 1 20.2 10.2v6.6a2.8 2.8 0 0 1-2.8 2.8H6.6a2.8 2.8 0 0 1-2.8-2.8V8z
            c.move(3.8, 8)
            c.arc(rx: 2.8, ry: 2.8, largeArc: false, sweep: true, to: 6.6, 5.2)
            c.relH(3.6)
            c.relLine(2, 2.2)
            c.relH(5.2)
            c.arc(rx: 2.8, ry: 2.8, largeArc: false, sweep: true, to: 20.2, 10.2)
            c.relV(6.6)
            c.relArc(rx: 2.8, ry: 2.8, largeArc: false, sweep: true, dx: -2.8, dy: 2.8)
            c.h(6.6)
            c.relArc(rx: 2.8, ry: 2.8, largeArc: false, sweep: true, dx: -2.8, dy: -2.8)
            c.v(8)
            c.close()

        case .bolt:
            // M13 3.5L5 13.5h6.5L10.5 20.5 19 10.5h-6.5L13 3.5z
            c.move(13, 3.5)
            c.line(5, 13.5)
            c.relH(6.5)
            c.line(10.5, 20.5)
            c.line(19, 10.5)
            c.relH(-6.5)
            c.line(13, 3.5)
            c.close()

        case .term:
            // Bare `>_`: M5.5 7.5L11 12l-5.5 4.5M12.5 16.5h6
            c.move(5.5, 7.5)
            c.line(11, 12)
            c.relLine(-5.5, 4.5)
            c.segment(12.5, 16.5, 18.5, 16.5)

        case .globe:
            // circle(12, 12, 8.2) + equator + meridian
            c.circle(cx: 12, cy: 12, r: 8.2)
            c.segment(3.8, 12, 20.2, 12)
            c.move(12, 3.8)
            c.relCubic(2.3, 2.4, 3.4, 5.1, 3.4, 8.2)
            c.relSmoothCubic(-1.1, 5.8, -3.4, 8.2)
            c.relCubic(-2.3, -2.4, -3.4, -5.1, -3.4, -8.2)
            c.relSmoothCubic(1.1, -5.8, 3.4, -8.2)
            c.close()

        case .contrast:
            // Crescent moon: M19.5 14.3A7.6 7.6 0 0 1 9.7 4.5a8 8 0 1 0 9.8 9.8z
            c.move(19.5, 14.3)
            c.arc(rx: 7.6, ry: 7.6, largeArc: false, sweep: true, to: 9.7, 4.5)
            c.relArc(rx: 8, ry: 8, largeArc: true, sweep: false, dx: 9.8, dy: 9.8)
            c.close()

        case .lang:
            // Bilingual 文A: M4.5 6.8h9M9 4.5v2.3M6.2 6.8c.6 3.7 2.8 6.3 6.2 8M11.6 6.8c-.8 3.6-3.1 6.3-6.8 8M13.6 19.2l2.8-6.6 2.8 6.6M14.6 17h3.6
            c.segment(4.5, 6.8, 13.5, 6.8)
            c.segment(9, 4.5, 9, 6.8)
            c.move(6.2, 6.8)
            c.relCubic(0.6, 3.7, 2.8, 6.3, 6.2, 8)
            c.move(11.6, 6.8)
            c.relCubic(-0.8, 3.6, -3.1, 6.3, -6.8, 8)
            c.move(13.6, 19.2)
            c.relLine(2.8, -6.6)
            c.relLine(2.8, 6.6)
            c.segment(14.6, 17, 18.2, 17)

        case .bell:
            // M6.2 15.5V11a5.8 5.8 0 1 1 11.6 0v4.5l1.5 2H4.7l1.5-2z + M10 20.2a2.2 2.2 0 0 0 4 0
            c.move(6.2, 15.5)
            c.v(11)
            c.relArc(rx: 5.8, ry: 5.8, largeArc: true, sweep: true, dx: 11.6, dy: 0)
            c.relV(4.5)
            c.relLine(1.5, 2)
            c.h(4.7)
            c.relLine(1.5, -2)
            c.close()
            c.move(10, 20.2)
            c.relArc(rx: 2.2, ry: 2.2, largeArc: false, sweep: false, dx: 4, dy: 0)

        case .haptics:
            // Five rhythmic vertical bars
            c.segment(12, 5.5, 12, 18.5)
            c.segment(8.2, 8.2, 8.2, 15.8)
            c.segment(15.8, 8.2, 15.8, 15.8)
            c.segment(4.8, 10.8, 4.8, 13.2)
            c.segment(19.2, 10.8, 19.2, 13.2)

        case .shield:
            // M12 3.8c2.6 1.5 5 2.2 7 2.6v5.2c0 4.4-2.9 7.5-7 9-4.1-1.5-7-4.6-7-9V6.4c2-.4 4.4-1.1 7-2.6z
            c.move(12, 3.8)
            c.relCubic(2.6, 1.5, 5, 2.2, 7, 2.6)
            c.relV(5.2)
            c.relCubic(0, 4.4, -2.9, 7.5, -7, 9)
            c.relCubic(-4.1, -1.5, -7, -4.6, -7, -9)
            c.v(6.4)
            c.relCubic(2, -0.4, 4.4, -1.1, 7, -2.6)
            c.close()

        case .drive:
            // Soft cylinder: ellipse(12, 6.5, 7, 2.6) + body + mid-ring
            c.ellipse(cx: 12, cy: 6.5, rx: 7, ry: 2.6)
            c.move(5, 6.5)
            c.relV(11)
            c.relCubic(0, 1.4, 3.1, 2.6, 7, 2.6)
            c.relSmoothCubic(7, -1.2, 7, -2.6)
            c.relV(-11)
            c.move(5, 12)
            c.relCubic(0, 1.4, 3.1, 2.6, 7, 2.6)
            c.relSmoothCubic(7, -1.2, 7, -2.6)

        case .info:
            c.circle(cx: 12, cy: 12, r: 8.2)
            c.segment(12, 11.2, 12, 15.8)
            c.dot(12, 8.2)
        }
        return c.path
    }
}

/// Bare organic monochrome line icon for Settings rows (`1.65` stroke on 24x24 grid,
/// `22x22` alignment column, `palette.ink.opacity(0.78)` — ZERO square tile backgrounds).
struct EloSettingsLineIcon: View {
    let kind: MinimalSettingsIconKind
    var size: CGFloat = 18.5
    var lineWidth: CGFloat = 1.65
    var tint: Color? = nil

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        EloSettingsLineShape(kind: kind)
            .stroke(
                tint ?? palette.ink.opacity(0.78),
                style: StrokeStyle(
                    lineWidth: scaledSVG24Stroke(lineWidth, size: size),
                    lineCap: .round,
                    lineJoin: .round
                )
            )
            .frame(width: size, height: size)
            .frame(width: max(22, size), height: max(22, size))
            .accessibilityHidden(true)
    }
}

// MARK: - 4. Concentric Dual Quota Ring (Outer Claude / Inner Codex)

/// Concentric monochrome quota rings matching HTML `quotaRingSVG`:
/// - Outer ring: Claude (`r = 10.5 / 28`, stroke `2.3 / 28`, full `palette.ink`)
/// - Inner ring: Codex (`r = 6 / 28`, stroke `2.1 / 28`, `palette.ink.opacity(0.58)`)
/// - Track opacity `0.16`, progress arc starts at `-90deg` with rounded caps.
struct EloDualQuotaRingView: View {
    let data: DualQuotaRingData
    var size: CGFloat = 24

    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private func clampedFraction(_ value: Double?) -> CGFloat {
        guard let value else { return 0 }
        return CGFloat(max(0, min(1, value)))
    }

    var body: some View {
        let unit = size / 28.0
        let outerDiameter = 21.0 * unit
        let outerStroke = 2.3 * unit
        let innerDiameter = 12.0 * unit
        let innerStroke = 2.1 * unit
        let claudeProgress = clampedFraction(data.claudeFraction)
        let codexProgress = clampedFraction(data.codexFraction)

        ZStack {
            // Outer track + Claude arc
            Circle()
                .stroke(palette.ink.opacity(0.16), lineWidth: outerStroke)
                .frame(width: outerDiameter, height: outerDiameter)

            if claudeProgress > 0.001 {
                Circle()
                    .trim(from: 0, to: claudeProgress)
                    .stroke(
                        palette.ink,
                        style: StrokeStyle(lineWidth: outerStroke, lineCap: .round)
                    )
                    .rotationEffect(.degrees(-90))
                    .frame(width: outerDiameter, height: outerDiameter)
            }

            // Inner track + Codex arc
            Circle()
                .stroke(palette.ink.opacity(0.16), lineWidth: innerStroke)
                .frame(width: innerDiameter, height: innerDiameter)

            if codexProgress > 0.001 {
                Circle()
                    .trim(from: 0, to: codexProgress)
                    .stroke(
                        palette.ink.opacity(0.58),
                        style: StrokeStyle(lineWidth: innerStroke, lineCap: .round)
                    )
                    .rotationEffect(.degrees(-90))
                    .frame(width: innerDiameter, height: innerDiameter)
            }
        }
        .frame(width: size, height: size)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.35), value: data.claudeFraction)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.35), value: data.codexFraction)
        .accessibilityHidden(true)
    }
}

// MARK: - 5. Minimalist Brand Emblem

/// Official Agent brand vector loaded from `Assets.xcassets/Icons/`.
/// Strictly follows the minimalist monochrome spec: ONLY Claude uses `palette.claudeClay` (`#D97757`);
/// Codex, Gemini, Antigravity, and OpenCode render in crisp monochrome `palette.ink`.
struct EloMinimalBrandIcon: View {
    let brand: String
    var size: CGFloat = 14
    var tintOverride: Color? = nil

    @Environment(\.moshiPalette) private var palette

    private enum ResolvedBrand {
        case asset(name: String, isClaude: Bool)
        case fallbackTerminal
    }

    private var resolved: ResolvedBrand {
        let key = brand.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if key == "claude" || key.hasPrefix("claude") {
            return .asset(name: "agent-claude", isClaude: true)
        }
        if key == "codex" || key == "openai" || key.hasPrefix("codex") || key.hasPrefix("openai") || key.hasPrefix("gpt") {
            return .asset(name: "agent-codex", isClaude: false)
        }
        if key == "gemini" || key.hasPrefix("gemini") {
            return .asset(name: "agent-gemini", isClaude: false)
        }
        if key == "antigravity" || key == "agy" || key.hasPrefix("antigravity") || key.hasPrefix("agy") {
            return .asset(name: "agent-antigravity-outline", isClaude: false)
        }
        if key == "opencode" || key.hasPrefix("opencode") {
            return .asset(name: "agent-opencode", isClaude: false)
        }
        return .fallbackTerminal
    }

    var body: some View {
        Group {
            switch resolved {
            case .asset(let name, let isClaude):
                Image(name)
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .frame(width: size, height: size)
                    .foregroundStyle(tintOverride ?? (isClaude ? palette.claudeClay : palette.ink))
            case .fallbackTerminal:
                EloLineIcon(kind: .terminalPrompt, size: size, lineWidth: 1.9)
                    .foregroundStyle(tintOverride ?? palette.ink)
            }
        }
        .accessibilityHidden(true)
    }
}

// MARK: - 6. Semantic Status Dot (with Reduced-Motion-Aware Running Pulse)

/// Minimalist semantic status dot — the primary semantic color anchor in the dual-world UI.
/// Running state pulses smoothly over a 1.9s cycle (`scale 1.0 <-> 0.8`, `opacity 1.0 <-> 0.32`)
/// when Reduce Motion is off.
struct EloStatusDot: View {
    enum Tone: Hashable, Sendable {
        case waiting
        case running
        case ok
        case off
        case failed
    }

    let tone: Tone
    var size: CGFloat = 7.5
    private var canPulse = true

    @Environment(\.moshiPalette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(tone: Tone, size: CGFloat = 7.5, canPulse: Bool = true) {
        self.canPulse = canPulse
        self.tone = tone
        self.size = size
    }

    init(status: MinimalWorkHomeStatus, size: CGFloat = 7.5) {
        self.size = size
        switch status {
        case .waiting: self.tone = .waiting
        case .running: self.tone = .running
        case .failed: self.tone = .failed
        case .done: self.tone = .ok
        case .idle, .unavailable: self.tone = .off
        }
    }

    init(column: SessionBoardColumn, size: CGFloat = 7.5, canPulse: Bool = true) {
        self.canPulse = canPulse
        self.size = size
        switch column {
        case .waiting: self.tone = .waiting
        case .running: self.tone = .running
        case .done: self.tone = .ok
        case .paused, .unavailable: self.tone = .off
        case .failed: self.tone = .failed
        }
    }

    private var dotColor: Color {
        switch tone {
        case .waiting: palette.dotWait
        case .running: palette.dotRun
        case .ok: palette.dotOk
        case .off: palette.dotOff
        case .failed: palette.bad
        }
    }

    private var shouldPulse: Bool {
        tone == .running && canPulse && !reduceMotion
    }

    var body: some View {
        if shouldPulse {
            PhaseAnimator([false, true]) { dimmed in
                Circle()
                    .fill(dotColor)
                    .frame(width: size, height: size)
                    .scaleEffect(dimmed ? 0.8 : 1.0)
                    .opacity(dimmed ? 0.32 : 1.0)
            } animation: { _ in
                .easeInOut(duration: 0.95)
            }
            .accessibilityHidden(true)
        } else {
            Circle()
                .fill(dotColor)
                .frame(width: size, height: size)
                .accessibilityHidden(true)
        }
    }
}

// MARK: - 7. Unified 48pt Top Navigation Bar & Circular Icon Button

/// Standard centered navigation title matching unified Work & Chat typography
/// (`16pt Semibold`, `-0.25` tracking, optional passive `11pt` subtitle).
struct EloNavTitle: View {
    let title: String
    var subtitle: String? = nil
    var monoSubtitle: Bool = false

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(spacing: 1) {
            Text(title)
                .font(EloTypography.navTitle)
                .tracking(EloTypography.navTitleTracking)
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            if let subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(monoSubtitle ? EloTypography.navSubtitleMono : EloTypography.navSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
            }
        }
        .multilineTextAlignment(.center)
    }
}

/// Top navigation bar with a 48pt minimum height with 14pt horizontal padding,
/// optional 0.5pt hairline bottom border, and symmetrically inset center slot so
/// centered titles stay mathematically dead-center regardless of side-slot width.
struct EloTopNavBar<Leading: View, Center: View, Trailing: View>: View {
    let showBorder: Bool
    let background: Color?
    let leading: Leading
    let center: Center
    let trailing: Trailing

    @Environment(\.moshiPalette) private var palette
    @State private var leadingWidth: CGFloat = 36
    @State private var trailingWidth: CGFloat = 36

    init(
        showBorder: Bool = false,
        background: Color? = nil,
        @ViewBuilder leading: () -> Leading,
        @ViewBuilder center: () -> Center,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.showBorder = showBorder
        self.background = background
        self.leading = leading()
        self.center = center()
        self.trailing = trailing()
    }

    var body: some View {
        let sideInset = max(36, leadingWidth, trailingWidth) + 8

        ZStack {
            center
                .frame(maxWidth: .infinity)
                .padding(.horizontal, sideInset)

            HStack(spacing: 0) {
                leading
                    .frame(minWidth: 36, minHeight: 36, alignment: .leading)
                    .onGeometryChange(for: CGFloat.self) { proxy in
                        proxy.size.width
                    } action: { width in
                        leadingWidth = max(36, width)
                    }

                Spacer(minLength: 8)

                trailing
                    .frame(minWidth: 36, minHeight: 36, alignment: .trailing)
                    .onGeometryChange(for: CGFloat.self) { proxy in
                        proxy.size.width
                    } action: { width in
                        trailingWidth = max(36, width)
                    }
            }
        }
        .frame(minHeight: 48)
        .padding(.horizontal, 14)
        .background(background ?? Color.clear)
        .overlay(alignment: .bottom) {
            if showBorder {
                Rectangle()
                    .fill(palette.subtleLine)
                    .frame(height: 0.5)
            }
        }
    }
}

extension EloTopNavBar where Trailing == EmptyView {
    init(
        showBorder: Bool = false,
        background: Color? = nil,
        @ViewBuilder leading: () -> Leading,
        @ViewBuilder center: () -> Center
    ) {
        self.init(
            showBorder: showBorder,
            background: background,
            leading: leading,
            center: center,
            trailing: { EmptyView() }
        )
    }
}

private struct EloCircularNavButtonStyle: ButtonStyle {
    let fill: Color
    let diameter: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .frame(width: diameter, height: diameter)
            .background(
                Circle()
                    .fill(configuration.isPressed ? fill : Color.clear)
            )
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
            .animation(.easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

/// Circular 36x36 minimalist navigation bar icon button with subtle hover/press fill.
struct EloNavIconButton: View {
    let icon: EloLineIconKind
    var size: CGFloat = 18
    var lineWidth: CGFloat = 1.85
    var tint: Color? = nil
    let accessibilityLabel: String
    var accessibilityIdentifier: String? = nil
    let action: () -> Void

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Button(action: action) {
            EloLineIcon(kind: icon, size: size, lineWidth: lineWidth)
                .foregroundStyle(tint ?? palette.ink)
        }
        .buttonStyle(EloCircularNavButtonStyle(fill: palette.fill, diameter: 36))
        .hoverEffect(.highlight)
        .accessibilityLabel(accessibilityLabel)
        .modifier(OptionalAccessibilityIdentifier(id: accessibilityIdentifier))
    }
}

private struct OptionalAccessibilityIdentifier: ViewModifier {
    let id: String?

    func body(content: Content) -> some View {
        if let id {
            content.accessibilityIdentifier(id)
        } else {
            content
        }
    }
}

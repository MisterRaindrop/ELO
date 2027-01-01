import SwiftUI
import XCTest
@testable import Moshi

@MainActor final class DesignAccessibilityTests: XCTestCase {
    func testSessionTitleMaxWidthFitsWithinCompactAndRegularContainers() {
        for container: CGFloat in [320, 375, 390, 430, 1024] {
            var previousWidth = CGFloat(440)
            for buttons in 1...3 {
                let width = SessionTitleView.maxTitleWidth(containerWidth: container, trailingButtonCount: buttons)
                let context = "\(container) pt, \(buttons) trailing buttons"
                XCTAssertTrue(width.isFinite, context)
                XCTAssertGreaterThan(width, 0, context)
                XCTAssertLessThanOrEqual(width, previousWidth, context)
                // A centered title must clear each group independently, including its outer inset.
                let left = (container - width) / 2
                let right = left + width
                XCTAssertGreaterThanOrEqual(left, 44 + 16, context)
                XCTAssertLessThanOrEqual(right, container - CGFloat(buttons * 40 + 20), context)
                previousWidth = width
            }
        }
    }

    func testHoldToTalkButtonBorderVisibleInLightDarkAndHighContrast() {
        for dark in [false, true] {
            var palette = Palette(dark: dark, terminalDark: !dark)
            for increased in [false, true] {
                palette.increasedContrast = increased
                XCTAssertEqual(HoldToTalkButton.borderWidth(for: palette), increased ? 2 : 1)
                for terminal in [false, true] {
                    let stroke = HoldToTalkButton.borderColor(for: palette, terminal: terminal)
                    let canvas = terminal ? palette.terminalBackground : palette.background
                    let theme = Palette(dark: terminal ? palette.terminalDark : dark)
                    let resolved = stroke.resolve(in: EnvironmentValues())
                    let background = canvas.resolve(in: EnvironmentValues())
                    XCTAssertGreaterThan(resolved.opacity, 0)
                    // On these black/white canvases even the composited stroke must be visible.
                    XCTAssertGreaterThan(abs(resolved.red - background.red) * resolved.opacity, 0.1)
                    if increased {
                        XCTAssertEqual(stroke, theme.ink2)
                    } else {
                        XCTAssertEqual(stroke, HoldToTalkButton.borderColor(for: theme))
                    }
                }
            }
        }
    }

    func testSmallTextContrastInBothThemes() {
        for dark in [false, true] {
            var palette = Palette(dark: dark)
            let standard = palette
            for increased in [false, true] {
                palette.increasedContrast = increased
                for background in [palette.background, palette.sheet, palette.bgSoft, palette.settingsCard, palette.fill, palette.fill2] {
                    for foreground in [palette.secondary, palette.muted, palette.placeholder, palette.faint] {
                        XCTAssertGreaterThanOrEqual(contrast(foreground, background), 4.5)
                    }
                }
                XCTAssertGreaterThanOrEqual(contrast(palette.terminalSecondary, palette.floatingButton), 4.5)
                XCTAssertGreaterThanOrEqual(contrast(.white, palette.claudeSendBackground), 4.5)
            }
            XCTAssertGreaterThan(contrast(palette.placeholder, palette.settingsCard), contrast(standard.placeholder, standard.settingsCard))
            XCTAssertGreaterThan(contrast(palette.secondary, palette.fill), contrast(standard.secondary, standard.fill))
        }
    }

    func testCompactControlsReserveSeparateHitTargets() {
        let controls = HStack(spacing: 0) {
            ForEach([22, 26, 30, 32], id: \.self) { size in
                Button {} label: {
                    Circle().frame(width: CGFloat(size), height: CGFloat(size)).controlHitTarget()
                }.buttonStyle(.plain)
            }
        }
        let host = UIHostingController(rootView: controls.fixedSize())
        let size = host.sizeThatFits(in: CGSize(width: 400, height: 200))
        XCTAssertEqual(size.width, 4 * 44, accuracy: 0.5)
        XCTAssertEqual(size.height, 44, accuracy: 0.5)
    }

    func testLargerHitTargetsPreserveTwoRowComposerGeometry() {
        let composer = MinimalCapsuleComposer(text: .constant("hi"), placeholder: "输入", context: .chat,
                                              models: [], selectedModelID: .constant("codex"),
                                              effort: .constant(.medium), onSend: {})
        let host = UIHostingController(rootView: composer)
        let size = host.sizeThatFits(in: CGSize(width: 320, height: 180))
        XCTAssertGreaterThanOrEqual(size.height, 80)
        XCTAssertLessThanOrEqual(size.height, 108)
        XCTAssertLessThanOrEqual(size.width, 320)
    }

    func testHapticGateHonorsDisableAndSuppressesIdenticalAdjacentFeedback() {
        var gate = MoshiHaptics.Gate()
        for event: MoshiHapticEvent in [.tap, .send, .approvalArrived, .selection, .buildSucceeded, .errorOrAbort, .warning] {
            XCTAssertFalse(gate.accepts(event, enabled: false, now: 1))
        }
        XCTAssertTrue(gate.accepts(.tap, enabled: true, now: 1))
        XCTAssertFalse(gate.accepts(.send, enabled: true, now: 1.02))
        XCTAssertTrue(gate.accepts(.send, enabled: true, now: 1.1))
        XCTAssertTrue(gate.accepts(.errorOrAbort, enabled: true, now: 1.11))
        XCTAssertFalse(gate.accepts(.errorOrAbort, enabled: true, now: 1.12))
        XCTAssertFalse(gate.accepts(.approvalArrived, enabled: false, now: 1.13))
    }

    private func contrast(_ a: Color, _ b: Color) -> Double {
        func luminance(_ color: Color) -> Double {
            let rgb = color.resolve(in: EnvironmentValues())
            return 0.2126 * Double(rgb.linearRed) + 0.7152 * Double(rgb.linearGreen) + 0.0722 * Double(rgb.linearBlue)
        }
        let x = luminance(a), y = luminance(b)
        return (max(x, y) + 0.05) / (min(x, y) + 0.05)
    }
}

extension DesignAccessibilityTests {
    func testAccessibilitySizesMoveModelBelowInputAndGrowNavigation() {
        func measure(_ typeSize: DynamicTypeSize) -> CGSize {
            let composer = MinimalCapsuleComposer(text: .constant("Hello 世界"), placeholder: "输入", context: .chat,
                models: [], selectedModelID: .constant("codex"), effort: .constant(.medium),
                callbacks: .init(onVoice: {}), onSend: {})
            let view = VStack(spacing: 0) {
                EloTopNavBar {
                    Image(systemName: "line.3.horizontal")
                } center: {
                    MinimalPassiveChatNavHeader(title: "项目 / Workspace", modelSubtitle: "A long model name · 高")
                } trailing: { EmptyView() }
                composer
            }.dynamicTypeSize(typeSize)
            return UIHostingController(rootView: view).sizeThatFits(in: CGSize(width: 320, height: 800))
        }
        let normal = measure(.large)
        let accessible = measure(.accessibility3)
        XCTAssertGreaterThan(accessible.height, normal.height + 44)
        XCTAssertLessThanOrEqual(accessible.width, 321)
    }

    func testComposerShowsOnlyImplementedActionsForCurrentContext() {
        var photoTaps = 0
        let callbacks = MinimalCapsuleComposerCallbacks(onPhotos: { photoTaps += 1 },
            onPermission: {}, onReferenceKnowledge: {})
        XCTAssertEqual(callbacks.available(in: .work), [.photos, .permission])
        XCTAssertEqual(callbacks.available(in: .chat), [.photos, .referenceKnowledge])
        XCTAssertNil(callbacks.action(.camera))
        callbacks.action(.photos)?()
        XCTAssertEqual(photoTaps, 1)
        XCTAssertTrue(MinimalCapsuleComposerCallbacks().available(in: .work).isEmpty)
    }

    func testPlusMenuKeepsActionsInRowsWithAtMostOneMediaItem() {
        let menus: [[PendingPlusAction]] = [
            [.photos, .voice, .permission], [.photos], [.camera, .voice], [.files], [.voice, .permission], []
        ]
        for actions in menus {
            let menu = MinimalCapsuleComposerCallbacks.splitPlusMenu(actions)
            XCTAssertTrue(menu.mediaTiles.isEmpty, "\(actions)")
            XCTAssertEqual(menu.rows, actions)
        }
    }

    func testPlusMenuGroupsTwoOrThreeMediaItemsAboveOtherRows() {
        let pair = MinimalCapsuleComposerCallbacks.splitPlusMenu([.photos, .files, .voice])
        XCTAssertEqual(pair.mediaTiles, [.photos, .files])
        XCTAssertEqual(pair.rows, [.voice])

        let trio = MinimalCapsuleComposerCallbacks.splitPlusMenu([.camera, .photos, .files, .voice])
        XCTAssertEqual(trio.mediaTiles, [.camera, .photos, .files])
        XCTAssertEqual(trio.rows, [.voice])
    }
}

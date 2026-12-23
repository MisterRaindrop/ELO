import XCTest
import SwiftUI
@testable import Moshi

/// Every session state the Mac sends maps to a word and a color; none falls
/// back to the task's list name.
final class AgentActivityTests: XCTestCase {
    func testEveryMacSessionStateHasItsOwnMeaning() {
        let expected: [String: (AgentActivity, String)] = [
            "working": (.working, "工作中"), "waiting": (.waiting, "等你确认"), "waiting_permission": (.waiting, "等你确认"),
            "idle": (.idle, "等待输入"), "ready": (.ready, "就绪"), "completed": (.completed, "已完成"), "done": (.completed, "已完成"),
            "connecting": (.connecting, "连接中"), "failed": (.failed, "失败"),
            "disconnected": (.offline, "离线"), "unavailable": (.offline, "离线"), "offline": (.offline, "离线"),
            "unknown": (.unknown, "状态未知"),
        ]
        for (raw, (activity, label)) in expected {
            XCTAssertEqual(AgentActivity(raw), activity, raw)
            XCTAssertEqual(AgentActivity(raw).label, label, raw)
        }
        XCTAssertEqual(AgentActivity(nil), .unknown)
    }

    @MainActor func testActivityColorsSpinnersAndQuiescence() {
        for dark in [false, true] {
            let palette = Palette(dark: dark)
            let expected: [(AgentActivity, Color, Bool, Bool)] = [
                (.working, palette.working, true, false),
                (.waiting, palette.needDot, false, false),
                (.idle, .teal, false, true),
                (.ready, palette.okDot, false, true),
                (.completed, palette.okDot, false, true),
                (.connecting, palette.faint, true, false),
                (.failed, palette.bad, false, false),
                (.offline, palette.faint, false, false),
                (.unknown, palette.faint, false, false),
            ]
            for (activity, color, spins, isQuiescent) in expected {
                XCTAssertEqual(activity.color(palette), color, activity.label)
                XCTAssertEqual(activity.spins, spins, activity.label)
                XCTAssertEqual(activity.isQuiescent, isQuiescent, activity.label)
            }
        }
    }
}

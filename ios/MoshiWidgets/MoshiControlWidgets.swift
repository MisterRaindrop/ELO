import SwiftUI
import WidgetKit

/// iOS 18 Control Center quick actions for opening Moshi's pending approval board
/// or launching straight into voice/chat prompting.
@available(iOS 18.0, *)
struct MoshiPendingBoardControl: ControlWidget {
    static let kind = "MoshiPendingBoardControl"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenMoshiPendingBoardControlIntent()) {
                Label("待确认看板", systemImage: "hand.raised.fill")
            }
        }
        .displayName("ELO 待确认")
        .description("一键打开 ELO 待处理审批看板。")
    }
}

@available(iOS 18.0, *)
struct MoshiVoicePromptControl: ControlWidget {
    static let kind = "MoshiVoicePromptControl"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenMoshiVoicePromptControlIntent()) {
                Label("ELO 语音", systemImage: "mic.fill")
            }
        }
        .displayName("ELO 语音发任务")
        .description("一键打开 ELO 开始语音对话或下达任务。")
    }
}

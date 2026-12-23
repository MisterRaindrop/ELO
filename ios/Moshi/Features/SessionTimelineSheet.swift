import SwiftUI
import MoshiCore

/// Turn-by-turn checkpoint timeline for an Agent session: inspect touched files,
/// jump directly to any turn in chat, or fork from a checkpoint.
struct SessionTimelineSheet: View {
    let transcript: AgentTranscript
    let hostID: String
    let sessionDirectory: String
    let onJumpToMessage: (String) -> Void
    var onOpenFile: ((String) -> Void)? = nil
    var onForkSession: (() -> Void)? = nil

    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    private var checkpoints: [SessionCheckpoint] {
        SessionTimelineBuilder.build(transcript: transcript)
    }

    var body: some View {
        NavigationStack {
            List {
                if checkpoints.isEmpty {
                    ContentUnavailableView(
                        "暂无时间线节点",
                        systemImage: "timeline.selection",
                        description: Text("对话产生多轮交互后，这里会自动按轮次展示修改过的文件和检查点。")
                    )
                    .listRowBackground(palette.background)
                } else {
                    ForEach(checkpoints.reversed()) { cp in
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 8) {
                                Text("第 \(cp.turnIndex) 轮")
                                    .font(.caption2.monospacedDigit().weight(.bold))
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(palette.ink, in: Capsule())
                                    .foregroundStyle(palette.background)
                                if cp.toolCount > 0 {
                                    Label("\(cp.toolCount) 次工具", systemImage: "wrench")
                                        .font(.caption2)
                                        .foregroundStyle(palette.secondary)
                                }
                                Spacer()
                                Button {
                                    MoshiHaptics.play(.selection)
                                    dismiss()
                                    onJumpToMessage(cp.messageID)
                                } label: {
                                    Label("定位", systemImage: "arrow.up.forward.circle")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(palette.link)
                                }
                                .buttonStyle(.plain)
                            }

                            Text(cp.promptSummary)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(palette.ink)
                                .lineLimit(2)

                            if let assistantSummary = cp.assistantSummary, !assistantSummary.isEmpty {
                                Text(assistantSummary)
                                    .font(.caption)
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(2)
                            }

                            if !cp.touchedFiles.isEmpty {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 6) {
                                        ForEach(cp.touchedFiles.prefix(8), id: \.self) { file in
                                            let shortName = (file as NSString).lastPathComponent
                                            Button {
                                                let resolved = TerminalFilePathDetector.resolvePath(
                                                    file,
                                                    workingDirectory: sessionDirectory
                                                )
                                                dismiss()
                                                onOpenFile?(resolved)
                                            } label: {
                                                HStack(spacing: 4) {
                                                    MoshiFileTypeIcon(path: shortName, isDirectory: false, size: 13)
                                                    Text(shortName)
                                                        .font(.caption2.monospaced())
                                                }
                                                .padding(.horizontal, 8)
                                                .padding(.vertical, 4)
                                                .background(palette.fill, in: Capsule())
                                                .foregroundStyle(palette.ink)
                                            }
                                            .buttonStyle(.plain)
                                        }
                                    }
                                }
                            }
                        }
                        .padding(.vertical, 6)
                        .listRowBackground(palette.background)
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle("会话时间线 (\(checkpoints.count) 轮)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                if let onForkSession {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            MoshiHaptics.play(.send)
                            dismiss()
                            onForkSession()
                        } label: {
                            Label("分叉会话", systemImage: "arrow.triangle.branch")
                        }
                    }
                }
            }
        }
    }
}

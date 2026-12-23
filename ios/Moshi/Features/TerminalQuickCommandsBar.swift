import SwiftUI
import UIKit
import MoshiCore

/// Compact horizontal bar of quick shell commands for Ghostty terminal + custom command editor
/// + 1-tap single-line copy mode sheet.
struct TerminalQuickCommandsBar: View {
    let onRunCommand: @MainActor (TerminalQuickCommand) async -> Bool
    let onOpenCopyMode: () -> Void

    @Environment(\.moshiPalette) private var palette
    @State private var commands: [TerminalQuickCommand] = TerminalQuickCommandStore.allCommands()
    @State private var showManager = false

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button {
                    MoshiHaptics.play(.selection)
                    onOpenCopyMode()
                } label: {
                    Label("行复制", systemImage: "doc.on.doc")
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(palette.ink, in: Capsule())
                        .foregroundStyle(palette.background)
                }
                .buttonStyle(.plain)

                ForEach(commands) { cmd in
                    Button {
                        Task { @MainActor in
                            if await onRunCommand(cmd) { MoshiHaptics.play(.send) }
                        }
                    } label: {
                        Text(cmd.label)
                            .font(.caption2.monospaced().weight(.medium))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(palette.fill, in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.6))
                            .foregroundStyle(palette.ink)
                    }
                    .buttonStyle(.plain)
                }

                Button {
                    showManager = true
                } label: {
                    Image(systemName: "plus")
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(palette.card, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.6))
                        .foregroundStyle(palette.secondary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("管理终端快捷命令")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
        }
        .sheet(isPresented: $showManager, onDismiss: {
            commands = TerminalQuickCommandStore.allCommands()
        }) {
            TerminalQuickCommandsManagerSheet()
        }
    }
}

struct TerminalQuickCommandsManagerSheet: View {
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var custom: [TerminalQuickCommand] = TerminalQuickCommandStore.loadCustom()
    @State private var label = ""
    @State private var command = ""
    @State private var appendNewline = true

    var body: some View {
        NavigationStack {
            List {
                Section("新增快捷命令") {
                    TextField("按钮名称（如 pnpm build）", text: $label)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("发送的命令", text: $command)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.body.monospaced())
                    Toggle("自动回车执行", isOn: $appendNewline)
                        .tint(.green)
                    Button("添加") {
                        let trimmedCmd = command.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmedCmd.isEmpty else { return }
                        let item = TerminalQuickCommand(
                            label: label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? trimmedCmd : label,
                            command: trimmedCmd,
                            appendNewline: appendNewline
                        )
                        custom.append(item)
                        TerminalQuickCommandStore.saveCustom(custom)
                        MoshiHaptics.play(.buildSucceeded)
                        label = ""; command = ""
                    }
                    .disabled(command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                if !custom.isEmpty {
                    Section("自定义命令") {
                        ForEach(custom) { cmd in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(cmd.label).font(.subheadline.weight(.semibold))
                                Text(cmd.command).font(.caption.monospaced()).foregroundStyle(palette.secondary)
                            }
                        }
                        .onDelete { offsets in
                            custom.remove(atOffsets: offsets)
                            TerminalQuickCommandStore.saveCustom(custom)
                        }
                    }
                }

                Section("内置命令") {
                    ForEach(TerminalQuickCommandStore.builtIns) { cmd in
                        Text(cmd.command).font(.footnote.monospaced())
                    }
                }
            }
            .navigationTitle("终端快捷命令")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }
}

/// 1-tap line-copy sheet for mobile terminal output (avoids awkward touch text selection).
struct TerminalCopyLinesSheet: View {
    let rawOutput: String

    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var copiedIndex: Int?

    private var lines: [String] {
        let extracted = TerminalLineSplitter.extractCopyableLines(from: rawOutput, maxLines: 240)
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return extracted }
        return extracted.filter { $0.localizedCaseInsensitiveContains(trimmed) }
    }

    var body: some View {
        NavigationStack {
            List {
                if lines.isEmpty {
                    ContentUnavailableView(
                        "暂无可复制的终端输出",
                        systemImage: "terminal",
                        description: Text("终端收到输出后，点击任意一行即可一键复制。")
                    )
                } else {
                    ForEach(Array(lines.reversed().enumerated()), id: \.offset) { idx, line in
                        Button {
                            UIPasteboard.general.string = line
                            MoshiHaptics.play(.buildSucceeded)
                            copiedIndex = idx
                            Task {
                                try? await Task.sleep(for: .seconds(1.5))
                                if copiedIndex == idx { copiedIndex = nil }
                            }
                        } label: {
                            HStack(alignment: .top, spacing: 8) {
                                Text(line)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(palette.ink)
                                    .multilineTextAlignment(.leading)
                                Spacer(minLength: 6)
                                Image(systemName: copiedIndex == idx ? "checkmark.circle.fill" : "doc.on.doc")
                                    .font(.caption)
                                    .foregroundStyle(copiedIndex == idx ? .green : palette.secondary)
                            }
                            .padding(.vertical, 2)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .listStyle(.plain)
            .searchable(text: $query, prompt: "过滤终端输出行")
            .navigationTitle("单行快速复制")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

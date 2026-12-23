import SwiftUI
import UIKit
import MoshiCore

/// Step-by-step live connection diagnostics & redacted report exporter.
struct ConnectionDiagnosticsView: View {
    @Environment(WorkspaceStore.self) private var store

    var body: some View {
        // A report from a previous pairing must never be exported as this node's report.
        ConnectionDiagnosticsContent().id(store.connectionGeneration)
    }

    static func formatUptime(_ seconds: Int) -> String {
        if seconds < 60 { return "\(seconds) 秒" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes) 分钟" }
        return "\(minutes / 60) 小时 \(minutes % 60) 分钟"
    }
}

private struct ConnectionDiagnosticsContent: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var runner = ConnectionDiagnosticsRunner()
    @State private var copyID: UUID?
    @State private var rerun = false
    private var copied: Bool { copyID != nil }

    var body: some View {
        List {
            Section {
                diagRow("当前传输链路", store.isRemote ? store.activeRoute.shortLabel : "本地预览")
                diagRow("事件推送流", store.isEventStreamConnected ? "实时推送（已连接）" : "轮询兜底")
            } header: {
                ListHeader(title: "实时链路状态")
            }

            Section {
                ForEach(runner.checks) { check in
                    HStack(alignment: .top, spacing: 12) {
                        statusIcon(check.status)
                            .frame(width: 22, height: 22)
                            .padding(.top, 1)
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(check.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(palette.ink)
                                Spacer()
                                if let latency = check.latencyMs {
                                    Text("\(latency) ms")
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(palette.secondary)
                                }
                            }
                            if !check.detail.isEmpty {
                                Text(check.detail)
                                    .font(.caption)
                                    .foregroundStyle(palette.secondary)
                            }
                        }
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(palette.background)
                }
            } header: {
                ListHeader(title: "链路自检")
            }

            if let hub = runner.hubDiagnostics {
                Section {
                    diagRow("Hub 版本", hub.hubVersion)
                    diagRow("Node 运行时", hub.nodeVersion)
                    diagRow("平台", hub.platform)
                    diagRow("运行时长", ConnectionDiagnosticsView.formatUptime(hub.uptimeSeconds))
                    diagRow("可用扩展能力", "\(hub.capabilities.count) 项")
                } header: {
                    ListHeader(title: "Mac Hub 状态")
                }
            }

            if !store.connectionLog.lines.isEmpty {
                Section {
                    ForEach(Array(store.connectionLog.lines.suffix(8).reversed().enumerated()), id: \.offset) { _, line in
                        Text(line)
                            .font(.caption2.monospaced())
                            .foregroundStyle(palette.secondary)
                            .listRowBackground(palette.background)
                    }
                } header: {
                    ListHeader(title: "最近连接事件")
                }
            }

            Section {
                Button {
                    let report = runner.formattedRedactedReport(connectionLogLines: store.connectionLog.lines)
                    UIPasteboard.general.string = report
                    MoshiHaptics.play(.buildSucceeded)
                    copyID = UUID()
                } label: {
                    Label(copied ? "已复制脱敏诊断报告" : "复制脱敏诊断报告", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.subheadline.weight(.medium))
                }
                .listRowBackground(palette.background)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .navigationTitle("连接诊断")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    rerun = true
                } label: {
                    if runner.isRunning {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("重新检查", systemImage: "arrow.clockwise")
                    }
                }
                .disabled(runner.isRunning)
            }
        }
        .task(id: rerun) {
            guard rerun || runner.lastRunAt == nil else { return }
            await runner.run(store: store)
            rerun = false
        }
        .task(id: copyID) {
            guard copyID != nil else { return }
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            copyID = nil
        }
    }

    @ViewBuilder
    private func statusIcon(_ status: DiagnosticCheckStatus) -> some View {
        switch status {
        case .pending:
            Image(systemName: "circle.dashed").foregroundStyle(palette.faint)
        case .running:
            ProgressView().controlSize(.small)
        case .passed:
            Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
        case .warning:
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
        case .failed:
            Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
        }
    }

    private func diagRow(_ title: String, _ value: String) -> some View {
        HStack {
            Text(title).font(.subheadline).foregroundStyle(palette.secondary)
            Spacer()
            Text(value).font(.subheadline.monospaced()).foregroundStyle(palette.ink)
        }
        .listRowBackground(palette.background)
    }
}

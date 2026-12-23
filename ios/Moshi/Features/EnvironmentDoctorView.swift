import MoshiCore
import SwiftUI

/// Mac Agent CLI status & 1-tap update + Environment Doctor health report (#14).
struct EnvironmentDoctorView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    @State private var cliStatus: CliStatusResponse?
    @State private var doctorReport: EnvDoctorResponse?
    @State private var loadingScope: Scope?
    @State private var update: Update?
    @State private var cliError: String?
    @State private var doctorError: String?

    private struct Scope: Equatable {
        let client: ObjectIdentifier?
        let instance: String?
        let cli: Bool
        let doctor: Bool
    }

    private struct Update {
        let client: ObjectIdentifier?
        let toolID: String
    }

    private var scope: Scope {
        .init(client: store.macClient.map(ObjectIdentifier.init), instance: store.remoteInstanceID,
              cli: EnvDoctorClient.supportsCliStatus(store), doctor: EnvDoctorClient.supportsDoctor(store))
    }

    private var loading: Bool { loadingScope == scope }
    private var updatingToolID: String? { update?.client == scope.client ? update?.toolID : nil }
    private var supportsRefresh: Bool { scope.cli || scope.doctor }
    @State private var notice: String?
    @State private var error: String?

    var body: some View {
        List {
            if let notice {
                Section {
                    Label(notice, systemImage: "checkmark.circle.fill")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(palette.ok)
                        .listRowBackground(palette.card)
                }
            }
            if let error {
                Section {
                    ErrorText(text: error)
                        .listRowBackground(palette.card)
                }
            }

            Section {
                if let cliError { ErrorText(text: cliError).listRowBackground(palette.card) }
                if !scope.cli {
                    Text("升级 Mac 端 ELO 后可在手机端查看并一键升级 Claude / Codex / Gemini / OpenCode CLI。")
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                        .listRowBackground(palette.card)
                } else if loading && cliStatus == nil {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("正在检测 Mac 端 CLI 版本…")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                    }
                    .listRowBackground(palette.card)
                } else if let tools = cliStatus?.tools {
                    ForEach(tools) { tool in
                        cliRow(tool)
                            .listRowBackground(palette.card)
                    }
                }
            } header: {
                Text("Agent CLI 版本与一键更新")
            }

            Section {
                if let doctorError { ErrorText(text: doctorError).listRowBackground(palette.card) }
                if !scope.doctor {
                    Text("升级 Mac 端 ELO 后可远程运行 Git / gh / Node / Tailscale / Relay 环境体检。")
                        .font(.caption)
                        .foregroundStyle(palette.secondary)
                        .listRowBackground(palette.card)
                } else if loading && doctorReport == nil {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("正在运行 Mac 环境体检…")
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                    }
                    .listRowBackground(palette.card)
                } else if let checks = doctorReport?.checks {
                    ForEach(checks) { check in
                        doctorRow(check)
                            .listRowBackground(palette.card)
                    }
                }
            } header: {
                Text("Mac 研发环境体检 (Doctor)")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .navigationTitle("CLI 更新与环境体检")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await reloadAll() }
                } label: {
                    if loading {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .disabled(!supportsRefresh || loading || updatingToolID != nil)
            }
        }
        .refreshable { await reloadAll() }
        .task(id: scope) {
            cliStatus = nil
            doctorReport = nil
            cliError = nil
            doctorError = nil
            notice = nil
            error = nil
            await reloadAll()
        }
    }

    @ViewBuilder
    private func cliRow(_ tool: CliToolStatus) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(tool.name)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    if tool.installed, let version = tool.version, !version.isEmpty {
                        Text(version)
                            .font(.caption2.monospaced())
                            .foregroundStyle(palette.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(palette.fill, in: Capsule())
                    } else if !tool.installed {
                        Text("未安装")
                            .font(.caption2)
                            .foregroundStyle(palette.secondary)
                    }
                }
                if tool.updateAvailable, let latest = tool.latestVersion {
                    Text("可升级至 \(latest)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.need)
                }
                if let err = tool.error, !err.isEmpty {
                    Text(err)
                        .font(.caption2)
                        .foregroundStyle(palette.bad)
                        .lineLimit(2)
                } else if let path = tool.binaryPath, !path.isEmpty {
                    Text(path)
                        .font(.caption2.monospaced())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            Spacer(minLength: 8)
            if tool.installed, tool.updateAvailable, tool.error == nil, EnvDoctorClient.supportsCliUpdate(store) {
                Button {
                    Task { await runUpdate(tool) }
                } label: {
                    if updatingToolID == tool.id {
                        ProgressView().controlSize(.small)
                    } else {
                        Text("升级")
                            .font(.caption.weight(.semibold))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(loading || update != nil)
            }
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private func doctorRow(_ check: EnvDoctorCheck) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: statusIcon(check.status))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(statusColor(check.status))
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(check.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    Spacer()
                    Text(check.category)
                        .font(.caption2)
                        .foregroundStyle(palette.secondary)
                }
                Text(check.summary)
                    .font(.caption)
                    .foregroundStyle(palette.secondary)
                if let detail = check.detail, !detail.isEmpty {
                    Text(detail)
                        .font(.caption2.monospaced())
                        .foregroundStyle(palette.secondary.opacity(0.9))
                        .lineLimit(3)
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func reloadAll(afterUpdate: Bool = false) async {
        let current = scope
        guard supportsRefresh, !loading, updatingToolID == nil || afterUpdate else { return }
        loadingScope = current
        cliError = nil
        doctorError = nil
        defer { if loadingScope == current { loadingScope = nil } }
        async let cli: Void = loadCli(current)
        async let doctor: Void = loadDoctor(current)
        _ = await (cli, doctor)
    }

    private func loadCli(_ current: Scope) async {
        guard current.cli else { return }
        do {
            let result = try await EnvDoctorClient.cliStatus(store: store)
            if !Task.isCancelled, scope == current { cliStatus = result }
        } catch {
            if !Task.isCancelled, scope == current {
                cliStatus = nil
                cliError = error.localizedDescription
            }
        }
    }

    private func loadDoctor(_ current: Scope) async {
        guard current.doctor else { return }
        do {
            let result = try await EnvDoctorClient.doctor(store: store)
            if !Task.isCancelled, scope == current { doctorReport = result }
        } catch {
            if !Task.isCancelled, scope == current {
                doctorReport = nil
                doctorError = error.localizedDescription
            }
        }
    }

    private func runUpdate(_ tool: CliToolStatus) async {
        let current = scope
        guard !loading, update == nil, EnvDoctorClient.supportsCliUpdate(store) else { return }
        update = .init(client: current.client, toolID: tool.id)
        error = nil
        notice = nil
        defer { update = nil }
        do {
            let result = try await EnvDoctorClient.updateCli(store: store, toolId: tool.id)
            guard scope.client == current.client else { return }
            if result.ok {
                notice = result.message
                MoshiHaptics.play(.send)
            } else {
                error = result.message
                MoshiHaptics.play(.errorOrAbort)
            }
        } catch {
            guard scope.client == current.client else { return }
            self.error = error.localizedDescription
            MoshiHaptics.play(.errorOrAbort)
        }
        await reloadAll(afterUpdate: true)
    }

    private func statusIcon(_ status: String) -> String {
        switch status {
        case "ok": "checkmark.circle.fill"
        case "warn": "exclamationmark.triangle.fill"
        default: "xmark.octagon.fill"
        }
    }

    private func statusColor(_ status: String) -> Color {
        switch status {
        case "ok": palette.ok
        case "warn": palette.need
        default: palette.bad
        }
    }
}

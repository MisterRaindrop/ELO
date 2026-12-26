import MoshiCore
import SwiftUI

struct PluginWorkerRow: View {
    let row: PluginCatalog.Row
    let isToggling: Bool
    let isRestarting: Bool
    let canToggle: Bool
    let canRestart: Bool
    let onToggle: (Bool) -> Void
    let onRestart: () -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    /// Compact in-row action text (restart capsule): 12pt Medium.
    private static let compactControl = Font.system(size: 12, weight: .medium)

    var body: some View {
        let plugin = row.plugin
        let isBusy = isToggling || isRestarting
        let visualState = row.state
        let sanitizedError = row.error

        VStack(alignment: .leading, spacing: 9) {
            // Top row: icon, name + version, enable toggle
            HStack(alignment: .center, spacing: 10) {
                ZStack {
                    Circle()
                        .fill(palette.fill)
                        .overlay(Circle().strokeBorder(palette.line, lineWidth: 0.5))
                    Image(systemName: "puzzlepiece.extension")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(plugin.enabled ? palette.ink : palette.secondary)
                }
                .frame(width: 32, height: 32)
                .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(plugin.name)
                            .font(EloTypography.settingsRow)
                            .tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(plugin.enabled ? palette.ink : palette.secondary)
                            .lineLimit(1)

                        if let versionText = Self.formattedVersion(plugin.version) {
                            Text(versionText)
                                .font(EloTypography.settingsMono)
                                .foregroundStyle(palette.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(palette.fill, in: Capsule())
                                .lineLimit(1)
                        }
                    }

                    Text(plugin.id)
                        .font(EloTypography.settingsMono)
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                Spacer(minLength: 8)

                HStack(spacing: 6) {
                    Text(lang.t("Enable", zh: "启用"))
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.secondary)

                    if isToggling {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.secondary)
                            .frame(width: 51, height: 31)
                    } else {
                        Toggle(
                            lang.t("Enable \(plugin.name)", zh: "启用 \(plugin.name)"),
                            isOn: Binding(
                                get: { plugin.enabled },
                                set: { next in
                                    onToggle(next)
                                }
                            )
                        )
                        .labelsHidden()
                        .tint(palette.switchOn)
                        .disabled(isBusy || !canToggle)
                    }
                }
            }

            // Second row: worker status pill + last restart time + monochrome restart capsule
            HStack(alignment: .center, spacing: 8) {
                workerStatusPill(for: plugin, state: visualState)

                if plugin.hasWorker, let restarted = Self.formattedTimestamp(plugin.lastRestartAt, language: lang) {
                    Text(lang.t("Restarted \(restarted)", zh: "重启于 \(restarted)"))
                        .font(EloTypography.settingsSubtitle.monospacedDigit())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 6)

                if plugin.hasWorker && plugin.enabled {
                    restartWorkerButton(for: plugin, visualState: visualState, isRestarting: isRestarting, isDisabled: isBusy || !canRestart)
                }
            }

            // Optional sanitized workerError callout
            if let sanitizedError {
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.bad)

                    Text(sanitizedError)
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.bad)
                        .lineSpacing(1.5)
                        .fixedSize(horizontal: false, vertical: true)
                        .lineLimit(4)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(palette.badBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(palette.bad.opacity(0.25), lineWidth: 0.5)
                )
            }
        }
        .padding(.vertical, 5)
    }

    private func workerStatusPill(for plugin: MobilePluginStatus, state: WorkerVisualState) -> some View {
        let style = statusStyle(for: plugin, state: state)
        return HStack(spacing: 5) {
            if state == .starting {
                ProgressView()
                    .controlSize(.mini)
                    .tint(style.foreground)
            } else {
                Circle()
                    .fill(style.dot)
                    .frame(width: 6, height: 6)
            }
            Text(style.label)
                .font(EloTypography.settingsBadge)
                .foregroundStyle(style.foreground)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(style.background, in: Capsule())
        .accessibilityElement(children: .combine)
    }

    private func restartWorkerButton(
        for plugin: MobilePluginStatus,
        visualState: WorkerVisualState,
        isRestarting: Bool,
        isDisabled: Bool
    ) -> some View {
        let emphasized = visualState == .errored
        return Button {
            Haptics.tap()
            onRestart()
        } label: {
            HStack(spacing: 5) {
                if isRestarting {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(emphasized ? palette.onAccent : palette.ink)
                } else {
                    Image(systemName: "arrow.clockwise")
                        .font(EloTypography.settingsBadge.weight(.semibold))
                }
                Text(lang.t("Restart Worker", zh: "重启后台程序"))
                    .font(Self.compactControl)
                    .lineLimit(1)
            }
            .foregroundStyle(
                isDisabled && !isRestarting
                    ? palette.secondary
                    : (emphasized ? palette.onAccent : palette.ink)
            )
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(
                emphasized && !isDisabled ? palette.accent : palette.fill,
                in: Capsule()
            )
            .overlay(
                Capsule()
                    .strokeBorder(emphasized && !isDisabled ? palette.accent : palette.line, lineWidth: 0.5)
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityLabel(lang.t("Restart \(plugin.name) worker", zh: "重启 \(plugin.name) 后台程序"))
    }

    private struct StatusPillStyle {
        let label: String
        let foreground: Color
        let dot: Color
        let background: Color
    }

    private func statusStyle(for plugin: MobilePluginStatus, state: WorkerVisualState) -> StatusPillStyle {
        switch state {
        case .noWorker:
            return StatusPillStyle(
                label: lang.t("No Worker", zh: "无后台程序"),
                foreground: palette.secondary,
                dot: palette.faint,
                background: palette.fill
            )
        case .running:
            return StatusPillStyle(
                label: lang.t("Running", zh: "运行中"),
                foreground: palette.ok,
                dot: palette.okDot,
                background: palette.okBackground
            )
        case .starting:
            let raw = plugin.workerState.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let label = raw == "restarting"
                ? lang.t("Restarting", zh: "启动中")
                : lang.t("Starting", zh: "启动中")
            return StatusPillStyle(
                label: label,
                foreground: palette.working,
                dot: palette.working,
                background: palette.needBackground
            )
        case .errored:
            return StatusPillStyle(
                label: lang.t("Errored", zh: "异常"),
                foreground: palette.bad,
                dot: palette.bad,
                background: palette.badBackground
            )
        case .stopped:
            return StatusPillStyle(
                label: lang.t("Stopped", zh: "已停止"),
                foreground: palette.secondary,
                dot: palette.faint,
                background: palette.fill
            )
        }
    }

    private static func formattedVersion(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            return trimmed
        }
        return "v\(trimmed)"
    }

    private static func formattedTimestamp(_ iso8601: String?, language: ResolvedAppLanguage) -> String? {
        guard let raw = iso8601?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let parsed = (try? Date(raw, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
            ?? (try? Date(raw, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: false)))
        guard let date = parsed else { return nil }

        let locale = language.locale
        if Calendar.current.isDateInToday(date) {
            return date.formatted(
                Date.FormatStyle(date: .omitted, time: .shortened).locale(locale)
            )
        }
        return date.formatted(
            Date.FormatStyle(date: .abbreviated, time: .shortened).locale(locale)
        )
    }
}

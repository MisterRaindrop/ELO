import MoshiCore
import SwiftUI

/// Ignore unrelated changes in the Mac's capability list.
struct SettingsConnection: Equatable {
    let generation: UUID
    let isRemote: Bool
    let canRead: Bool

    @MainActor init(_ store: WorkspaceStore, capability: String) {
        generation = store.connectionGeneration
        isRemote = store.isRemote
        canRead = store.capabilities.contains(capability)
    }
}

/// Pull-to-refresh, retry and the toolbar may all request the same snapshot.
/// Keep one fetch in flight per page, and invalidate late replies on reconnect.
@Observable @MainActor
final class SettingsPageState {
    private var request: UUID?
    var isLoading: Bool { request != nil }
    private(set) var loadError: String?
    var actionError: String?
    var notice: String?
    private(set) var noticeID: UUID?

    func reset() {
        request = nil
        loadError = nil
        actionError = nil
        notice = nil
        noticeID = nil
    }

    func showNotice(_ text: String) {
        notice = text
        noticeID = UUID()
    }

    func load<Value: Sendable>(hasSnapshot: Bool, connection: () -> SettingsConnection,
                               fetch: () async throws -> Value) async -> Value? {
        let scope = connection()
        guard scope.isRemote, !isLoading, !Task.isCancelled else { return nil }
        let id = UUID()
        request = id
        loadError = nil
        defer { if request == id { request = nil } }
        do {
            let value = try await fetch()
            guard !Task.isCancelled, request == id, scope == connection() else { return nil }
            return value
        } catch {
            guard !Task.isCancelled, request == id, scope == connection() else { return nil }
            if hasSnapshot { actionError = error.localizedDescription }
            else { loadError = error.localizedDescription }
            return nil
        }
    }
}

struct SettingsRefreshButton: View {
    let loading: Bool
    let disabled: Bool
    let refresh: @MainActor () async -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        Button {
            Haptics.tap()
            Task { await refresh() }
        } label: {
            if loading {
                ProgressView().controlSize(.small).tint(palette.secondary)
            } else {
                Image(systemName: "arrow.clockwise")
                    .foregroundStyle(disabled ? palette.faint : palette.ink)
            }
        }
        .disabled(disabled || loading)
        .accessibilityLabel(lang.t("Refresh", zh: "刷新"))
    }
}

struct SyncedSettingsList<Snapshot, Icon: View, Content: View>: View {
    let page: SettingsPageState
    let snapshot: Snapshot?
    let title: String
    let pairingHint: String
    let loadingTitle: String
    let failureTitle: String
    let saving: Bool
    let refresh: @MainActor () async -> Void
    @ViewBuilder let icon: () -> Icon
    @ViewBuilder let content: (Snapshot) -> Content

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        List {
            if !store.isRemote {
                Section {
                    VStack(spacing: 10) {
                        icon().foregroundStyle(palette.secondary).accessibilityHidden(true)
                        Text(lang.t("Pair Your Mac First", zh: "请先配对 Mac"))
                            .font(EloTypography.settingsTitle)
                            .tracking(EloTypography.settingsTitleTracking)
                            .foregroundStyle(palette.ink)
                        Text(pairingHint)
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(palette.secondary)
                            .lineSpacing(1.5)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 20)
                    .listRowBackground(palette.settingsCard)
                }
            } else if let snapshot {
                feedback
                content(snapshot)
            } else if let message = page.loadError {
                Section {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 14))
                                .foregroundStyle(palette.need).accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(failureTitle)
                                    .font(EloTypography.settingsRow)
                                    .tracking(EloTypography.settingsRowTracking)
                                    .foregroundStyle(palette.ink)
                                Text(message)
                                    .font(EloTypography.settingsSubtitle)
                                    .foregroundStyle(palette.secondary)
                                    .lineSpacing(1.5)
                            }
                        }
                        Button(lang.t("Retry", zh: "重试")) {
                            Haptics.tap()
                            Task { await refresh() }
                        }
                        .buttonStyle(PrimaryCapsuleStyle())
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(palette.settingsCard)
                }
            } else if page.isLoading {
                Section {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small).tint(palette.secondary)
                        Text(loadingTitle)
                            .font(EloTypography.settingsValue)
                            .foregroundStyle(palette.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 6)
                    .listRowBackground(palette.settingsCard)
                }
            }
        }
        .eloSettingsListChrome()
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                SettingsRefreshButton(loading: page.isLoading, disabled: !store.isRemote || saving, refresh: refresh)
            }
        }
        .refreshable { await refresh() }
        .task(id: page.noticeID) {
            guard let id = page.noticeID else { return }
            do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
            guard page.noticeID == id else { return }
            withAnimation(.easeOut(duration: 0.2)) { page.notice = nil }
        }
    }

    @ViewBuilder private var feedback: some View {
        if let notice = page.notice {
            Section {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 13))
                        .accessibilityHidden(true)
                    Text(notice)
                        .font(EloTypography.settingsSubtitle.weight(.medium))
                    Spacer(minLength: 8)
                }
                .foregroundStyle(palette.ok)
                .listRowBackground(palette.okBackground)
            }
        }
        if let error = page.actionError {
            Section {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: 13))
                        .foregroundStyle(palette.bad)
                        .accessibilityHidden(true)
                    Text(error)
                        .font(EloTypography.settingsSubtitle)
                        .foregroundStyle(palette.bad)
                        .lineSpacing(1.5)
                    Spacer(minLength: 8)
                    Button { page.actionError = nil } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(palette.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(lang.t("Dismiss", zh: "关闭"))
                }
                .listRowBackground(palette.badBackground)
            }
        }
    }
}

struct SettingsToggleRow: View {
    let disabled: Bool
    let title: String
    let caption: String
    let isOn: Binding<Bool>
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(EloTypography.settingsRow)
                    .tracking(EloTypography.settingsRowTracking)
                    .foregroundStyle(palette.ink)
                Text(caption)
                    .font(EloTypography.settingsSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineSpacing(1.5)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            Toggle("", isOn: isOn).labelsHidden().tint(palette.switchOn)
                .disabled(disabled).accessibilityLabel(title)
        }
        .padding(.vertical, 2)
        .listRowBackground(palette.settingsCard)
    }
}

enum SettingsTimestamp {
    static func parse(_ value: String) -> Date? {
        if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value) {
            return date
        }
        return try? Date.ISO8601FormatStyle().parse(value)
    }
}

/// Coalesce edits that haven't reached the Mac. Once a write is sent, wait
/// for it before sending the latest state so replies cannot reorder the saves.
@MainActor
final class DebouncedSettingsSave {
    private(set) var revision = 0
    private var pending: Task<Void, Never>?
    private var writing: Task<Void, Never>?
    var isBusy: Bool { pending != nil || writing != nil }

    func invalidate() {
        revision += 1
        pending?.cancel()
        pending = nil
        writing?.cancel()
        writing = nil
    }

    func schedule(after delay: Duration, save: @escaping @MainActor (Int) async -> Void) {
        pending?.cancel()
        revision += 1
        let edit = revision
        pending = Task {
            if delay > .zero {
                do { try await Task.sleep(for: delay) } catch { return }
            }
            await writing?.value
            guard !Task.isCancelled, edit == revision else { return }
            pending = nil
            writing = Task {
                guard !Task.isCancelled else { return }
                await save(edit)
                if !Task.isCancelled { writing = nil }
            }
        }
    }
}

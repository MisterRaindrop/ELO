import MoshiCore
import SwiftUI

func nonEmptyModelText(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
    return trimmed
}

// MARK: - Model Catalog Picker Sheet

struct ModelCatalogPickerSheet: View {
    let providerTitle: String
    let allowsClearOverride: Bool
    let selectedModel: String
    let catalog: MobilePluginModelCatalog?
    let isLoading: Bool
    let errorMessage: String?
    let onRefresh: () async -> Void
    let onSelect: (String) -> Void

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang
    @Environment(\.dismiss) private var dismiss

    @State private var query = ""

    private var filteredModels: [MobilePluginModelOption] {
        let all = catalog?.models ?? []
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return all }
        return all.filter { option in
            if option.id.lowercased().contains(needle) { return true }
            if let label = option.label, label.lowercased().contains(needle) { return true }
            return false
        }
    }

    private var trimmedSelectedModel: String {
        selectedModel.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        let matches = filteredModels
        let selectedID = trimmedSelectedModel
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass")
                            .foregroundStyle(palette.secondary)
                            .accessibilityHidden(true)
                        TextField(lang.t("Filter models…", zh: "筛选模型…"), text: $query)
                            .font(.subheadline)
                            .foregroundStyle(palette.ink)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled(true)
                        if !query.isEmpty {
                            Button {
                                query = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(palette.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .listRowBackground(palette.card)
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(palette.need)
                            .listRowBackground(palette.needBackground)
                    }
                }

                if allowsClearOverride {
                    Section {
                        Button {
                            onSelect("")
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(lang.t("Inherit Default Provider Model", zh: "沿用该供应商默认模型"))
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(palette.ink)
                                    Text(lang.t("Clear explicit override", zh: "清空指定模型覆盖"))
                                        .font(.caption)
                                        .foregroundStyle(palette.secondary)
                                }
                                Spacer(minLength: 8)
                                if selectedID.isEmpty {
                                    Image(systemName: "checkmark")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(palette.ink)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(palette.card)
                    }
                }

                Section {
                    if isLoading && (catalog?.models.isEmpty ?? true) {
                        HStack(spacing: 10) {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.secondary)
                            Text(lang.t("Fetching model catalog from Mac…", zh: "正在从 Mac 拉取模型列表…"))
                                .font(.footnote)
                                .foregroundStyle(palette.secondary)
                        }
                        .listRowBackground(palette.card)
                    } else if matches.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(query.isEmpty
                                 ? lang.t("No models available in catalog", zh: "暂无可用模型目录")
                                 : lang.t("No matching models", zh: "没有匹配的模型"))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(palette.ink)
                            Text(lang.t(
                                "You can refresh the catalog or type any model ID directly in the text field.",
                                zh: "可点击右上角刷新目录，或直接在输入框中手动填写模型名。"
                            ))
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                        }
                        .padding(.vertical, 6)
                        .listRowBackground(palette.card)
                    } else {
                        ForEach(matches, id: \.id) { option in
                            let selected = selectedID == option.id
                            let title = nonEmptyModelText(option.label) ?? option.id
                            Button {
                                onSelect(option.id)
                            } label: {
                                HStack(spacing: 10) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(title)
                                            .font(.subheadline.weight(selected ? .semibold : .regular))
                                            .foregroundStyle(palette.ink)
                                        if title != option.id {
                                            Text(option.id)
                                                .font(.caption.monospaced())
                                                .foregroundStyle(palette.secondary)
                                        }
                                    }
                                    Spacer(minLength: 8)
                                    if selected {
                                        Image(systemName: "checkmark")
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(palette.ink)
                                    }
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .listRowBackground(palette.card)
                        }
                    }
                } header: {
                    ListHeader(
                        title: lang.t("\(providerTitle) Models", zh: "\(providerTitle) 可选模型"),
                        detail: catalogHeaderDetail
                    )
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .tint(palette.ink)
            .navigationTitle(lang.t("Select Model", zh: "选择模型"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(lang.t("Cancel", zh: "取消")) {
                        dismiss()
                    }
                    .foregroundStyle(palette.ink)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Haptics.tap()
                        Task { await onRefresh() }
                    } label: {
                        if isLoading {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.secondary)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .foregroundStyle(palette.ink)
                        }
                    }
                    .disabled(isLoading)
                    .accessibilityLabel(lang.t("Refresh", zh: "刷新"))
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private var catalogHeaderDetail: String? {
        guard let catalog else { return nil }
        let count = "\(catalog.models.count)"
        if let fetchedAt = nonEmptyModelText(catalog.fetchedAt) {
            return "\(count) · \(shortTimestamp(fetchedAt))"
        }
        return count
    }


    private func shortTimestamp(_ iso: String) -> String {
        guard let date = SettingsTimestamp.parse(iso) else { return iso }
        return date.formatted(date: .omitted, time: .shortened)
    }
}

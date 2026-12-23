import SwiftUI
import MoshiCore

extension ProjectIconColor {
    func swiftUIColor(palette: Palette) -> Color {
        switch self {
        case .graphite: palette.secondary
        case .orange: palette.working
        case .blue: Palette.iconBlue
        case .green: palette.ok
        case .teal: .teal
        case .purple: palette.diffBadge
        case .indigo: .indigo
        case .red: palette.bad
        case .amber: palette.need
        case .pink: Palette.iconPink
        }
    }

    var label: String {
        switch self {
        case .graphite: "石墨"
        case .orange: "橙"
        case .blue: "蓝"
        case .green: "绿"
        case .teal: "青"
        case .purple: "紫"
        case .indigo: "靛"
        case .red: "红"
        case .amber: "琥珀"
        case .pink: "粉"
        }
    }
}

/// Renders a project's chosen icon (symbol / emoji / monogram) or deterministic auto-monogram.
struct ProjectIconBadge: View {
    let title: String
    let override: ProjectIconOverride?
    var size: CGFloat = 24
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        ProjectIconContent(title: title, override: override, size: size, palette: palette).equatable()
    }
}

private struct ProjectIconContent: View, Equatable {
    let title: String
    let override: ProjectIconOverride?
    let size: CGFloat
    let palette: Palette

    var body: some View {
        let radius = max(5, size * 0.28)
        switch override {
        case .symbol(let name, let color):
            let tint = color.swiftUIColor(palette: palette)
            Image(systemName: BotAvatar.symbol(name) ?? "folder")
                .font(.system(size: size * 0.54, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: size, height: size)
                .background(tint.opacity(0.12), in: .rect(cornerRadius: radius))
                .accessibilityHidden(true)

        case .emoji(let emoji):
            Text(emoji)
                .font(.system(size: size * 0.66))
                .frame(width: size, height: size)
                .background(palette.fill, in: .rect(cornerRadius: radius))
                .accessibilityHidden(true)

        case .monogram(let text, let color):
            monogramBadge(text: text, color: color, radius: radius)

        case nil:
            let auto = ProjectIconResolver.autoMonogram(for: title)
            monogramBadge(text: auto.text, color: auto.color, radius: radius)
        }
    }

    private func monogramBadge(text: String, color: ProjectIconColor, radius: CGFloat) -> some View {
        let tint = color.swiftUIColor(palette: palette)
        let fontScale: CGFloat = text.count > 1 ? 0.42 : 0.50
        return Text(text)
            .font(.system(size: size * fontScale, weight: .bold, design: .rounded))
            .foregroundStyle(tint)
            .frame(width: size, height: size)
            .background(tint.opacity(0.12), in: .rect(cornerRadius: radius))
            .accessibilityHidden(true)
    }
}

/// Picker sheet allowing users to customize a project's icon (Auto, Symbol, or Emoji).
struct ProjectIconPickerSheet: View {
    let projectID: String
    let projectTitle: String
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.dismiss) private var dismiss

    private static let columns = Array(repeating: GridItem(.flexible(), spacing: 10), count: 6)
    private static let symbolFont = Font.system(size: 18, weight: .medium)

    private enum Mode: String, CaseIterable {
        case auto = "自动"
        case symbol = "图标"
        case emoji = "表情"
    }

    @State private var mode: Mode = .auto
    @State private var selectedSymbol = "folder"
    @State private var selectedColor: ProjectIconColor = .graphite
    @State private var emojiText = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 14) {
                        ProjectIconBadge(title: projectTitle, override: previewOverride, size: 44)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(projectTitle).font(.headline).foregroundStyle(palette.ink)
                            Text("自定义项目图标与色标").font(.caption).foregroundStyle(palette.secondary)
                        }
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(palette.card)

                    Picker("类型", selection: $mode) {
                        ForEach(Mode.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(palette.card)
                }

                if mode == .symbol {
                    Section("色标") {
                        ScrollView(.horizontal) {
                            HStack(spacing: 10) {
                                ForEach(ProjectIconColor.allCases, id: \.self) { color in
                                    let tint = color.swiftUIColor(palette: palette)
                                    Button {
                                        Haptics.select()
                                        selectedColor = color
                                    } label: {
                                        Circle()
                                            .fill(tint)
                                            .frame(width: 28, height: 28)
                                            .overlay {
                                                if selectedColor == color {
                                                    Image(systemName: "checkmark")
                                                        .font(.caption2.weight(.bold))
                                                        .foregroundStyle(.white)
                                                }
                                            }
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(color.label)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                        .scrollIndicators(.hidden)
                        .listRowBackground(palette.card)
                    }

                    Section("符号") {
                        let tint = selectedColor.swiftUIColor(palette: palette)
                        LazyVGrid(columns: Self.columns, spacing: 10) {
                            ForEach(ProjectIconResolver.symbolKeys, id: \.self) { key in
                                let chosen = selectedSymbol == key
                                Button {
                                    Haptics.select()
                                    selectedSymbol = key
                                } label: {
                                    Image(systemName: BotAvatar.symbol(key) ?? "folder")
                                        .font(Self.symbolFont)
                                        .foregroundStyle(chosen ? tint : palette.ink)
                                        .frame(width: 40, height: 40)
                                        .background(chosen ? tint.opacity(0.16) : palette.fill, in: .rect(cornerRadius: 10))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 10)
                                                .strokeBorder(chosen ? tint : .clear, lineWidth: 1.5)
                                        )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.vertical, 6)
                        .listRowBackground(palette.card)
                    }
                } else if mode == .emoji {
                    Section("输入 Emoji") {
                        TextField("例如 🚀 或 🦀", text: $emojiText)
                            .font(.title2)
                            .listRowBackground(palette.card)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(palette.background)
            .navigationTitle("项目图标")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        var map = store.preferences.projectIcons ?? [:]
                        if let next = previewOverride {
                            map[projectID] = next
                        } else {
                            map.removeValue(forKey: projectID)
                        }
                        store.preferences.projectIcons = map.isEmpty ? nil : map
                        Haptics.success()
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .onAppear(perform: loadInitial)
        }
    }

    private var previewOverride: ProjectIconOverride? {
        switch mode {
        case .auto: return nil
        case .symbol: return .symbol(name: selectedSymbol, color: selectedColor)
        case .emoji:
            let trimmed = emojiText.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : .emoji(String(trimmed.prefix(2)))
        }
    }

    private func loadInitial() {
        switch store.preferences.projectIcons?[projectID] {
        case .symbol(let name, let color):
            mode = .symbol
            selectedSymbol = name
            selectedColor = color
        case .emoji(let emoji):
            mode = .emoji
            emojiText = emoji
        case .monogram(_, let color):
            mode = .auto
            selectedColor = color
        case nil:
            mode = .auto
            selectedColor = ProjectIconResolver.autoMonogram(for: projectTitle).color
        }
    }
}

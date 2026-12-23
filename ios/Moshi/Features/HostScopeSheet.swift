import SwiftUI
import MoshiCore

struct HostScopeSheet: View {
    let coordinator: NavigationCoordinator
    let topology: WorkspaceTopology

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        let selectedIDs = coordinator.selectedHostIDsForSheet(store: store)

        NavigationStack {
            List {
                Section {
                    Button {
                        coordinator.selectAllHosts(store: store)
                    } label: {
                        Text("全部 \(topology.hosts.count) 台")
                            .font(.footnote.weight(.semibold))
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(palette.fill)
                }
                Section {
                    ForEach(topology.hosts) { host in
                        hostRow(host, selected: selectedIDs.contains(host.id), selectedCount: selectedIDs.count)
                            .listRowBackground(palette.card)
                            .listRowSeparatorTint(palette.line)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(12)
            .contentMargins(.top, 8, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .background(WorkspaceBackground())
            .foregroundStyle(palette.ink)
            .navigationTitle("筛选服务器范围")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
        .tint(palette.link)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.background)
    }

    private func hostRow(_ host: Host, selected: Bool, selectedCount: Int) -> some View {
        let isLastSelection = selected && selectedCount == 1

        return HStack(spacing: 10) {
            Button {
                coordinator.toggleHostSelection(host.id, store: store)
            } label: {
                HostSelectionLabel(name: host.name, online: host.online, selected: selected,
                                   number: topology.hostNumber(for: host.id),
                                   projects: topology.projects(for: host.id).count, palette: palette)
                    .equatable()
                    .multilineTextAlignment(.leading)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLastSelection)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityHint(isLastSelection ? "至少保留一台服务器" : "")

            Button {
                coordinator.setSoloHost(host.id)
                dismiss()
            } label: {
                Text("临时只看")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.link)
                    .fixedSize()
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(palette.runBackground, in: .rect(cornerRadius: 8))
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("临时只看 \(host.name)")
        }
    }
}

private struct HostSelectionLabel: View, Equatable {
    let name: String
    let online: Bool
    let selected: Bool
    let number: String
    let projects: Int
    let palette: Palette

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                .font(.system(size: 19, weight: .medium))
                .foregroundStyle(selected ? palette.link : palette.secondary)
                .frame(width: 20)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(name).font(.subheadline.weight(.semibold)).lineLimit(2)
                    ServerHostNumberBadge(number: number)
                }
                Text("\(online ? "在线" : "离线") · \(projects) 个项目")
                    .font(.caption).foregroundStyle(palette.secondary).lineLimit(2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

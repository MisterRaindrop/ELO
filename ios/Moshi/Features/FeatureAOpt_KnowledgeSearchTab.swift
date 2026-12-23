import SwiftUI
import MoshiCore

struct KnowledgeSearchTab: View {
    let search: KnowledgeSearchState
    @Binding var searchQuery: String
    @Binding var includeDrafts: Bool
    let onSearch: () -> Void
    let onOpen: @MainActor (MobileKnowledgeEntry) async -> Void
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    private var trimmedSearchQuery: String { searchQuery.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Button {
                    Haptics.select()
                    includeDrafts.toggle()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: includeDrafts ? "checkmark.circle.fill" : "circle")
                            .font(.caption.weight(.semibold))
                        Text(lang.t("Include Drafts", zh: "包含待审核草稿"))
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(includeDrafts ? palette.onAccent : palette.ink2)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(includeDrafts ? palette.accent : palette.fill, in: Capsule())
                    .overlay(
                        Capsule().strokeBorder(includeDrafts ? .clear : palette.line, lineWidth: 0.5)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(includeDrafts ? [.isSelected] : [])

                Spacer(minLength: 8)

                if search.isSearching {
                    HStack(spacing: 6) {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(palette.secondary)
                        Text(lang.t("Searching…", zh: "检索中…"))
                            .font(.caption)
                            .foregroundStyle(palette.secondary)
                    }
                } else if search.hasSearched && !trimmedSearchQuery.isEmpty {
                    Text(lang.t("\(search.results.count) results", zh: "\(search.results.count) 条结果"))
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                }
            }

            if let searchError = search.error {
                searchErrorCard(searchError)
            } else if trimmedSearchQuery.isEmpty {
                searchPromptCard
            } else if search.isSearching && search.results.isEmpty {
                searchLoadingCard
            } else if search.hasSearched && search.results.isEmpty {
                searchEmptyCard
            } else {
                ForEach(search.results) { entry in
                    KnowledgeSearchResultCard(entry: entry) {
                        Haptics.tap()
                        Task { await onOpen(entry) }
                    }
                }
            }
        }
    }

    private var searchPromptCard: some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        let quickTerms: [(String, String)] = [
            (lang.t("Experience", zh: "经验"), lang.t("experience", zh: "经验")),
            ("Skill", "skill"),
            (lang.t("Rule", zh: "规则"), lang.t("rule", zh: "规则")),
        ]

        return VStack(spacing: 12) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 28, weight: .regular))
                .foregroundStyle(palette.secondary)
                .accessibilityHidden(true)
            Text(lang.t("Search Knowledge Base", zh: "检索知识库"))
                .font(.headline)
                .foregroundStyle(palette.ink)
            Text(lang.t(
                "Use the search bar above to find stored lessons, skills, and rules by title, tags, or content.",
                zh: "在顶部搜索栏输入关键词，即时检索已入库的经验、Skill、规则与标签。"
            ))
            .font(.footnote)
            .foregroundStyle(palette.secondary)
            .multilineTextAlignment(.center)

            HStack(spacing: 8) {
                ForEach(quickTerms, id: \.1) { item in
                    Button {
                        Haptics.tap()
                        searchQuery = item.1
                        onSearch()
                    } label: {
                        Text(item.0)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(palette.fill, in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.top, 2)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .padding(.horizontal, 16)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private var searchLoadingCard: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
                .tint(palette.secondary)
            Text(lang.t("Searching Mac knowledge base…", zh: "正在检索 Mac 知识库…"))
                .font(.subheadline)
                .foregroundStyle(palette.secondary)
            Spacer(minLength: 8)
        }
        .padding(16)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private var searchEmptyCard: some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        return VStack(spacing: 10) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 28, weight: .regular))
                .foregroundStyle(palette.secondary)
                .accessibilityHidden(true)
            Text(lang.t("No Matching Entries", zh: "未找到匹配条目"))
                .font(.headline)
                .foregroundStyle(palette.ink)
            Text(includeDrafts
                ? lang.t("Try different keywords or shorter terms.", zh: "可以尝试更换关键词或缩短搜索词。")
                : lang.t("Try different keywords, or enable Include Drafts above.", zh: "可以尝试更换关键词，或开启上方「包含待审核草稿」。"))
                .font(.footnote)
                .foregroundStyle(palette.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .padding(.horizontal, 16)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }

    private func searchErrorCard(_ message: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(palette.need)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(lang.t("Search Failed", zh: "检索失败"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    Text(message)
                        .font(.footnote)
                        .foregroundStyle(palette.secondary)
                }
            }
            Button {
                Haptics.tap()
                onSearch()
            } label: {
                Text(lang.t("Retry Search", zh: "重试检索"))
            }
            .buttonStyle(SecondaryCapsuleStyle())
        }
        .padding(16)
        .background(palette.card, in: shape)
        .overlay(shape.strokeBorder(palette.line, lineWidth: 0.5))
    }
}

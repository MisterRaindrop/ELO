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
                    HStack(spacing: 5) {
                        Image(systemName: includeDrafts ? "checkmark.circle.fill" : "circle")
                            .font(.system(size: 11.5, weight: .medium))
                        Text(lang.t("Include Drafts", zh: "包含待审核草稿"))
                            .font(KnowledgeTypography.pill)
                    }
                    .foregroundStyle(includeDrafts ? palette.onAccent : palette.ink2)
                    .padding(.horizontal, 12)
                    .frame(height: 30)
                    .background(includeDrafts ? palette.accent : palette.fill, in: Capsule())
                    .contentShape(Capsule())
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
                            .font(EloTypography.settingsSubtitle)
                            .foregroundStyle(palette.secondary)
                    }
                } else if search.hasSearched && !trimmedSearchQuery.isEmpty {
                    Text(lang.t("\(search.results.count) results", zh: "\(search.results.count) 条结果"))
                        .font(EloTypography.settingsSubtitle)
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                }
            }
            .padding(.trailing, 4)

            if let searchError = search.error {
                searchErrorCard(searchError)
            } else if trimmedSearchQuery.isEmpty {
                searchPromptCard
            } else if search.isSearching && search.results.isEmpty {
                searchLoadingCard
            } else if search.hasSearched && search.results.isEmpty {
                searchEmptyCard
            } else if !search.results.isEmpty {
                LazyVStack(spacing: 0) {
                    ForEach(search.results) { entry in
                        KnowledgeSearchResultCard(entry: entry) {
                            Haptics.tap()
                            Task { await onOpen(entry) }
                        }
                        .knowledgeRowDivider(isLast: entry.id == search.results.last?.id)
                    }
                }
                .knowledgeCardSurface()
            }
        }
    }

    private var searchPromptCard: some View {
        let quickTerms: [(String, String)] = [
            (lang.t("Experience", zh: "经验"), lang.t("experience", zh: "经验")),
            ("Skill", "skill"),
            (lang.t("Rule", zh: "规则"), lang.t("rule", zh: "规则")),
        ]

        return VStack(spacing: 6) {
            EloLineIcon(kind: .search, size: 22, lineWidth: 1.7)
                .foregroundStyle(palette.muted)
                .padding(.bottom, 2)
            Text(lang.t("Search Knowledge Base", zh: "检索知识库"))
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
            EloSettingsSectionFooter(lang.t(
                "Use the search bar above to find stored lessons, skills, and rules by title, tags, or content.",
                zh: "在顶部搜索栏输入关键词，即时检索已入库的经验、Skill、规则与标签。"
            ))
            .multilineTextAlignment(.center)

            HStack(spacing: 7) {
                ForEach(quickTerms, id: \.1) { item in
                    Button {
                        Haptics.tap()
                        searchQuery = item.1
                        onSearch()
                    } label: {
                        Text(item.0)
                            .font(KnowledgeTypography.pill)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 12)
                            .frame(height: 28)
                            .background(palette.fill, in: Capsule())
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.top, 8)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
        .padding(.horizontal, 16)
        .knowledgeCardSurface()
    }

    private var searchLoadingCard: some View {
        HStack(spacing: 9) {
            ProgressView()
                .controlSize(.small)
                .tint(palette.secondary)
            Text(lang.t("Searching Mac knowledge base…", zh: "正在检索 Mac 知识库…"))
                .font(EloTypography.settingsValue)
                .foregroundStyle(palette.secondary)
            Spacer(minLength: 8)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
        .knowledgeCardSurface()
    }

    private var searchEmptyCard: some View {
        VStack(spacing: 6) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 22, weight: .regular))
                .foregroundStyle(palette.muted)
                .padding(.bottom, 2)
                .accessibilityHidden(true)
            Text(lang.t("No Matching Entries", zh: "未找到匹配条目"))
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
            EloSettingsSectionFooter(includeDrafts
                ? lang.t("Try different keywords or shorter terms.", zh: "可以尝试更换关键词或缩短搜索词。")
                : lang.t("Try different keywords, or enable Include Drafts above.", zh: "可以尝试更换关键词，或开启上方「包含待审核草稿」。"))
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 26)
        .padding(.horizontal, 16)
        .knowledgeCardSurface()
    }

    private func searchErrorCard(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(palette.need)
                    .padding(.top, 1.5)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(lang.t("Search Failed", zh: "检索失败"))
                        .font(EloTypography.settingsRow)
                        .tracking(EloTypography.settingsRowTracking)
                        .foregroundStyle(palette.ink)
                    Text(message)
                        .font(EloTypography.settingsValue)
                        .lineSpacing(1.5)
                        .foregroundStyle(palette.secondary)
                }
            }
            Button {
                Haptics.tap()
                onSearch()
            } label: {
                Text(lang.t("Retry Search", zh: "重试检索"))
                    .font(EloTypography.settingsButton)
            }
            .buttonStyle(SecondaryCapsuleStyle())
        }
        .padding(16)
        .knowledgeCardSurface()
    }
}

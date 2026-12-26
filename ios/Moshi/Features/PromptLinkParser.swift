import Foundation
import MoshiCore
import Observation
import SwiftUI
import UIKit

// MARK: - Models

struct PromptLinkDraft: Equatable, Sendable {
    enum Kind: String, Equatable, Sendable {
        case new
        case thread
    }

    let kind: Kind
    let prompt: String?
    let repo: String?
    let pr: String?
    let provider: String?
    let model: String?
    let environmentId: String?
    let threadId: String?
    let hadInvisibleChars: Bool
    let strippedCharCount: Int
    let warnings: [String]

    /// Composes a reviewable prefill prompt text (never auto-sent).
    var prefillPromptText: String {
        var lines: [String] = []
        if let repo, !repo.isEmpty { lines.append("Repo: \(repo)") }
        if let pr, !pr.isEmpty { lines.append("PR: \(pr)") }
        if let prompt, !prompt.isEmpty {
            if !lines.isEmpty { lines.append("") }
            lines.append(prompt)
        }
        return lines.joined(separator: "\n")
    }
}

enum PromptLinkError: LocalizedError, Equatable, Sendable {
    case unsupportedScheme(String)
    case invalidURL
    case invalidRoute
    case promptTooLong(count: Int, limit: Int)
    case missingPromptAndPR
    case untrustedRepoReference
    case untrustedPRReference

    var errorDescription: String? {
        switch self {
        case .unsupportedScheme:
            "Expected an elo://, http://, or https:// prompt link."
        case .invalidURL:
            "Prompt link URL is malformed or contains unsupported credentials."
        case .invalidRoute:
            "Expected /new or /threads/<environment>/<thread>."
        case .promptTooLong(_, let limit):
            "Prompt exceeds \(limit.formatted()) characters."
        case .missingPromptAndPR:
            "Provide a prompt or a pull request."
        case .untrustedRepoReference:
            "Use an owner/name repository or a repository URL on an allowed forge host."
        case .untrustedPRReference:
            "Use an owner/name/number pull request or a pull request URL on an allowed forge host."
        }
    }
}

// MARK: - Parser (mirrors src/shared/prompt-links.ts security contract)

enum PromptLinkParser {
    static let maxPromptChars = 8_000
    static let allowedForgeHosts: [String] = [
        "github.com",
        "gitlab.com",
        "bitbucket.org",
        "codeberg.org",
    ]

    private static let twoPartStrictHosts: Set<String> = [
        "github.com",
        "bitbucket.org",
        "codeberg.org",
    ]

    private static let encodedInvisibleRegex = try! NSRegularExpression(
        pattern: #"%e2%80%(?:8[b-f]|a[a-e])|%e2%81%a[0-9a-f]|%ef%bb%bf|%f3%a0%8[01]%[89ab][0-9a-f]"#,
        options: [.caseInsensitive]
    )

    private static let repoPartRegex = try! NSRegularExpression(
        pattern: #"^[A-Za-z0-9_.-]+$"#
    )

    private static let prNumberRegex = try! NSRegularExpression(
        pattern: #"^0*[1-9]\d*$"#
    )

    static func parse(_ url: URL, extraAllowedHosts: [String] = []) -> Result<PromptLinkDraft, PromptLinkError> {
        parse(url.absoluteString, extraAllowedHosts: extraAllowedHosts)
    }

    static func parse(_ rawURL: String, extraAllowedHosts: [String] = []) -> Result<PromptLinkDraft, PromptLinkError> {
        var strippedCharCount = 0

        let withoutRawInvisible = stripInvisibleScalars(rawURL, count: &strippedCharCount)
        let cleaned = stripEncodedInvisible(withoutRawInvisible, count: &strippedCharCount)
            .trimmingCharacters(in: .whitespacesAndNewlines)

        // Reject unsupported schemes explicitly (e.g. javascript:, data:, file:).
        guard let schemeEnd = cleaned.firstIndex(of: ":") else {
            return .failure(.invalidURL)
        }
        let rawScheme = String(cleaned[..<schemeEnd]).lowercased()
        guard rawScheme == "elo" || rawScheme == "http" || rawScheme == "https" else {
            return .failure(.unsupportedScheme(rawScheme))
        }
        let afterScheme = cleaned[cleaned.index(after: schemeEnd)...]
        guard afterScheme.hasPrefix("//") else {
            return .failure(.invalidURL)
        }

        guard let components = URLComponents(string: cleaned),
              let scheme = components.scheme?.lowercased(),
              scheme == "elo" || scheme == "http" || scheme == "https" else {
            return .failure(.invalidURL)
        }
        if components.user != nil || components.password != nil || (scheme == "elo" && components.port != nil) {
            return .failure(.invalidURL)
        }
        if scheme != "elo", (components.host ?? "").isEmpty {
            return .failure(.invalidURL)
        }

        guard let route = readRoute(components: components, scheme: scheme) else {
            return .failure(.invalidRoute)
        }

        var prompt: String?
        var repo: String?
        var pr: String?
        var provider: String?
        var model: String?
        var ignoredUnsafeParameter = false

        for (rawKey, rawValue) in parseQueryPairs(from: components) {
            let key = stripInvisibleScalars(rawKey, count: &strippedCharCount)
            let value = stripInvisibleScalars(rawValue, count: &strippedCharCount)
            let lowerKey = key.lowercased()
            if lowerKey == "autosend" || lowerKey == "yolo" {
                ignoredUnsafeParameter = true
                continue
            }
            switch key {
            case "prompt" where prompt == nil:
                prompt = value
            case "repo" where repo == nil:
                repo = stripEncodedInvisible(value, count: &strippedCharCount)
            case "pr" where pr == nil:
                pr = stripEncodedInvisible(value, count: &strippedCharCount)
            case "provider" where provider == nil:
                provider = value
            case "model" where model == nil:
                model = value
            default:
                break
            }
        }

        if let count = prompt?.count, count > maxPromptChars {
            return .failure(.promptTooLong(count: count, limit: maxPromptChars))
        }
        let hasPrompt = prompt.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
        let hasPR = pr.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
        if !hasPrompt && !hasPR {
            return .failure(.missingPromptAndPR)
        }

        var allowedHosts = Set(allowedForgeHosts)
        for extra in extraAllowedHosts {
            let normalized = extra.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !normalized.isEmpty {
                allowedHosts.insert(normalized)
            }
        }

        if let repo, !isValidForgeReference(repo, isPR: false, allowedHosts: allowedHosts) {
            return .failure(.untrustedRepoReference)
        }
        if let pr, !isValidForgeReference(pr, isPR: true, allowedHosts: allowedHosts) {
            return .failure(.untrustedPRReference)
        }

        var warnings: [String] = []
        if strippedCharCount > 0 {
            let noun = strippedCharCount == 1 ? "character" : "characters"
            warnings.append("Removed \(strippedCharCount) invisible Unicode \(noun). Review the draft before sending.")
        }
        if ignoredUnsafeParameter {
            warnings.append("Ignored autoSend or yolo. Prompt links only prefill drafts.")
        }

        return .success(PromptLinkDraft(
            kind: route.kind,
            prompt: prompt,
            repo: repo,
            pr: pr,
            provider: provider,
            model: model,
            environmentId: route.environmentId,
            threadId: route.threadId,
            hadInvisibleChars: strippedCharCount > 0,
            strippedCharCount: strippedCharCount,
            warnings: warnings
        ))
    }

    /// Returns true if the URL looks like a prompt link meant for `PromptLinkParser`
    /// (`elo://...` or `http(s)://<host>/new` or `http(s)://<host>/threads/<env>/<thread>`).
    static func canClaim(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        if scheme == "elo" { return true }
        guard scheme == "http" || scheme == "https" else { return false }
        let parts = url.path.split(separator: "/")
        return parts == ["new"] || (parts.count == 3 && parts[0] == "threads")
    }

    // MARK: - Invisible Unicode Stripping

    static func isInvisibleScalar(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x200B...0x200F,
             0x202A...0x202E,
             0x2060...0x206F,
             0xFEFF,
             0xE0000...0xE007F:
            return true
        default:
            return false
        }
    }

    private static func stripInvisibleScalars(_ input: String, count: inout Int) -> String {
        let scalars = input.unicodeScalars
        guard let first = scalars.firstIndex(where: isInvisibleScalar) else { return input }
        var result = String.UnicodeScalarView(scalars[..<first])
        for scalar in scalars[first...] {
            if isInvisibleScalar(scalar) {
                count += 1
            } else {
                result.append(scalar)
            }
        }
        return String(result)
    }

    private static func stripEncodedInvisible(_ input: String, count: inout Int) -> String {
        let range = NSRange(input.startIndex..<input.endIndex, in: input)
        guard input.contains("%") else { return input }
        let result = NSMutableString(string: input)
        count += encodedInvisibleRegex.replaceMatches(in: result, range: range, withTemplate: "")
        return result as String
    }

    // MARK: - Route & Query Parsing

    private struct Route {
        let kind: PromptLinkDraft.Kind
        let environmentId: String?
        let threadId: String?
    }

    private static func readRoute(components: URLComponents, scheme: String) -> Route? {
        var rawPath = components.percentEncodedPath
        if rawPath.hasSuffix("/") {
            rawPath.removeLast()
        }
        var parts: [String] = []
        if scheme == "elo" {
            guard let host = components.host?.lowercased(), !host.isEmpty else { return nil }
            parts.append(host)
        }
        if !rawPath.isEmpty {
            let trimmed = rawPath.hasPrefix("/") ? String(rawPath.dropFirst()) : rawPath
            if !trimmed.isEmpty {
                parts.append(contentsOf: trimmed.split(separator: "/", omittingEmptySubsequences: false).map(String.init))
            }
        }

        if parts.count == 1 && parts[0] == "new" {
            return Route(kind: .new, environmentId: nil, threadId: nil)
        }
        guard parts.count == 3 && parts[0] == "threads",
              let envId = parts[1].removingPercentEncoding,
              let threadId = parts[2].removingPercentEncoding,
              isValidIdentifier(envId),
              isValidIdentifier(threadId) else {
            return nil
        }
        return Route(kind: .thread, environmentId: envId, threadId: threadId)
    }

    private static func isValidIdentifier(_ value: String) -> Bool {
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              value != ".", value != ".." else { return false }
        return !value.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
    }

    private static func parseQueryPairs(from components: URLComponents) -> [(String, String)] {
        guard let encodedQuery = components.percentEncodedQuery, !encodedQuery.isEmpty else {
            return []
        }
        return encodedQuery.split(separator: "&", omittingEmptySubsequences: true).compactMap { pair in
            let pieces = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let rawValuePart = pieces.count > 1 ? pieces[1] : ""
            let keyPlusDecoded = String(pieces[0]).replacingOccurrences(of: "+", with: " ")
            let valuePlusDecoded = String(rawValuePart).replacingOccurrences(of: "+", with: " ")
            guard let key = keyPlusDecoded.removingPercentEncoding,
                  let value = valuePlusDecoded.removingPercentEncoding else {
                return nil
            }
            return (key, value)
        }
    }

    // MARK: - Forge Reference Validation

    private static func isValidRepoPath(_ parts: [String]) -> Bool {
        guard parts.count >= 2 else { return false }
        return parts.allSatisfy { part in
            part != "." && part != ".." && matches(repoPartRegex, part)
        }
    }

    private static func isValidForgeReference(_ raw: String, isPR: Bool, allowedHosts: Set<String>) -> Bool {
        if !raw.contains("://") {
            let parts = raw.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
            if !isPR {
                return parts.count == 2 && isValidRepoPath(parts)
            }
            return parts.count == 3 && isValidRepoPath(Array(parts.prefix(2))) && matches(prNumberRegex, parts[2])
        }

        guard let components = URLComponents(string: raw),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              components.user == nil,
              components.password == nil,
              let hostname = components.host?.lowercased(), !hostname.isEmpty else {
            return false
        }

        let hostWithPort: String
        if let port = components.port,
           !((scheme == "http" && port == 80) || (scheme == "https" && port == 443)) {
            hostWithPort = "\(hostname):\(port)"
        } else {
            hostWithPort = hostname
        }
        guard allowedHosts.contains(hostWithPort) else {
            return false
        }

        var rawPath = components.percentEncodedPath
        if rawPath.hasSuffix("/") {
            rawPath.removeLast()
        }
        guard rawPath.hasPrefix("/") else { return false }
        let rawParts = String(rawPath.dropFirst()).split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        var parts: [String] = []
        parts.reserveCapacity(rawParts.count)
        for segment in rawParts {
            guard let decoded = segment.removingPercentEncoding else { return false }
            parts.append(decoded)
        }

        if isPR {
            guard let number = parts.popLast(), matches(prNumberRegex, number),
                  let marker = parts.popLast() else {
                return false
            }
            if marker == "merge_requests" && parts.last == "-" {
                _ = parts.popLast()
            } else if marker != "pull" && marker != "pulls" && marker != "pull-requests" {
                return false
            }
        }

        if twoPartStrictHosts.contains(hostname) && parts.count != 2 {
            return false
        }
        return isValidRepoPath(parts)
    }

    private static func matches(_ regex: NSRegularExpression, _ value: String) -> Bool {
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        return regex.firstMatch(in: value, options: [], range: range) != nil
    }
}

// MARK: - Inbox State & Reviewable Banner (never auto-sends)

@Observable @MainActor final class PromptLinkInbox {
    static let shared = PromptLinkInbox()

    private(set) var pendingDraft: PromptLinkDraft?
    private(set) var lastRejectionMessage: String?

    @discardableResult
    func handle(_ url: URL, extraAllowedHosts: [String] = []) -> Bool {
        guard PromptLinkParser.canClaim(url) else { return false }
        switch PromptLinkParser.parse(url, extraAllowedHosts: extraAllowedHosts) {
        case .success(let draft):
            pendingDraft = draft
            lastRejectionMessage = nil
        case .failure(let error):
            pendingDraft = nil
            lastRejectionMessage = error.localizedDescription
        }
        return true
    }

    func dismiss() {
        pendingDraft = nil
        lastRejectionMessage = nil
    }
}

/// Top overlay banner rendered in `AppRoot` when an incoming `elo://` prompt link
/// populates a reviewable draft (or is rejected). Strictly prefill-only; never auto-sends.
struct PendingPromptLinkBanner: View {
    @Environment(WorkspaceStore.self) private var workspace
    var inbox: PromptLinkInbox = .shared

    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        VStack(spacing: 8) {
            if let draft = inbox.pendingDraft {
                draftCard(draft)
                    .padding(.horizontal, 14)
                    .padding(.top, 6)
                    .transition(.move(edge: .top).combined(with: .opacity))
            } else if let rejection = inbox.lastRejectionMessage {
                rejectionCard(rejection)
                    .padding(.horizontal, 14)
                    .padding(.top, 6)
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.spring(response: 0.32, dampingFraction: 0.86), value: inbox.pendingDraft)
        .animation(.spring(response: 0.32, dampingFraction: 0.86), value: inbox.lastRejectionMessage)
    }

    private func draftCard(_ draft: PromptLinkDraft) -> some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let title: String = switch draft.kind {
        case .new:
            lang.t("Prompt Link Draft", zh: "Prompt 链接草稿（待确认）")
        case .thread:
            lang.t(
                "Thread Draft · \(draft.threadId ?? "")",
                zh: "会话草稿 · \(draft.threadId ?? "")"
            )
        }

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "link.badge.plus")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(draft.hadInvisibleChars ? palette.need : palette.ink)
                    .accessibilityHidden(true)

                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                Spacer(minLength: 6)

                Button {
                    inbox.dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 28, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(lang.t("Dismiss prompt draft", zh: "关闭草稿提示"))
                .accessibilityIdentifier("promptLink.dismiss")
            }

            if !draft.warnings.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(draft.warnings, id: \.self) { warning in
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.caption2)
                                .foregroundStyle(palette.need)
                                .padding(.top, 2)
                                .accessibilityHidden(true)
                            Text(warning)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(palette.need)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(palette.needBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityIdentifier("promptLink.warningBanner")
            }

            let preview = draft.prefillPromptText
            if !preview.isEmpty {
                Text(preview)
                    .font(.footnote)
                    .foregroundStyle(palette.ink2)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(palette.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            HStack(spacing: 8) {
                Button {
                    UIPasteboard.general.string = preview
                    Haptics.success()
                } label: {
                    Text(lang.t("Copy Draft", zh: "复制草稿"))
                        .font(.caption.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .foregroundStyle(palette.ink)
                        .background(palette.fill, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("promptLink.copy")

                Button {
                    Haptics.tap()
                    openPrefill(for: draft)
                } label: {
                    Text(lang.t("Review in Composer", zh: "载入草稿（不自动发送）"))
                        .font(.caption.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .foregroundStyle(palette.onAccent)
                        .background(palette.accent, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("promptLink.openDraft")
            }
        }
        .padding(12)
        .background(.ultraThinMaterial, in: shape)
        .background(palette.card.opacity(0.92), in: shape)
        .overlay(shape.strokeBorder(draft.hadInvisibleChars ? palette.needLine : palette.line, lineWidth: 0.75))
        .shadow(color: palette.shadow, radius: 10, y: 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("promptLink.banner")
    }

    private func rejectionCard(_ message: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return HStack(spacing: 10) {
            Image(systemName: "hand.raised.fill")
                .font(.subheadline)
                .foregroundStyle(palette.bad)
                .accessibilityHidden(true)
            Text(message)
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.bad)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                inbox.dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.bad)
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial, in: shape)
        .background(palette.badBackground.opacity(0.85), in: shape)
        .overlay(shape.strokeBorder(palette.bad.opacity(0.32), lineWidth: 0.75))
        .accessibilityIdentifier("promptLink.rejectedBanner")
    }

    private func openPrefill(for draft: PromptLinkDraft) {
        let prefill = draft.prefillPromptText
        switch draft.kind {
        case .new:
            MoshiDeepLinkRouter.shared.enqueue(.newTask(hostID: nil, worktreePath: nil, prompt: prefill))
        case .thread:
            if let threadId = draft.threadId, !threadId.isEmpty {
                if !prefill.isEmpty, let scope = workspace.conversationScope(threadId) {
                    DraftPersistenceHelper.shared.save(prefill, for: .scoped(.chat, scope))
                }
                MoshiDeepLinkRouter.shared.enqueue(.session(id: threadId))
            }
        }
        inbox.dismiss()
    }
}

import Combine
import Foundation
import MoshiCore

// MARK: - Guest Link Wire Models (matching crates/elo-mobile/src/guest_links.rs)

enum GuestMessageStatus: String, Codable, Equatable, Sendable {
    case pending
    case approved
    case dismissed
}

struct GuestAttachmentMeta: Codable, Equatable, Identifiable, Sendable {
    let name: String
    let sizeBytes: UInt64
    let mimeType: String?

    var id: String { "\(name):\(sizeBytes):\(mimeType ?? "")" }

    init(name: String, sizeBytes: UInt64, mimeType: String? = nil) {
        self.name = name
        self.sizeBytes = sizeBytes
        self.mimeType = mimeType
    }
}

struct PendingGuestMessage: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let linkId: String
    let threadId: String
    let authorName: String?
    let text: String
    let attachments: [GuestAttachmentMeta]
    let receivedAt: Int64
    let status: GuestMessageStatus
    var transcriptIdentity: String? = nil
}

struct CreatedGuestLink: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let token: String
    let sharePath: String
    let expiresAt: Int64
}

/// Active guest link summary returned by `GET /v1/guest/links`.
/// Raw bearer tokens are never returned after initial creation.
struct ActiveGuestLink: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let threadId: String
    let createdAt: Int64
    let expiresAt: Int64
    let revoked: Bool
    let viewerConnected: Bool
    let pendingMessages: [PendingGuestMessage]
}

// MARK: - Errors & Transport

enum GuestLinksError: LocalizedError, Equatable, Sendable {
    case invalidBaseURL
    case invalidIdentifier
    case unauthorized
    case forbidden
    case notFound
    case expired
    case alreadyReviewed
    case invalidRequest(String)
    case unavailable
    case http(statusCode: Int, message: String)
    case invalidResponse

    var errorDescription: String? {
        switch self {
        case .invalidBaseURL:
            "Guest link server URL is invalid."
        case .invalidIdentifier:
            "Guest link or message ID is invalid."
        case .unauthorized:
            "Device authorization expired or invalid."
        case .forbidden:
            "Guest link management requires full control."
        case .notFound:
            "Guest link or message not found."
        case .expired:
            "Guest link has expired."
        case .alreadyReviewed:
            "Guest message has already been reviewed."
        case .invalidRequest(let message):
            message.isEmpty ? "Invalid guest link request." : message
        case .unavailable:
            "Guest link service is temporarily unavailable."
        case .http(let statusCode, let message):
            message.isEmpty ? "Guest link request failed (HTTP \(statusCode))." : message
        case .invalidResponse:
            "Unable to decode guest link server response."
        }
    }
}

protocol GuestLinksHTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

struct URLSessionGuestLinksTransport: GuestLinksHTTPTransport {
    let session: URLSession

    init(session: URLSession = .shared) {
        self.session = session
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw GuestLinksError.invalidResponse
        }
        return (data, http)
    }
}

struct MacClientGuestLinksTransport: GuestLinksHTTPTransport {
    let macClient: MacClient

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let isRead = (request.httpMethod ?? "GET") == "GET"
        return try await macClient.sendRawRequest(request, replaySafe: isRead)
    }
}

// MARK: - HTTP Client

struct GuestLinksClient: Sendable {
    let baseURL: URL
    let bearerToken: String
    let transport: any GuestLinksHTTPTransport
    let requestTimeout: TimeInterval

    private static let pathSegmentAllowed = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    )

    init(
        baseURL: URL,
        bearerToken: String,
        session: URLSession = .shared,
        requestTimeout: TimeInterval = 20
    ) {
        self.init(baseURL: baseURL, bearerToken: bearerToken,
                  transport: URLSessionGuestLinksTransport(session: session), requestTimeout: requestTimeout)
    }

    init(
        baseURL: URL,
        bearerToken: String,
        transport: any GuestLinksHTTPTransport,
        requestTimeout: TimeInterval = 20
    ) {
        self.baseURL = baseURL
        self.bearerToken = bearerToken
        self.transport = transport
        self.requestTimeout = requestTimeout
    }

    init(macClient: MacClient, requestTimeout: TimeInterval = 20) {
        self.init(baseURL: macClient.credentials.baseURL, bearerToken: macClient.credentials.token,
                  transport: MacClientGuestLinksTransport(macClient: macClient), requestTimeout: requestTimeout)
    }

    func shareURL(for created: CreatedGuestLink) -> URL? {
        let trimmed = created.sharePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let absolute = URL(string: trimmed), let scheme = absolute.scheme?.lowercased(),
           scheme == "http" || scheme == "https" {
            return absolute
        }
        let normalized = trimmed.hasPrefix("/") ? trimmed : "/\(trimmed)"
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        components?.path = normalized
        components?.query = nil
        components?.fragment = nil
        return components?.url
    }

    func createLink(threadId: String) async throws -> CreatedGuestLink {
        let trimmed = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed == threadId else {
            throw GuestLinksError.invalidRequest("Invalid guest thread ID")
        }
        struct CreateBody: Encodable {
            let threadId: String
        }
        let body = try JSONEncoder().encode(CreateBody(threadId: threadId))
        let request = try makeRequest(method: "POST", path: "/v1/guest/links", body: body)
        let (data, response) = try await transport.send(request)
        try validate(response: response, data: data, acceptedStatuses: [200, 201])
        return try decode(CreatedGuestLink.self, from: data)
    }

    func listLinks() async throws -> [ActiveGuestLink] {
        let request = try makeRequest(method: "GET", path: "/v1/guest/links")
        let (data, response) = try await transport.send(request)
        try validate(response: response, data: data, acceptedStatuses: [200])
        return try decode([ActiveGuestLink].self, from: data)
    }

    func revokeLink(id: String) async throws {
        let segment = try encodePathSegment(id)
        let request = try makeRequest(method: "DELETE", path: "/v1/guest/links/\(segment)")
        let (data, response) = try await transport.send(request)
        try validate(response: response, data: data, acceptedStatuses: [200, 204])
    }

    func approveMessage(id: String) async throws -> PendingGuestMessage {
        let segment = try encodePathSegment(id)
        let request = try makeRequest(method: "POST", path: "/v1/guest/messages/\(segment)/approve")
        let (data, response) = try await transport.send(request)
        try validate(response: response, data: data, acceptedStatuses: [200])
        return try decode(PendingGuestMessage.self, from: data)
    }

    func dismissMessage(id: String) async throws -> PendingGuestMessage {
        let segment = try encodePathSegment(id)
        let request = try makeRequest(method: "POST", path: "/v1/guest/messages/\(segment)/dismiss")
        let (data, response) = try await transport.send(request)
        try validate(response: response, data: data, acceptedStatuses: [200])
        return try decode(PendingGuestMessage.self, from: data)
    }

    // MARK: - Helpers

    private func encodePathSegment(_ raw: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed == raw, trimmed != ".", trimmed != "..",
              !trimmed.contains("/"), !trimmed.contains("\\"),
              let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: Self.pathSegmentAllowed) else {
            throw GuestLinksError.invalidIdentifier
        }
        return encoded
    }

    private func makeRequest(method: String, path: String, body: Data? = nil) throws -> URLRequest {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw GuestLinksError.invalidBaseURL
        }
        components.percentEncodedPath = path
        components.query = nil
        components.fragment = nil
        guard let url = components.url else {
            throw GuestLinksError.invalidBaseURL
        }
        var request = URLRequest(url: url, timeoutInterval: requestTimeout)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !bearerToken.isEmpty {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }

    private func validate(response: HTTPURLResponse, data: Data, acceptedStatuses: Set<Int>) throws {
        if acceptedStatuses.contains(response.statusCode) { return }
        switch response.statusCode {
        case 400:
            throw GuestLinksError.invalidRequest(parseErrorMessage(from: data) ?? "Invalid guest link request.")
        case 401:
            throw GuestLinksError.unauthorized
        case 403:
            throw GuestLinksError.forbidden
        case 404:
            throw GuestLinksError.notFound
        case 409:
            throw GuestLinksError.alreadyReviewed
        case 410:
            throw GuestLinksError.expired
        case 503:
            throw GuestLinksError.unavailable
        default:
            throw GuestLinksError.http(
                statusCode: response.statusCode,
                message: parseErrorMessage(from: data) ?? "Request failed with HTTP \(response.statusCode)."
            )
        }
    }

    private func parseErrorMessage(from data: Data) -> String? {
        struct ErrorEnvelope: Decodable {
            let error: String?
        }
        guard !data.isEmpty,
              let envelope = try? JSONDecoder().decode(ErrorEnvelope.self, from: data),
              let text = envelope.error?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty else {
            return nil
        }
        return text
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw GuestLinksError.invalidResponse
        }
    }
}

// MARK: - Store

@MainActor final class GuestLinksStore: ObservableObject {
    @Published private(set) var threadId: String

    @Published private(set) var activeLinks: [ActiveGuestLink] = []
    @Published private(set) var createdLink: CreatedGuestLink?
    @Published private(set) var isLoading = false
    @Published private(set) var isMutating = false
    @Published private(set) var lastError: String?

    private var client: GuestLinksClient?
    private var mutationRevision = 0
    private var configurationRevision = 0

    init(threadId: String, client: GuestLinksClient? = nil) {
        self.threadId = threadId
        self.client = client
    }

    func configure(threadId: String, macClient: MacClient?) {
        let nextURL = macClient?.credentials.baseURL
        let nextToken = macClient?.credentials.token
        let clientChanged = client?.baseURL != nextURL || client?.bearerToken != nextToken
        let threadChanged = self.threadId != threadId
        guard clientChanged || threadChanged else { return }
        configurationRevision += 1
        isLoading = false
        isMutating = false
        lastError = nil
        self.threadId = threadId
        createdLink = nil
        if clientChanged {
            client = macClient.map { GuestLinksClient(macClient: $0) }
            activeLinks = []
        }
    }

    var activeLinkForThread: ActiveGuestLink? {
        activeLinks.first { $0.threadId == threadId && !$0.revoked }
    }

    var shareURLForCreatedLink: URL? {
        guard let createdLink else { return nil }
        if let activeLinkForThread, activeLinkForThread.id != createdLink.id { return nil }
        return client?.shareURL(for: createdLink)
    }

    var pendingMessagesForThread: [PendingGuestMessage] {
        activeLinks.lazy
            .filter { $0.threadId == self.threadId && !$0.revoked }
            .flatMap(\.pendingMessages)
            .filter { $0.status == .pending }
            .sorted { $0.receivedAt < $1.receivedAt }
    }

    func refresh(silent: Bool = false) async {
        guard let client, !isLoading, !Task.isCancelled else { return }
        let revision = mutationRevision
        let configuration = configurationRevision
        isLoading = true
        defer { if configurationRevision == configuration { isLoading = false } }
        do {
            let links = try await client.listLinks()
            guard !Task.isCancelled, mutationRevision == revision, configurationRevision == configuration else { return }
            activeLinks = links
            if let current = createdLink,
               !links.contains(where: { $0.id == current.id && !$0.revoked }) {
                createdLink = nil
            }
            if !silent { lastError = nil }
        } catch is CancellationError {
            return
        } catch {
            if !silent && !Task.isCancelled && configurationRevision == configuration {
                lastError = error.localizedDescription
            }
        }
    }

    @discardableResult
    func createLink() async -> CreatedGuestLink? {
        guard let client, !isMutating, !Task.isCancelled else { return nil }
        let configuration = configurationRevision
        isMutating = true
        lastError = nil
        defer { if configurationRevision == configuration { isMutating = false } }
        do {
            let created = try await client.createLink(threadId: threadId)
            guard configurationRevision == configuration, !Task.isCancelled else { return nil }
            mutationRevision += 1
            createdLink = created
            let nowMs = Int64(Date.now.timeIntervalSince1970 * 1000)
            let summary = ActiveGuestLink(
                id: created.id,
                threadId: threadId,
                createdAt: nowMs,
                expiresAt: created.expiresAt,
                revoked: false,
                viewerConnected: false,
                pendingMessages: []
            )
            activeLinks.removeAll { $0.threadId == threadId }
            activeLinks.append(summary)
            return created
        } catch is CancellationError {
            return nil
        } catch {
            if !Task.isCancelled && configurationRevision == configuration { lastError = error.localizedDescription }
            return nil
        }
    }

    @discardableResult
    func revokeActiveLink() async -> Bool {
        guard let client, let link = activeLinkForThread, !isMutating, !Task.isCancelled else { return false }
        let configuration = configurationRevision
        isMutating = true
        lastError = nil
        defer { if configurationRevision == configuration { isMutating = false } }
        do {
            try await client.revokeLink(id: link.id)
            guard configurationRevision == configuration, !Task.isCancelled else { return false }
            mutationRevision += 1
            activeLinks.removeAll { $0.id == link.id }
            if createdLink?.id == link.id { createdLink = nil }
            return true
        } catch is CancellationError {
            return false
        } catch {
            if !Task.isCancelled && configurationRevision == configuration { lastError = error.localizedDescription }
            return false
        }
    }

    /// Explicitly approves a pending guest message. The caller is responsible for
    /// sending the returned message into the thread after user confirmation.
    func approveMessage(id: String, persist: (PendingGuestMessage) async throws -> Void = { _ in }) async -> PendingGuestMessage? {
        guard let client, !isMutating, !Task.isCancelled else { return nil }
        let configuration = configurationRevision
        isMutating = true
        lastError = nil
        defer { if configurationRevision == configuration { isMutating = false } }
        do {
            let approved = try await client.approveMessage(id: id)
            // The Mac has consumed this approval even if this screen has
            // disappeared or changed pairings while the request was in flight.
            try await persist(approved)
            guard approved.id == id, approved.status == .approved, configurationRevision == configuration, !Task.isCancelled, approved.threadId == threadId else { return nil }
            mutationRevision += 1
            removePendingMessage(id: id)
            return approved
        } catch is CancellationError {
            return nil
        } catch {
            if !Task.isCancelled && configurationRevision == configuration { lastError = error.localizedDescription }
            return nil
        }
    }

    @discardableResult
    func dismissMessage(id: String) async -> Bool {
        guard let client, !isMutating, !Task.isCancelled else { return false }
        let configuration = configurationRevision
        isMutating = true
        lastError = nil
        defer { if configurationRevision == configuration { isMutating = false } }
        do {
            _ = try await client.dismissMessage(id: id)
            guard configurationRevision == configuration, !Task.isCancelled else { return false }
            mutationRevision += 1
            removePendingMessage(id: id)
            return true
        } catch is CancellationError {
            return false
        } catch {
            if !Task.isCancelled && configurationRevision == configuration { lastError = error.localizedDescription }
            return false
        }
    }

    private func removePendingMessage(id: String) {
        activeLinks = activeLinks.map { link in
            guard link.pendingMessages.contains(where: { $0.id == id }) else { return link }
            return ActiveGuestLink(
                id: link.id,
                threadId: link.threadId,
                createdAt: link.createdAt,
                expiresAt: link.expiresAt,
                revoked: link.revoked,
                viewerConnected: link.viewerConnected,
                pendingMessages: link.pendingMessages.filter { $0.id != id }
            )
        }
    }
}

// MARK: - Formatting Helpers

enum GuestLinkFormatting {
    static func remainingSeconds(expiresAtMs: Int64, now: Date = .now) -> Int {
        let expiry = Date(timeIntervalSince1970: Double(expiresAtMs) / 1000.0)
        return max(0, Int(ceil(expiry.timeIntervalSince(now))))
    }

    static func formatCountdown(_ totalSeconds: Int) -> String {
        let clamped = max(0, totalSeconds)
        let hours = clamped / 3600
        let minutes = (clamped % 3600) / 60
        let seconds = clamped % 60
        if hours > 0 {
            return String(format: "%dh %02dm %02ds", hours, minutes, seconds)
        }
        return String(format: "%d:%02d", minutes, seconds)
    }

    static func formatAttachmentSummary(_ attachments: [GuestAttachmentMeta]) -> String? {
        guard !attachments.isEmpty else { return nil }
        let totalBytes = attachments.reduce(Int64(0)) { total, attachment in
            let size = Int64(clamping: attachment.sizeBytes)
            return total + min(size, Int64.max - total)
        }
        let formattedSize = ByteCountFormatter.string(fromByteCount: totalBytes, countStyle: .file)
        if attachments.count == 1, let first = attachments.first {
            return "\(first.name) (\(formattedSize))"
        }
        return "\(attachments.count) files (\(formattedSize))"
    }

    static func formatApprovedPrompt(for message: PendingGuestMessage) -> String {
        let author = message.authorName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefix = (author?.isEmpty == false) ? "[Guest: \(author!)] " : "[Guest] "
        let trimmedText = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let attachmentSummary = formatAttachmentSummary(message.attachments) {
            if trimmedText.isEmpty {
                return "\(prefix)Attached: \(attachmentSummary)"
            }
            return "\(prefix)\(trimmedText)\n\n(Guest attachments: \(attachmentSummary))"
        }
        return "\(prefix)\(trimmedText)"
    }
}

/// Independent of the active workspace. A receipt can arrive after its Mac has
/// been detached. Recovered receipts never enter the delivery queue implicitly.
@MainActor final class GuestApprovalJournal: ObservableObject {
    struct Record: Codable, Equatable, Sendable {
        let scope: ConversationScope
        let message: PendingGuestMessage

        func permitsDelivery(to current: ConversationScope?) -> Bool {
            scope.isAgent && current == scope && message.status == .approved && message.threadId == scope.sessionID
                && message.transcriptIdentity == scope.transcriptIdentity
        }
    }

    static let shared = GuestApprovalJournal()
    @Published private(set) var records: [Record] = []
    @Published private(set) var busy: Set<String> = []
    @Published private(set) var error: String?
    private let url: URL
    private let io = OfflineIO("guest-approvals")
    private var revision = 0
    private var published = 0

    init(url: URL = URL.applicationSupportDirectory.appending(path: "Moshi/guest-approvals.json")) {
        self.url = url
    }

    func refresh() async { _ = await update(nil) }

    func remove(_ record: Record) async {
        _ = await update { $0.removeAll { $0 == record } }
    }

    private func save(_ record: Record) async -> Bool {
        await update { rows in
            let previous = rows.firstIndex { $0.scope.session == record.scope.session && $0.message.id == record.message.id }
            if let previous {
                // A previous attempt may have lost its HTTP response. A new
                // tap must never replace that only copy with a new destination.
                guard record.message.status == .approved, rows[previous].scope == record.scope else {
                    throw GuestLinksError.alreadyReviewed
                }
                rows[previous] = record
            } else {
                rows.append(record)
            }
        }
    }

    private func update(_ edit: (@Sendable (inout [Record]) throws -> Void)?) async -> Bool {
        revision += 1
        let operation = revision
        let result = await io.perform { [url] in
            Result {
                var rows: [Record]
                do { rows = try JSONDecoder().decode([Record].self, from: Data(contentsOf: url)) }
                catch CocoaError.fileReadNoSuchFile { rows = [] }
                if let edit {
                    try edit(&rows)
                    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try JSONEncoder().encode(rows).write(to: url, options: [.atomic, .completeFileProtection])
                }
                return rows
            }
        }
        do {
            let rows = try result.get()
            if operation > published { records = rows; published = operation; error = nil }
            return true
        } catch GuestLinksError.alreadyReviewed {
            self.error = "上次访客审批结果待核对，请先查看本地记录。"
            return false
        } catch {
            self.error = "无法保存或读取访客审批，请检查手机存储后重试。"
            return false
        }
    }

    func approve(_ message: PendingGuestMessage, in scope: ConversationScope, links: GuestLinksStore,
                 isCurrent: () -> Bool, enqueue: (String) async -> Bool) async -> Bool {
        guard scope.isAgent, isCurrent(), scope.sessionID == message.threadId,
              message.status == .pending, links.pendingMessagesForThread.contains(message),
              busy.insert(message.id).inserted else { return false }
        defer { busy.remove(message.id) }
        // Save the original before the irreversible POST, covering a lost HTTP
        // response or a failed second write. Neither state is auto-replayed.
        let original = Record(scope: scope, message: message)
        guard await save(original) else { return false }
        guard isCurrent(), links.pendingMessagesForThread.contains(message) else {
            await remove(original)
            return false
        }
        let approved = await links.approveMessage(id: message.id) { receipt in
            guard receipt.id == message.id, receipt.linkId == message.linkId,
                  receipt.status == .approved, receipt.threadId == message.threadId, receipt.text == message.text,
                  receipt.authorName == message.authorName, receipt.attachments == message.attachments,
                  await self.save(Record(scope: scope, message: receipt)) else { throw GuestLinksError.invalidResponse }
        }
        guard let approved else { return false }
        let record = Record(scope: scope, message: approved)
        guard isCurrent(), record.permitsDelivery(to: scope),
              await enqueue(GuestLinkFormatting.formatApprovedPrompt(for: approved)) else { return false }
        await remove(record)
        return true
    }
}

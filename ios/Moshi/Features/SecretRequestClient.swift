import Combine
import Foundation
import MoshiCore

enum SecretRequestDelivery: RawRepresentable, Codable, Equatable, Sendable {
    case file
    case keychain
    case handle
    case unknown(String)

    init(rawValue: String) {
        switch rawValue {
        case "file": self = .file
        case "keychain": self = .keychain
        case "handle": self = .handle
        default: self = .unknown(rawValue)
        }
    }

    var rawValue: String {
        switch self {
        case .file: "file"
        case .keychain: "keychain"
        case .handle: "handle"
        case .unknown(let value): value
        }
    }
}

struct SecretRequestItem: Codable, Identifiable, Equatable, Sendable {
    let id: String
    let callerLabel: String
    let name: String
    let label: String
    let reason: String?
    let envVar: String?
    let delivery: SecretRequestDelivery
    let ttlSeconds: Int
    let createdAt: String
    let expiresAt: String
    let savedKeychainAvailable: Bool
}

// The command result is a bare array inside the bridge's result envelope.
typealias SecretRequestListResponse = [SecretRequestItem]

struct SecretRequestSubmitRequest: Codable, Sendable {
    let id: String
    let value: String?
    let saveToKeychain: Bool?
    let useSavedKeychain: Bool?
}

struct SecretRequestCancelRequest: Codable, Sendable {
    let id: String
    let reason: String?
}

struct SecretRequestResolveResponse: Codable, Sendable {
    let resolved: Bool
}

protocol SecretRequestTransport: Sendable {
    @MainActor func invoke<Response: Decodable & Sendable>(
        _ command: String, input: JSONValue, as type: Response.Type
    ) async throws -> Response
}

struct WorkspaceSecretRequestTransport: SecretRequestTransport {
    let workspace: WorkspaceStore

    @MainActor func invoke<Response: Decodable & Sendable>(
        _ command: String, input: JSONValue, as type: Response.Type
    ) async throws -> Response {
        try await workspace.command(command, input: input, as: type)
    }
}

@MainActor struct SecretRequestClient {
    private static let listCommand = "mobile:secret-requests"
    private static let submitCommand = "mobile:secret-submit"
    private static let cancelCommand = "mobile:secret-cancel"

    let transport: any SecretRequestTransport

    static func isSupported(_ workspace: WorkspaceStore) -> Bool {
        [listCommand, submitCommand, cancelCommand].allSatisfy(workspace.capabilities.contains)
    }

    func list() async throws -> SecretRequestListResponse {
        try await transport.invoke(Self.listCommand, input: [:], as: SecretRequestListResponse.self)
    }

    func submit(_ request: SecretRequestSubmitRequest) async throws -> SecretRequestResolveResponse {
        try await resolve(Self.submitCommand, with: request)
    }

    func cancel(_ request: SecretRequestCancelRequest) async throws -> SecretRequestResolveResponse {
        try await resolve(Self.cancelCommand, with: request)
    }

    private func resolve(_ command: String, with request: some Encodable) async throws -> SecretRequestResolveResponse {
        let input = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(request))
        return try await transport.invoke(command, input: input, as: SecretRequestResolveResponse.self)
    }
}

@MainActor final class SecretRequestStore: ObservableObject {
    @Published private(set) var pendingRequests: [SecretRequestItem] = []
    @Published private(set) var isSubmitting = false
    @Published private(set) var lastError: String?

    var activeRequest: SecretRequestItem? { pendingRequests.first }

    private static var refreshFailure: String { String(localized: "无法读取密钥请求，请重试。") }
    private let client: SecretRequestClient
    private var pollingTask: Task<Void, Never>?
    private var isRefreshing = false
    private var queueRevision = 0

    init(transport: any SecretRequestTransport) {
        client = SecretRequestClient(transport: transport)
    }

    convenience init(workspace: WorkspaceStore) {
        self.init(transport: WorkspaceSecretRequestTransport(workspace: workspace))
    }

    deinit { pollingTask?.cancel() }

    func refresh() async {
        await Self.refresh(using: client) { [weak self] in self }
    }

    private func beginRefresh() -> Int? {
        guard !isRefreshing else { return nil }
        isRefreshing = true
        return queueRevision
    }

    // Polling owns the RPC task without retaining the store while the Mac replies.
    private static func refresh(using client: SecretRequestClient, store: () -> SecretRequestStore?) async {
        guard !Task.isCancelled, let revision = store()?.beginRefresh() else { return }
        defer { store()?.isRefreshing = false }
        do {
            let requests = try await client.list()
            guard !Task.isCancelled, let store = store(), store.queueRevision == revision else { return }
            store.pendingRequests = requests
            if store.lastError == refreshFailure { store.lastError = nil }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, let store = store(), store.queueRevision == revision,
                  !store.isSubmitting, store.lastError == nil else { return }
            store.lastError = refreshFailure
        }
    }

    func submit(id: String, value: String?, saveToKeychain: Bool, useSavedKeychain: Bool) async -> Bool {
        guard !isSubmitting, !Task.isCancelled else { return false }
        guard useSavedKeychain || value?.isEmpty == false else {
            lastError = String(localized: "请输入密钥。")
            return false
        }
        let request = SecretRequestSubmitRequest(
            id: id,
            value: useSavedKeychain ? nil : value,
            saveToKeychain: saveToKeychain && !useSavedKeychain ? true : nil,
            useSavedKeychain: useSavedKeychain ? true : nil
        )
        return await resolve(id: id, failure: String(localized: "无法提交密钥请求，请重试。")) {
            try await client.submit(request)
        }
    }

    func cancel(id: String, reason: String? = nil) async -> Bool {
        await resolve(id: id, failure: String(localized: "无法取消密钥请求，请重试。")) {
            try await client.cancel(SecretRequestCancelRequest(id: id, reason: reason))
        }
    }

    private func resolve(
        id: String, failure: String, perform: () async throws -> SecretRequestResolveResponse
    ) async -> Bool {
        guard !isSubmitting, !Task.isCancelled else { return false }
        isSubmitting = true
        defer { isSubmitting = false }
        lastError = nil

        do {
            guard try await perform().resolved else {
                lastError = failure
                return false
            }
            // An older list response must never put a resolved request back in the queue.
            queueRevision += 1
            pendingRequests.removeAll { $0.id == id }
            return true
        } catch is CancellationError {
            return false
        } catch {
            // Bridge errors may include request data. Publish only local messages.
            if !Task.isCancelled { lastError = failure }
            return false
        }
    }

    func startPolling(intervalSeconds: TimeInterval = 4.0) {
        guard pollingTask == nil, intervalSeconds > 0, intervalSeconds < Double(Int64.max) else { return }
        let interval = Duration.seconds(intervalSeconds)
        guard interval > .zero else { return }
        pollingTask = Task { [weak self, client] in
            while !Task.isCancelled, self != nil {
                await Self.refresh(using: client) { [weak self] in self }
                do { try await Task.sleep(for: interval) } catch { return }
            }
        }
    }

    func stopPolling() {
        pollingTask?.cancel()
        pollingTask = nil
    }
}

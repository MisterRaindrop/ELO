import Foundation
import Security

public struct PairedNode: Identifiable, Equatable, Sendable {
    public enum Endpoint: Equatable, Sendable {
        case mac(PairedMac)
        case uplink(hostID: String, noisePublicKey: Data)
    }

    public let id: String
    public let name: String
    public let alwaysOn: Bool
    public let endpoint: Endpoint

    public init(mac: PairedMac) {
        id = "mac/\(mac.pairingCacheKey)"
        name = mac.name
        alwaysOn = false
        endpoint = .mac(mac)
    }

    init(spaceID: String, host: DeviceRoster.Host) throws {
        guard let key = Data(base64Encoded: host.noisePubKey), key.count == 32, NoiseNK.isUsablePublicKey(key) else {
            throw UplinkSpaceError.invalidRoster
        }
        id = "uplink/\(spaceID)/\(host.hostID)"
        let hostname = host.hostname?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        name = hostname.isEmpty ? host.hostID : hostname
        alwaysOn = host.alwaysOn ?? true
        endpoint = .uplink(hostID: host.hostID, noisePublicKey: key)
    }
}

public enum NodeSelectionPolicy {
    /// Only consult the current snapshot of reachability. Never wait for a sleeping laptop.
    public static func select(nodes: [PairedNode], activeNodeID: String?, onlineIDs: Set<String>) -> PairedNode? {
        let active = nodes.first { $0.id == activeNodeID }
        if let active, onlineIDs.contains(active.id) { return active }
        var firstOnline: PairedNode?
        for node in nodes where onlineIDs.contains(node.id) {
            if node.alwaysOn { return node }
            if firstOnline == nil { firstOnline = node }
        }
        return firstOnline ?? active ?? nodes.first(where: \.alwaysOn) ?? nodes.first
    }

    public static func shouldShowOfflineError(for node: PairedNode, activeNodeID: String?, onlineIDs: Set<String>) -> Bool {
        guard node.id == activeNodeID, !onlineIDs.contains(node.id) else { return false }
        return node.alwaysOn || onlineIDs.isEmpty
    }
}

public struct NodeCatalog: Sendable {
    public let account: SpaceAccount?
    public let nodes: [PairedNode]
    public let activeNodeID: String?
    public let rosterVersion: UInt64?
    public let mobileScope: String?

    public var activeNode: PairedNode? { nodes.first { $0.id == activeNodeID } }

    public func node(forUplinkHostID hostID: String) -> PairedNode? {
        nodes.first { node in
            if case .uplink(let id, _) = node.endpoint { return id == hostID }
            return false
        }
    }

    public var macNode: PairedNode? {
        nodes.first {
            if case .mac = $0.endpoint { return true }
            return false
        }
    }

    public var uplinkNodes: [PairedNode] {
        nodes.filter {
            if case .uplink = $0.endpoint { return true }
            return false
        }
    }

    fileprivate init(record: CatalogRecord, legacy: PairedMac?, selecting nodeID: String? = nil,
                     onlineIDs: Set<String> = []) throws {
        account = record.account
        var entries = legacy.map { [PairedNode(mac: $0)] } ?? []
        var scope: String?
        if let account, let signed = record.roster {
            try signed.verify(ownerPublicKey: account.ownerPublicKey, spaceID: account.spaceID, rootEpoch: account.rootEpoch)
            let key = try account.noiseKey.publicKey.rawRepresentation.base64EncodedString()
            if let device = signed.roster.devices.first(where: { $0.clientID == account.clientID }),
               device.clientPub == key, device.deviceType == "ios", device.allowedTargets.contains("core") {
                scope = device.mobileScope
                let allowed = Set(device.hostScope ?? [])
                for host in signed.roster.hosts where allowed.isEmpty || allowed.contains(host.hostID) {
                    entries.append(try PairedNode(spaceID: account.spaceID, host: host))
                }
            }
        }
        nodes = entries
        rosterVersion = record.roster?.roster.version
        mobileScope = scope
        if let nodeID {
            guard entries.contains(where: { $0.id == nodeID }) else { throw UplinkSpaceError.unknownNode }
            activeNodeID = nodeID
        } else {
            activeNodeID = NodeSelectionPolicy.select(nodes: entries, activeNodeID: record.activeNodeID, onlineIDs: onlineIDs)?.id
        }
    }
}

// Persist the signed host list once. Rebuild the view on load so removing a v1
// pairing also removes its catalog entry, without weakening the v1 Keychain ACL.
private struct CatalogRecord: Codable {
    var account: SpaceAccount?
    var roster: SignedDeviceRoster?
    var activeNodeID: String?
}

public actor NodeCatalogStore {
    public static let shared = NodeCatalogStore()

    private let read: @Sendable () throws -> Data?
    private let write: @Sendable (Data) throws -> Void
    private let legacy: @Sendable () throws -> PairedMac?
    private let client: UplinkEnrollClient
    private enum AccountChange { case enrolling, removing }
    private var accountChange: AccountChange?
    private struct PushRegistration: Equatable {
        let account: SpaceAccount
        let token: String
        let topic: String
        let environment: UplinkPushEnvironment
    }
    private var pendingPushSync: Task<Void, Error>?
    private var pendingRegistration: PushRegistration?
    private var registered: PushRegistration?

    public init(client: UplinkEnrollClient = .init()) {
        read = { try PairingKeychainItem.catalog.read() }
        write = { try PairingKeychainItem.catalog.write($0) }
        legacy = MacCredentials.readMac
        self.client = client
    }

    init(client: UplinkEnrollClient = .init(), read: @escaping @Sendable () throws -> Data?,
         write: @escaping @Sendable (Data) throws -> Void, legacy: @escaping @Sendable () throws -> PairedMac?) {
        self.client = client
        self.read = read
        self.write = write
        self.legacy = legacy
    }

    private func record() throws -> CatalogRecord {
        try read().map { try JSONDecoder().decode(CatalogRecord.self, from: $0) } ?? CatalogRecord()
    }

    private func catalog(_ record: CatalogRecord, save: Bool, selecting nodeID: String? = nil,
                         onlineIDs: Set<String> = []) throws -> NodeCatalog {
        let mac: PairedMac?
        var locked = false
        do { mac = try legacy() }
        catch MacError.keychain(errSecInteractionNotAllowed) where record.account != nil {
            // A locked phone can still use the AfterFirstUnlock space. Keep the user's stored selection.
            mac = nil
            locked = true
        }
        let result = try NodeCatalog(record: record, legacy: mac, selecting: nodeID, onlineIDs: onlineIDs)
        var next = record
        if !locked || nodeID != nil { next.activeNodeID = result.activeNodeID }
        if save || next.activeNodeID != record.activeNodeID {
            try write(JSONEncoder().encode(next))
        }
        return result
    }

    public func load() throws -> NodeCatalog { try catalog(record(), save: false) }

    /// Recheck the owner signature and this device's grant without reading the legacy Mac keychain.
    public func nodeID(forWake payload: UplinkPushWakePayload) throws -> String? {
        let current = try record()
        guard current.account?.spaceID == payload.spaceID else { return nil }
        let verified = try NodeCatalog(record: current, legacy: nil)
        return verified.nodes.first { node in
            guard case let .uplink(hostID, _) = node.endpoint else { return false }
            return hostID == payload.hostID
        }?.id
    }

    public func syncPushToken(_ deviceTokenHex: String, topic: String, environment: UplinkPushEnvironment = .production,
                              pushClient: UplinkPushClient = .init()) async throws {
        guard accountChange != .removing, let account = try record().account else { return }
        let key = PushRegistration(account: account, token: deviceTokenHex, topic: topic, environment: environment)
        if pendingRegistration == key, let pendingPushSync { return try await pendingPushSync.value }
        guard registered != key || pendingPushSync != nil else { return }
        registered = nil
        // Actor calls can interleave during HTTP requests. Keep rotations in order and DELETE last.
        let sync = Task { [previous = pendingPushSync] in
            _ = await previous?.result
            try await pushClient.registerPushToken(deviceTokenHex, topic: topic, environment: environment, for: account)
        }
        pendingPushSync = sync
        pendingRegistration = key
        defer {
            if pendingPushSync == sync {
                pendingPushSync = nil
                pendingRegistration = nil
            }
        }
        try await sync.value
        if pendingPushSync == sync, pendingRegistration == key, accountChange != .removing { registered = key }
    }

    /// Select and persist the startup node using the current reachability snapshot.
    public func selectForStartup(onlineIDs: Set<String>) throws -> NodeCatalog {
        try catalog(record(), save: false, onlineIDs: onlineIDs)
    }

    public func fetchLiveHosts() async throws -> [RelayDiscoveredHost] {
        guard let account = try record().account else { return [] }
        return try await client.fetchHosts(for: account)
    }

    /// Fetch live host reachability from the relay (and refresh the roster if possible), then pick the best startup node.
    public func discoverAndSelectForStartup(macOnline: Bool = false) async throws -> (catalog: NodeCatalog, hosts: [RelayDiscoveredHost]) {
        let current = try record()
        guard let account = current.account else {
            return (try catalog(current, save: false), [])
        }
        let hosts = try await client.fetchHosts(for: account)
        var onlineIDs = Set(hosts.filter(\.isCoreReadyOnline).map { "uplink/\(account.spaceID)/\($0.hostID)" })
        if macOnline, let mac = try? legacy() {
            onlineIDs.insert(PairedNode(mac: mac).id)
        }
        try Task.checkCancellation()
        let latest = try record()
        guard latest.account == account, latest.activeNodeID == current.activeNodeID else { throw CancellationError() }
        let selected = try catalog(latest, save: false, onlineIDs: onlineIDs)
        return (selected, hosts)
    }

    @discardableResult
    public func activate(_ nodeID: String) throws -> NodeCatalog {
        // An empty selection cannot refer to a paired node. Reject it even
        // when Keychain is unavailable (for example, before first unlock).
        guard !nodeID.isEmpty else { throw UplinkSpaceError.unknownNode }
        return try catalog(record(), save: false, selecting: nodeID)
    }

    /// Save the new credential before any roster read. The owner can still be
    /// publishing the grant. Call refreshRoster again without consuming another QR.
    @discardableResult
    public func enroll(_ pairing: UplinkPairingURI, deviceName: String? = nil) async throws -> NodeCatalog {
        guard accountChange == nil else { throw UplinkSpaceError.invalidEnrollment }
        if let account = try record().account,
           account.spaceID != pairing.spaceID || account.relayURL != pairing.relayURL ||
           account.ownerPublicKey != pairing.ownerPublicKey || account.rootEpoch != pairing.rootEpoch {
            throw UplinkSpaceError.differentSpace
        }
        accountChange = .enrolling
        defer { accountChange = nil }
        let account = try await client.enroll(pairing, deviceName: deviceName)
        var current = try record()
        registered = nil
        pendingRegistration = nil
        current.account = account
        _ = try catalog(current, save: true)
        return try await refreshRoster()
    }

    @discardableResult
    public func refreshRoster() async throws -> NodeCatalog {
        let previous = try record()
        guard let account = previous.account else { return try catalog(previous, save: false) }
        let signed = try await client.fetchRoster(for: account)
        var current = try record()
        guard current.account == account else { throw UplinkSpaceError.differentSpace }
        if let old = current.roster {
            guard let signed, signed.roster.version > old.roster.version ||
                    (signed.roster.version == old.roster.version && signed.signature == old.signature) else {
                throw UplinkSpaceError.rosterRollback
            }
        }
        let changed = current.roster != signed
        current.roster = signed
        return try catalog(current, save: changed)
    }

    @discardableResult
    public func removeSpace() throws -> NodeCatalog {
        guard accountChange == nil else { throw UplinkSpaceError.invalidEnrollment }
        registered = nil
        pendingRegistration = nil
        return try catalog(CatalogRecord(), save: true)
    }

    /// Keep the credential available for a retry if unregistering fails.
    @discardableResult
    public func removeSpace(unregisterPushWith pushClient: UplinkPushClient) async throws -> NodeCatalog {
        guard accountChange == nil else { throw UplinkSpaceError.invalidEnrollment }
        guard let account = try record().account else { return try removeSpace() }
        accountChange = .removing
        defer { accountChange = nil }
        _ = await pendingPushSync?.result
        try await pushClient.unregisterPushToken(for: account)
        guard try record().account == account else { throw UplinkSpaceError.differentSpace }
        registered = nil
        pendingRegistration = nil
        return try catalog(CatalogRecord(), save: true)
    }
}

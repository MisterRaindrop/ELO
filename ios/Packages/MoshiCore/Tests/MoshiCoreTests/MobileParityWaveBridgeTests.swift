import Foundation
import Testing
@testable import MoshiCore

@MainActor struct MobileParityWaveBridgeTests {
    @Test func runtimeControlsDecodeAndSendPartialPolicyUpdates() async throws {
        let vm: JSONValue = [
            "id": "vm-1", "name": "Build VM", "provider": "hetzner",
            "status": "running", "worktreePath": "/work/repo",
        ]
        let unlinkedVM: JSONValue = [
            "id": "vm-2", "name": "Test VM", "provider": "hetzner",
            "status": "stopped", "worktreePath": nil,
        ]
        let commands = [
            "mobile:runtime-controls-get", "mobile:account-failover-set",
            "mobile:hibernation-policy-save", "mobile:hibernation-policy-save",
            "mobile:hibernation-policy-save", "mobile:hibernation-policy-save",
        ]
        let bridge = try MobileBridgeFixture(capabilities: commands, replies: [
            runtime(failover: true, hibernation: true, minutes: 30, available: true, vms: [vm, unlinkedVM]),
            runtime(),
            runtime(),
            runtime(hibernation: true),
            runtime(hibernation: true, minutes: 45),
            runtime(hibernation: false, minutes: 90),
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let current = try await store.fetchMobileRuntimeControls()
        #expect(current == MobileRuntimeControlsSnapshot(
            autoFailoverOnUsageLimit: true, hibernationEnabled: true, hibernationIdleMinutes: 30,
            cloudVmAvailable: true, cloudVms: [
                MobileCloudVmSummary(id: "vm-1", name: "Build VM", provider: "hetzner",
                                     status: "running", worktreePath: "/work/repo"),
                MobileCloudVmSummary(id: "vm-2", name: "Test VM", provider: "hetzner", status: "stopped"),
            ]
        ))
        #expect(try await store.setMobileAccountFailover(false) == MobileRuntimeControlsSnapshot())
        #expect(try await store.saveMobileHibernationPolicy() == MobileRuntimeControlsSnapshot())
        #expect(try await store.saveMobileHibernationPolicy(enabled: true) ==
                MobileRuntimeControlsSnapshot(hibernationEnabled: true))
        #expect(try await store.saveMobileHibernationPolicy(idleMinutes: 45) ==
                MobileRuntimeControlsSnapshot(hibernationEnabled: true, hibernationIdleMinutes: 45))
        #expect(try await store.saveMobileHibernationPolicy(enabled: false, idleMinutes: 90) ==
                MobileRuntimeControlsSnapshot(hibernationIdleMinutes: 90))

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.map { $0["input"] } == [
            [:], ["enabled": false], [:], ["enabled": true], ["idleMinutes": 45],
            ["enabled": false, "idleMinutes": 90],
        ])
    }

    @Test func cloudVmActionsPreserveStatusesAndOptionalMessages() async throws {
        let command = "mobile:cloud-vm-action"
        let bridge = try MobileBridgeFixture(capabilities: [command], replies: [
            ["ok": true, "vmId": "vm-1", "status": "starting", "message": nil],
            ["ok": false, "vmId": "vm-2", "status": "running", "message": "VM is busy"],
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        #expect(try await store.performMobileCloudVmAction(vmID: "vm-1", action: "start") ==
                MobileCloudVmActionResult(ok: true, vmId: "vm-1", status: "starting"))
        #expect(try await store.performMobileCloudVmAction(vmID: "vm-2", action: "stop") ==
                MobileCloudVmActionResult(ok: false, vmId: "vm-2", status: "running", message: "VM is busy"))
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == [command, command])
        #expect(requests.map { $0["input"] } == [
            ["vmId": "vm-1", "action": "start"], ["vmId": "vm-2", "action": "stop"],
        ])
    }

    @Test func prWatchesListUpsertAndRemoveWithExactPayloads() async throws {
        let first: JSONValue = [
            "id": "watch-1", "hostId": "mac", "repositoryPath": "/work/repo", "prNumber": 42,
            "branch": "feature/foo", "forge": "github", "mode": "notify", "enabled": true,
        ]
        let second: JSONValue = [
            "id": "watch-2", "hostId": "linux", "repositoryPath": "/work/other", "prNumber": 73,
            "branch": "fix/bar", "forge": "gitlab", "mode": "fill", "enabled": false,
            "lastStatus": "checks-failed", "lastCheckedAt": "2026-12-14T09:30:00Z", "updatedAt": "2026-12-14T09:40:00Z",
        ]
        let existing: JSONValue = [
            "id": "watch-existing", "hostId": "mac", "repositoryPath": "/work/repo", "prNumber": nil,
            "branch": nil, "forge": "github", "mode": "notify", "enabled": true,
            "lastStatus": nil, "lastCheckedAt": nil, "updatedAt": "2026-12-14T08:30:00Z",
        ]
        let commands = [
            "mobile:pr-watch-list", "mobile:pr-watch-upsert", "mobile:pr-watch-upsert",
            "mobile:pr-watch-list", "mobile:pr-watch-upsert", "mobile:pr-watch-remove", "mobile:pr-watch-remove",
        ]
        guard case .object(var pausedExisting) = existing else { throw MacError.invalidResponse }
        pausedExisting["enabled"] = false
        let bridge = try MobileBridgeFixture(capabilities: commands, replies: [
            ["watches": []], ["ok": true, "watch": first], ["ok": true, "watch": second],
            ["watches": [first, existing, second]], ["ok": true, "watch": .object(pausedExisting)],
            ["ok": true, "id": "watch-1"], ["ok": false, "id": "missing"],
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        let defaultWatch = MobilePrWatchRecord(id: "watch-1", hostId: "mac", repositoryPath: "/work/repo",
                                               prNumber: 42, branch: "feature/foo")
        let customWatch = MobilePrWatchRecord(
            id: "watch-2", hostId: "linux", repositoryPath: "/work/other", prNumber: 73, branch: "fix/bar",
            forge: "gitlab", mode: "fill", enabled: false, lastStatus: "checks-failed",
            lastCheckedAt: "2026-12-14T09:30:00Z", updatedAt: "2026-12-14T09:40:00Z"
        )
        #expect(try await store.fetchMobilePrWatches().isEmpty)
        #expect(try await store.upsertMobilePrWatch(hostID: "mac", repositoryPath: "/work/repo", prNumber: 42,
                                                    branch: "feature/foo") == MobilePrWatchUpsertResult(ok: true, watch: defaultWatch))
        #expect(try await store.upsertMobilePrWatch(hostID: "linux", repositoryPath: "/work/other", prNumber: 73,
                                                    branch: "fix/bar", forge: "gitlab", mode: "fill", enabled: false) ==
                MobilePrWatchUpsertResult(ok: true, watch: customWatch))
        let existingWatch = MobilePrWatchRecord(id: "watch-existing", hostId: "mac", repositoryPath: "/work/repo",
                                                prNumber: 0, branch: "", updatedAt: "2026-12-14T08:30:00Z")
        #expect(try await store.fetchMobilePrWatches() == [defaultWatch, existingWatch, customWatch])
        let paused = try await store.setMobilePrWatchEnabled(id: "watch-existing", enabled: false)
        #expect(paused.ok && !paused.watch.enabled && paused.watch.id == "watch-existing")
        #expect(try await store.removeMobilePrWatch(id: "watch-1"))
        #expect(try await !store.removeMobilePrWatch(id: "missing"))

        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == commands)
        #expect(requests.map { $0["input"] } == [
            [:],
            ["hostId": "mac", "repositoryPath": "/work/repo", "prNumber": 42, "branch": "feature/foo",
             "forge": "github", "mode": "notify", "enabled": true],
            ["hostId": "linux", "repositoryPath": "/work/other", "prNumber": 73, "branch": "fix/bar",
             "forge": "gitlab", "mode": "fill", "enabled": false],
            [:], ["id": "watch-existing", "enabled": false], ["id": "watch-1"], ["id": "missing"],
        ])
    }

    @Test func prDistillationOmitsUnspecifiedFieldsAndDecodesResults() async throws {
        let command = "mobile:pr-distill"
        let bridge = try MobileBridgeFixture(capabilities: [command], replies: [
            ["ok": true, "createdCount": 2, "titles": ["Build checks", "Release notes"], "message": nil],
            ["ok": false, "createdCount": 0, "titles": [], "message": "Knowledge is disabled"],
        ])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        #expect(try await store.distillMobilePrToKnowledge(hostID: "mac", repositoryPath: "/work/repo", prNumber: 42,
                                                           title: "Release workflow", summary: "Build checks and notes") ==
                MobilePrDistillResult(ok: true, createdCount: 2, titles: ["Build checks", "Release notes"]))
        #expect(try await store.distillMobilePrToKnowledge(hostID: nil, repositoryPath: "/work/repo", prNumber: 43) ==
                MobilePrDistillResult(ok: false, createdCount: 0, message: "Knowledge is disabled"))
        let requests = try bridge.commandRequests()
        #expect(requests.map { $0["command"].string } == [command, command])
        #expect(requests.map { $0["input"] } == [
            ["hostId": "mac", "repositoryPath": "/work/repo", "prNumber": 42,
             "title": "Release workflow", "summary": "Build checks and notes"],
            ["repositoryPath": "/work/repo", "prNumber": 43],
        ])
    }

    @Test func individualCapabilitiesGateCommandsBeforeSendingRequests() async throws {
        let bridge = try MobileBridgeFixture(capabilities: ["mobile:runtime-controls-get", "mobile:pr-watch-list"], replies: [])
        let store = WorkspaceStore()
        try await bridge.connect(store)

        await expectUpgrade { try await store.setMobileAccountFailover(true) }
        await expectUpgrade { try await store.saveMobileHibernationPolicy() }
        await expectUpgrade { try await store.performMobileCloudVmAction(vmID: "vm-1", action: "start") }
        await expectUpgrade { try await store.upsertMobilePrWatch(hostID: "mac", repositoryPath: "/work/repo",
                                                                 prNumber: 42, branch: "feature/foo") }
        await expectUpgrade { try await store.removeMobilePrWatch(id: "watch-1") }
        await expectUpgrade { try await store.distillMobilePrToKnowledge(hostID: nil, repositoryPath: "/work/repo", prNumber: 42) }
        #expect(try bridge.commandRequests().isEmpty)

        let olderMac = try MobileBridgeFixture(capabilities: [], replies: [])
        try await olderMac.connect(store)
        await expectUpgrade { try await store.fetchMobileRuntimeControls() }
        await expectUpgrade { try await store.fetchMobilePrWatches() }
        #expect(try olderMac.commandRequests().isEmpty)
    }

    @Test func publicModelsEncodeAndDecodeWithPinnedDefaults() throws {
        let vm = MobileCloudVmSummary(id: "vm-1", name: "Test VM", provider: "hetzner", status: "stopped")
        let watch = MobilePrWatchRecord(id: "watch-1", hostId: "mac", repositoryPath: "/work/repo",
                                        prNumber: 42, branch: "main")
        #expect(try roundTrip(vm) == ["id": "vm-1", "name": "Test VM", "provider": "hetzner", "status": "stopped"])
        #expect(try roundTrip(MobileRuntimeControlsSnapshot()) == runtime())
        #expect(try roundTrip(MobileCloudVmActionResult(ok: true, vmId: "vm-1", status: "stopped")) ==
                ["ok": true, "vmId": "vm-1", "status": "stopped"])
        let watchJSON = try roundTrip(watch)
        #expect(watchJSON == ["id": "watch-1", "hostId": "mac", "repositoryPath": "/work/repo",
                              "prNumber": 42, "branch": "main", "forge": "github", "mode": "notify", "enabled": true])
        #expect(try roundTrip(MobilePrWatchUpsertResult(ok: true, watch: watch)) == ["ok": true, "watch": watchJSON])
        #expect(try roundTrip(MobilePrDistillResult(ok: true, createdCount: 0)) ==
                ["ok": true, "createdCount": 0, "titles": []])
    }

    @Test(arguments: ["mobile:secret-requests", "mobile:pr-watch-list", "mobile:runtime-controls-get"])
    func readsRetryAfterConnectionResetWithTheSameRequest(_ command: String) async throws {
        let body = Data(#"{"result":{},"workspace":{"hosts":[],"stages":[],"tasks":[],"sessions":[],"bots":[],"messages":[]}}"#.utf8)
        let reset = TestPinnedConnection(.resetAfterRequest)
        let retry = TestPinnedConnection(.scripted([scriptedHTTPResponse(body: body)]))
        let client = phase2Client { _, _, _ in reset.sent.isEmpty ? reset : retry }

        _ = try await client.command(command, requestID: "parity-read")
        #expect(reset.sent.count == 1)
        #expect(retry.sent == reset.sent)
    }

    @Test(arguments: [
        "mobile:account-failover-set", "mobile:hibernation-policy-save", "mobile:cloud-vm-action",
        "mobile:pr-watch-upsert", "mobile:pr-watch-remove", "mobile:pr-distill",
    ])
    func writesReportUncertainReceiptAfterConnectionReset(_ command: String) async throws {
        let reset = TestPinnedConnection(.resetAfterRequest)
        let unexpectedRetry = TestPinnedConnection(.scripted([]))
        let client = phase2Client { _, _, _ in reset.sent.isEmpty ? reset : unexpectedRetry }

        do {
            _ = try await client.command(command, requestID: "parity-write")
            Issue.record("Expected an uncertain receipt after the write was sent")
        } catch let error as MacTransportError {
            #expect(error.requestId == "parity-write")
            #expect(error.phase == .response)
        }
        #expect(reset.sent.count == 1)
        #expect(unexpectedRetry.sent.isEmpty)
    }

    private func runtime(failover: Bool = false, hibernation: Bool = false, minutes: Int = 30,
                         available: Bool = false, vms: [JSONValue] = []) -> JSONValue {
        [
            "autoFailoverOnUsageLimit": .bool(failover), "hibernationEnabled": .bool(hibernation),
            "hibernationIdleMinutes": .number(Double(minutes)), "cloudVmAvailable": .bool(available),
            "cloudVms": .array(vms),
        ]
    }

    private func roundTrip<T: Codable & Equatable>(_ value: T) throws -> JSONValue {
        let data = try JSONEncoder().encode(value)
        #expect(try JSONDecoder().decode(T.self, from: data) == value)
        return try JSONDecoder().decode(JSONValue.self, from: data)
    }

    private func expectUpgrade<T>(_ operation: @MainActor () async throws -> T) async {
        do {
            _ = try await operation()
            Issue.record("Expected an upgrade error for a missing capability")
        } catch MacError.server(let message) {
            #expect(message.hasPrefix("请更新 Mac 端 ELO 以"))
        } catch {
            Issue.record("Unexpected error: \(error)")
        }
    }
}

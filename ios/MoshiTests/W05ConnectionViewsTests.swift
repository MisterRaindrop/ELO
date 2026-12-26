import Foundation
import MoshiCore
import SwiftUI
import XCTest
@testable import Moshi

final class W05ConnectionViewsTests: XCTestCase {
    @MainActor func testRouteLabelsDistinguishTunnelOriginsAndAddressBoundaries() {
        let cases = [
            "Tailscale": ["100.64.0.1", "100.127.255.255", "MyMac.TS.NET"],
            "LAN": ["localhost", "127.0.0.1", "[::1]", "dev.local", "10.0.0.10", "172.16.0.1",
                    "172.31.0.1", "192.168.255.1", "moshi.local:8443"],
            "Relay": ["moshi.local", "relay.example.test", "100.63.255.255", "100.128.0.1",
                      "172.15.0.1", "172.32.0.1", "192.169.0.1", "100.64.name.1.2"]
        ]
        for (label, hosts) in cases {
            for host in hosts {
                XCTAssertEqual(MacConnectionRoute.activeRouteLabel(for: URL(string: "https://\(host)")), label, host)
            }
        }
        XCTAssertEqual(MacConnectionRoute.activeRouteLabel(for: nil, language: .en), "Not Paired")
        XCTAssertEqual(MacConnectionRoute.activeRouteLabel(for: nil, language: .zhHans), "未配对")
    }

    @MainActor func testUptimeRoundingAndOfflineViewLayout() {
        for (seconds, label) in [(59, "59 秒"), (60, "1 分钟"), (3599, "59 分钟"),
                                 (3600, "1 小时 0 分钟"), (7261, "2 小时 1 分钟")] {
            XCTAssertEqual(ConnectionDiagnosticsView.formatUptime(seconds), label)
        }
        let host = UIHostingController(rootView: NavigationStack {
            ConnectionDiagnosticsView()
        }.environment(WorkspaceStore()))
        for width in [320.0, 390.0] {
            let available = CGSize(width: width, height: 844)
            let size = host.sizeThatFits(in: available)
            XCTAssertGreaterThan(size.height, 0)
            XCTAssertGreaterThan(size.width, 0)
            XCTAssertLessThanOrEqual(size.width, available.width)
        }
    }

    @MainActor func testReportOmitsRawErrorsAndDistinguishesLocalActions() {
        let store = WorkspaceStore()
        store.connectionRestorationFailed(NSError(domain: "private.example", code: 42,
            userInfo: [NSLocalizedDescriptionKey: "Bearer sample-private-value"]))
        let report = MacConnectionView.diagnosticsReport(store: store, language: .en, localFailure: false)
        XCTAssertTrue(report.contains("Not Paired"))
        XCTAssertTrue(report.contains("Remote sync failed"))
        XCTAssertTrue(report.contains("Could not read Mac pairing information"))
        XCTAssertFalse(report.contains("sample-private-value"))
        let local = MacConnectionView.diagnosticsReport(store: store, language: .zhHans, localFailure: true)
        XCTAssertTrue(local.contains("本机配对或连接操作失败"))
        XCTAssertTrue(local.contains("无法读取 Mac 配对信息"))
        XCTAssertFalse(local.contains("private.example"))
    }

    @MainActor func testPendingSyncReportDoesNotLeakPairingOrEndpoint() async throws {
        final class EmptyDisk: WorkspacePersistence {
            func load(defaultSnapshot: WorkspaceSnapshot) throws -> WorkspaceDocument? { nil }
            func save(_ document: WorkspaceDocument, changes: WorkspaceChanges) throws {}
        }
        let store = WorkspaceStore()
        let mac = PairedMac(baseURL: URL(string: "https://private.ts.net")!, fingerprint: String(repeating: "f", count: 64),
                            token: "test-bearer", name: "private-name", deviceID: "private-device")
        try await store.connect(to: MacClient(credentials: mac), persistence: EmptyDisk())
        store.preferences.preferredConnectionPath = "LAN"
        let report = MacConnectionView.diagnosticsReport(store: store, language: .en, localFailure: false)
        XCTAssertTrue(report.contains("Pending Sync"))
        XCTAssertTrue(report.contains("Direct Tailscale"))
        XCTAssertTrue(report.contains("Preferred Route: LAN"))
        for field in [mac.token, mac.name, mac.deviceID, mac.fingerprint, "private.ts.net"] {
            XCTAssertFalse(report.contains(field))
        }
    }
}

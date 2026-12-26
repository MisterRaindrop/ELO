import Foundation
import Network
import Testing
@testable import MoshiCore

@Suite struct ConnectionDiagnosisTests {
    @Test func namesTheLikelyCause() {
        #expect(ConnectionDiagnosis.explain(URLError(.timedOut)).cause.contains("超时"))
        #expect(ConnectionDiagnosis.explain(NWError.posix(.ECONNREFUSED)).check.contains("手机连接"))
        #expect(ConnectionDiagnosis.explain(NWError.posix(.ECONNRESET)).cause.contains("中途"))
        #expect(ConnectionDiagnosis.explain(MacError.server("Mac 证书验证失败，请在 Mac 重新生成二维码配对。")).check.contains("重新生成二维码"))
        #expect(ConnectionDiagnosis.explain(MacNetworkAccessError.localNetworkDenied).check.contains("本地网络"))
        #expect(ConnectionDiagnosis.explain(MacError.server("临时服务不可用")).check.contains("手机连接"))
        #expect(ConnectionDiagnosis.explain(MacError.server("设备授权已失效，请重新配对")).check.contains("重新生成二维码"))
    }

    @Test func logKeepsTheLastEvents() {
        var log = ConnectionLog()
        for index in 0..<(ConnectionLog.capacity + 5) { log.record("事件 \(index)") }
        #expect(log.lines.count == ConnectionLog.capacity)
        #expect(log.lines.last?.hasSuffix("事件 \(ConnectionLog.capacity + 4)") == true)
    }

    @MainActor @Test func refreshRecordsShareableDiagnosticsAndClearsTheCauseOnRecovery() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let disk = FileWorkspacePersistence(url: directory.appending(path: "cache.json"))
        let credentials = PairedMac(
            baseURL: URL(string: "https://127.0.0.1:48847")!,
            fingerprint: String(repeating: "a", count: 64),
            token: "test-secret",
            name: "Test Mac",
            deviceID: "test-device"
        )
        let store = WorkspaceStore()
        try await store.connect(to: MacClient(credentials: credentials), persistence: disk)
        await store.refreshRemote(using: {
            throw MacError.server("Unexpected response with Bearer \(credentials.token)")
        })

        let diagnosis = try #require(store.connectionDiagnosis)
        #expect(store.connectionError != nil)
        #expect(!diagnosis.cause.contains(credentials.token))
        #expect(!diagnosis.check.contains(credentials.token))
        #expect(store.connectionLog.lines.count == 1)
        #expect(!store.connectionLog.lines.contains { $0.contains(credentials.token) })
        #expect(store.connectionLog.lines.first?.hasSuffix(diagnosis.cause) == true)

        await store.refreshRemote(using: {
            MacSnapshotResponse(workspace: PreviewData.workspace(), name: credentials.name,
                                version: "test", protocol: 1, capabilities: [])
        })

        #expect(store.connectionError == nil)
        #expect(store.connectionDiagnosis == nil)
        #expect(store.connectionLog.lines.last?.hasSuffix("已恢复连接") == true)
    }
}

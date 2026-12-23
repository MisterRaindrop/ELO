import XCTest
import Foundation
@testable import MoshiCore

/// Explicit opt-in device check. Contains no pairing secret or user credentials,
/// and only requests the service's public, read-only health endpoint.
final class DeviceNetworkProbeTests: XCTestCase {
    func testPinnedMacHealthFromDevice() async throws {
        #if targetEnvironment(simulator)
        throw XCTSkip("Physical-device diagnostic only")
        #else
        guard let file = Bundle(for: Self.self).url(forResource: "DeviceNetworkProbe", withExtension: "json") else {
            throw XCTSkip("No explicit device diagnostic target")
        }
        struct Target: Decodable { let url: URL; let fingerprint: String }
        let target = try JSONDecoder().decode(Target.self, from: Data(contentsOf: file))
        let transport = PinnedHTTPTransport(origin: target.url, fingerprint: target.fingerprint)
        var request = URLRequest(url: target.url.appending(path: "v1/health"))
        request.timeoutInterval = 12
        let (data, response) = try await transport.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Int])
        XCTAssertEqual(body["protocol"], 1)
        #endif
    }
}

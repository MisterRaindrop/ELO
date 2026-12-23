import Foundation
import XCTest
@testable import Moshi
@testable import MoshiCore

@MainActor final class SecretRequestSheetTests: XCTestCase {
    func testISO8601ParsingSupportsFractionalAndWholeSeconds() throws {
        let fractional = try XCTUnwrap(SecretRequestFormatting.parseISO8601("2026-12-12T10:25:30.123Z"))
        let whole = try XCTUnwrap(SecretRequestFormatting.parseISO8601("2026-12-12T10:25:30Z"))
        XCTAssertEqual(fractional.timeIntervalSince(whole), 0.123, accuracy: 0.005)
        XCTAssertNil(SecretRequestFormatting.parseISO8601("not-a-timestamp"))
    }

    func testRemainingSecondsFallsBackToTTLAndClampsAtZero() {
        let reference = Date(timeIntervalSince1970: 1_797_071_100) // 2026-12-12T10:25:00Z
        XCTAssertEqual(
            SecretRequestFormatting.remainingSeconds(
                expiresAt: "2026-12-12T10:25:30Z",
                fallbackTTL: 300,
                now: reference
            ),
            30
        )
        XCTAssertEqual(
            SecretRequestFormatting.remainingSeconds(
                expiresAt: "2026-12-12T10:24:00Z",
                fallbackTTL: 300,
                now: reference
            ),
            0
        )
        XCTAssertEqual(
            SecretRequestFormatting.remainingSeconds(
                expiresAt: "invalid",
                fallbackTTL: 120,
                now: reference
            ),
            120
        )
    }

    func testCountdownAndTTLFormatting() {
        XCTAssertEqual(SecretRequestFormatting.formatCountdown(0), "0:00")
        XCTAssertEqual(SecretRequestFormatting.formatCountdown(65), "1:05")
        XCTAssertEqual(SecretRequestFormatting.formatCountdown(3661), "1:01:01")

        XCTAssertEqual(SecretRequestFormatting.formatTTL(45, in: .en), "45s")
        XCTAssertEqual(SecretRequestFormatting.formatTTL(300, in: .en), "5m")
        XCTAssertEqual(SecretRequestFormatting.formatTTL(3600, in: .en), "1h")
        XCTAssertEqual(SecretRequestFormatting.formatTTL(300, in: .zhHans), "5 分钟")
        XCTAssertEqual(SecretRequestFormatting.formatTTL(45, in: .zhHans), "45 秒")
    }

    func testDeliveryLabelsAndSymbols() {
        XCTAssertEqual(SecretRequestDelivery.file.localizedLabel(in: .en), "Temp File")
        XCTAssertEqual(SecretRequestDelivery.file.localizedLabel(in: .zhHans), "临时文件")
        XCTAssertEqual(SecretRequestDelivery.keychain.localizedLabel(in: .en), "Mac Keychain")
        XCTAssertEqual(SecretRequestDelivery.handle.localizedLabel(in: .en), "Secure Handle")
        XCTAssertEqual(SecretRequestDelivery.unknown("socket").localizedLabel(in: .en), "socket")
        XCTAssertEqual(SecretRequestDelivery.unknown("").localizedLabel(in: .en), "Custom")
        XCTAssertFalse(SecretRequestDelivery.file.symbolName.isEmpty)
    }
}

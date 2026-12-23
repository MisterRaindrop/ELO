import Foundation
import MoshiCore
import UIKit
import XCTest
@testable import Moshi

@MainActor final class BotAvatarResolverTests: XCTestCase {
    private let tinyPNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"

    func testRegistryMatchesDesktopAndEveryAnimalAssetLoads() {
        let expected = [
            "fox": "🦊", "cat": "🐱", "shiba": "🐶", "panda": "🐼",
            "owl": "🦉", "turtle": "🐢", "whale": "🐳", "penguin": "🐧",
            "bear": "🐻", "rabbit": "🐰", "koala": "🐨", "lion": "🦁",
            "tiger": "🐯", "raccoon": "🦝", "hedgehog": "🦔", "otter": "🦦",
            "hamster": "🐹", "frog": "🐸", "monkey": "🐵", "elephant": "🐘",
            "octopus": "🐙", "seal": "🦭", "clownfish": "🐠", "redpanda": "🐾",
        ]
        XCTAssertEqual(BotAvatarResolver.animalIDToEmoji, expected)
        for (id, emoji) in expected {
            XCTAssertEqual(BotAvatarResolver.emojiToAnimalID[emoji], id)
            XCTAssertEqual(BotAvatarResolver.emojiToAnimalID[emoji + "\u{FE0F}"], id)
            XCTAssertNotNil(UIImage(named: "bot-animal-\(id)"), "Missing asset for \(id)")
        }
    }

    func testExplicitAnimalIDTakesPrecedence() {
        let bot: JSONValue = ["avatarAnimalId": "otter", "avatarKind": "animal", "avatar": "fox"]
        XCTAssertEqual(BotAvatarResolver.animalAssetName(for: bot), "bot-animal-otter")
    }

    func testAnimalKindResolvesAnIDWhenExplicitIDIsUnknown() {
        let bot: JSONValue = ["avatarAnimalId": "unknown", "avatarKind": "animal", "avatar": "clownfish"]
        XCTAssertEqual(BotAvatarResolver.animalAssetName(for: bot), "bot-animal-clownfish")
    }

    func testLegacyEmojiResolvesWithOrWithoutVariationSelectors() {
        for emoji in ["🦊", "🦊\u{FE0F}"] {
            XCTAssertEqual(BotAvatarResolver.animalAssetName(for: ["avatar": .string(emoji)]), "bot-animal-fox")
        }
        for emoji in ["🐻‍❄", "🐻‍❄️", "🐻\u{FE0F}\u{200D}❄\u{FE0F}"] {
            let bot: JSONValue = ["avatarKind": "emoji", "avatar": .string(emoji)]
            XCTAssertEqual(BotAvatarResolver.animalAssetName(for: bot), "bot-animal-bear")
        }
    }

    func testUnknownAnimalAndNonAnimalTextDoNotResolve() {
        XCTAssertNil(BotAvatarResolver.animalAssetName(for: ["avatarAnimalId": "dinosaur"]))
        XCTAssertNil(BotAvatarResolver.animalAssetName(for: ["avatarKind": "animal", "avatar": "🦖"]))
        XCTAssertNil(BotAvatarResolver.animalAssetName(for: ["avatarKind": "monogram", "avatar": "fox"]))
    }

    func testCustomImageDecodesAndReusesCachedInstance() throws {
        let avatar = JSONValue.string("data:image/png;base64,\(tinyPNG)")
        let image = try XCTUnwrap(BotAvatarResolver.customImage(for: ["id": "first", "avatar": avatar]))
        XCTAssertEqual(image.size, CGSize(width: 1, height: 1))
        XCTAssertTrue(BotAvatarResolver.customImage(for: ["id": "second", "avatar": avatar]) === image)
    }

    func testCustomImageDecodesAvatarDataUrlWithEmptyLegacyAvatar() throws {
        let bot: JSONValue = [
            "avatar": "", "avatarKind": "monogram", "avatarPicture": true,
            "avatarDataUrl": .string("data:image/png;base64,\(tinyPNG)"),
        ]
        let image = try XCTUnwrap(BotAvatarResolver.customImage(for: bot))
        XCTAssertEqual(image.size, CGSize(width: 1, height: 1))
    }

    func testCustomImagePrefersAvatarDataUrlOverLegacyImageURL() {
        let bot: JSONValue = [
            "avatar": "data:image/png;base64,!!!",
            "avatarDataUrl": .string("data:image/png;base64,\(tinyPNG)"),
        ]
        XCTAssertNotNil(BotAvatarResolver.customImage(for: bot))
    }

    func testCustomImageFallsBackToAvatarWithoutAnImageDataUrl() throws {
        let avatar = JSONValue.string("data:image/png;base64,\(tinyPNG)")
        let legacyImage = try XCTUnwrap(BotAvatarResolver.customImage(for: ["avatar": avatar]))
        for dataURL in ["", "https://example.com/avatar.png", "data:text/plain;base64,\(tinyPNG)"] {
            let bot: JSONValue = ["avatar": avatar, "avatarDataUrl": .string(dataURL)]
            XCTAssertTrue(BotAvatarResolver.customImage(for: bot) === legacyImage, dataURL)
        }
    }

    func testCustomImageRejectsInvalidAndNonImageDataURLs() {
        for avatar in [
            "https://example.com/avatar.png",
            "data:text/plain;base64,\(tinyPNG)",
            "data:image/;base64,\(tinyPNG)",
            "data:image/png,\(tinyPNG)",
            "data:image/png;base64,!!!",
            "data:image/png;base64,bm90IGFuIGltYWdl",
        ] {
            XCTAssertNil(BotAvatarResolver.customImage(for: ["avatar": .string(avatar)]), avatar)
        }
    }

    func testCustomImageRejectsPayloadAbove256KiB() throws {
        var bytes = try XCTUnwrap(Data(base64Encoded: tinyPNG))
        bytes.append(Data(repeating: 0, count: 256 * 1024 - bytes.count))
        let atLimit: JSONValue = ["avatar": .string("data:image/png;base64,\(bytes.base64EncodedString())")]
        XCTAssertNotNil(BotAvatarResolver.customImage(for: atLimit))

        bytes.append(0)
        let overLimit: JSONValue = ["avatar": .string("data:image/png;base64,\(bytes.base64EncodedString())")]
        XCTAssertNil(BotAvatarResolver.customImage(for: overLimit))
    }

    func testAntigravityColorAssetLoadsInOriginalRenderingMode() throws {
        let icon = try XCTUnwrap(UIImage(named: "agent-antigravity-color"))
        XCTAssertEqual(icon.renderingMode, .alwaysOriginal)
    }
}

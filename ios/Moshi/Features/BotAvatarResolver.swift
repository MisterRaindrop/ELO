import Foundation
import MoshiCore
import UIKit

enum BotAvatarResolver {
    /// Matches the desktop registry in `src/shared/bot-animals.ts`.
    static let animalIDToEmoji: [String: String] = [
        "fox": "🦊",
        "cat": "🐱",
        "shiba": "🐶",
        "panda": "🐼",
        "owl": "🦉",
        "turtle": "🐢",
        "whale": "🐳",
        "penguin": "🐧",
        "bear": "🐻",
        "rabbit": "🐰",
        "koala": "🐨",
        "lion": "🦁",
        "tiger": "🐯",
        "raccoon": "🦝",
        "hedgehog": "🦔",
        "otter": "🦦",
        "hamster": "🐹",
        "frog": "🐸",
        "monkey": "🐵",
        "elephant": "🐘",
        "octopus": "🐙",
        "seal": "🦭",
        "clownfish": "🐠",
        "redpanda": "🐾",
    ]

    private static let emojiVariationSelector = "\u{FE0F}"

    static let emojiToAnimalID: [String: String] = {
        // Both presentations of the polar-bear emoji use the bear asset.
        var lookup = ["🐻‍❄": "bear", "🐻‍❄️": "bear"]
        for (id, emoji) in animalIDToEmoji {
            lookup[emoji] = id
            lookup[emoji + emojiVariationSelector] = id
        }
        return lookup
    }()

    /// Checks the explicit animal ID, then an animal-kind ID, then a legacy emoji.
    static func animalAssetName(for bot: JSONValue) -> String? {
        if let id = bot["avatarAnimalId"].string, animalIDToEmoji[id] != nil {
            return "bot-animal-\(id)"
        }
        guard let avatar = bot["avatar"].string, !avatar.hasPrefix("data:") else { return nil }
        if bot["avatarKind"].string == "animal", animalIDToEmoji[avatar] != nil {
            return "bot-animal-\(avatar)"
        }
        let emoji = avatar.replacingOccurrences(of: emojiVariationSelector, with: "", options: .literal)
        return emojiToAnimalID[emoji].map { "bot-animal-\($0)" }
    }

    private static let maxPayloadBytes = 256 * 1024
    private static let maxBase64Bytes = 4 * ((maxPayloadBytes + 2) / 3)
    // NSCache supports concurrent lookups/inserts, including synchronous compatibility callers.
    nonisolated(unsafe) private static let imageCache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 32
        cache.totalCostLimit = 8 * 1024 * 1024
        return cache
    }()

    static func customURL(for bot: JSONValue) -> String? {
        let dataURL = bot["avatarDataUrl"].string.flatMap { $0.hasPrefix("data:image/") ? $0 : nil }
        guard let url = dataURL ?? bot["avatar"].string, url.hasPrefix("data:image/") else { return nil }
        return url
    }

    /// The UI invokes this synchronous decoder on ChatImageDecoder's executor.
    static func customImage(for bot: JSONValue) -> UIImage? {
        guard let url = customURL(for: bot), let comma = url.firstIndex(of: ",") else { return nil }
        let encoded = url[url.index(after: comma)...]
        guard encoded.utf8.count <= maxBase64Bytes else { return nil }

        let key = url as NSString
        if let cached = imageCache.object(forKey: key) { return cached }

        guard url[..<comma].wholeMatch(of: /^data:image\/[A-Za-z0-9.+_-]+;base64$/) != nil,
              let data = Data(base64Encoded: String(encoded)), data.count <= maxPayloadBytes,
              let image = ChatImageDecoder.decode(data, pixels: 160) else { return nil }

        let pixelBytes = image.cgImage.map { $0.bytesPerRow * $0.height } ?? data.count
        imageCache.setObject(image, forKey: key, cost: pixelBytes + 2 * key.length)
        return image
    }
}

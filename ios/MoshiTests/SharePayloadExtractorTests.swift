import Foundation
import UniformTypeIdentifiers
import XCTest
@testable import Moshi

final class SharePayloadExtractorTests: XCTestCase {
    func testShareExtensionBundleIdentifiersResolveToTheHostSchemeAndGroup() {
        let prefix = "com.misterraindrop.moshi.ios"
        let groupPrefix = "group.com.misterraindrop.moshi"
        for channel in ["", ".dev", ".dev2", ".dev3"] {
            let appID = prefix + channel
            let extensionID = appID + ".share"
            let scheme = channel.isEmpty ? "moshi" : "moshi-" + channel.dropFirst()
            let group = groupPrefix + channel + ".shared"
            XCTAssertEqual(SharePayloadExtractor.hostAppScheme(for: extensionID), scheme)
            XCTAssertEqual(MoshiShareInboxStore.appGroupIdentifier(for: appID), group)
            XCTAssertEqual(MoshiShareInboxStore.appGroupIdentifier(for: extensionID), group)
            XCTAssertEqual(MoshiWidgetStore.appGroupIdentifier(for: extensionID), group)
            XCTAssertEqual(MoshiWidgetStore.appGroupIdentifier(for: appID + ".widgets"), group)
        }
        XCTAssertEqual(SharePayloadExtractor.hostAppScheme(for: nil), "moshi")
    }

    @MainActor func testExtractsTextAndURLAndEnqueuesPayload() async throws {
        let root = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let store = MoshiShareInboxStore(containerURL: root)
        let url = try XCTUnwrap(URL(string: "https://example.com/article?q=moshi"))
        let item = NSExtensionItem()
        item.attributedContentText = NSAttributedString(string: "分享标题")
        item.attachments = [
            NSItemProvider(item: "分享说明" as NSString, typeIdentifier: UTType.plainText.identifier),
            NSItemProvider(item: url as NSURL, typeIdentifier: UTType.url.identifier),
        ]

        let (payload, openURL) = try await SharePayloadExtractor.extract(
            from: [item], store: store, bundleIdentifier: "com.misterraindrop.moshi.ios.dev2.share"
        )

        XCTAssertEqual(payload.text, "分享标题\n分享说明")
        XCTAssertEqual(payload.url, url)
        XCTAssertTrue(payload.filePaths.isEmpty)
        XCTAssertEqual(openURL.scheme, "moshi-dev2")
        XCTAssertEqual(MoshiDeepLink.parse(openURL), .incomingShare(id: payload.id))
        XCTAssertEqual(MoshiShareInboxStore(containerURL: root).pending(), [payload])
    }

    @MainActor func testCopiesDuplicateNamedFilesAndImageIntoTheSharedDirectory() async throws {
        let root = temporaryDirectory()
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let originalURL = root.appending(component: "shared.png")
        let fileData = Data("file bytes".utf8)
        let imageData = try XCTUnwrap(Data(base64Encoded:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM9sAAAAASUVORK5CYII="
        ))
        try fileData.write(to: originalURL)
        let file = NSItemProvider(item: originalURL as NSURL, typeIdentifier: UTType.fileURL.identifier)
        let image = NSItemProvider()
        image.suggestedName = "shared.png"
        image.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { completion in
            completion(imageData, nil)
            return nil
        }
        let data = NSItemProvider()
        data.suggestedName = "shared.png"
        let rawData = Data([0, 1, 2, 255])
        data.registerDataRepresentation(forTypeIdentifier: UTType.data.identifier, visibility: .all) { completion in
            completion(rawData, nil)
            return nil
        }
        let item = NSExtensionItem()
        item.attachments = [file, image, data]
        let store = MoshiShareInboxStore(containerURL: root)

        let (payload, _) = try await SharePayloadExtractor.extract(from: [item], store: store)
        try FileManager.default.removeItem(at: originalURL)

        XCTAssertNil(payload.url)
        XCTAssertEqual(Set(payload.filePaths).count, 3)
        XCTAssertTrue(payload.filePaths.allSatisfy { $0.hasPrefix(store.sharedAttachmentsDirectory().path + "/") })
        XCTAssertEqual(try payload.filePaths.map { try Data(contentsOf: URL(fileURLWithPath: $0)) },
                       [fileData, imageData, rawData])
        XCTAssertEqual(store.pending(), [payload])
    }

    @MainActor func testFailedProviderLeavesNoRecordOrStagedAttachment() async throws {
        let root = temporaryDirectory()
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let originalURL = root.appending(component: "attachment.txt")
        try Data("file bytes".utf8).write(to: originalURL)
        let item = NSExtensionItem()
        item.attachments = [
            NSItemProvider(item: originalURL as NSURL, typeIdentifier: UTType.fileURL.identifier),
            NSItemProvider(item: root.appending(component: "missing.txt") as NSURL, typeIdentifier: UTType.fileURL.identifier),
        ]
        let store = MoshiShareInboxStore(containerURL: root)

        do {
            _ = try await SharePayloadExtractor.extract(from: [item], store: store)
            XCTFail("A missing source file should fail the share")
        } catch {
            XCTAssertTrue(store.pending().isEmpty)
            XCTAssertTrue(try FileManager.default.contentsOfDirectory(
                at: store.sharedAttachmentsDirectory(), includingPropertiesForKeys: nil
            ).isEmpty)
        }
    }

    private func temporaryDirectory() -> URL {
        FileManager.default.temporaryDirectory.appending(component: UUID().uuidString, directoryHint: .isDirectory)
    }
}

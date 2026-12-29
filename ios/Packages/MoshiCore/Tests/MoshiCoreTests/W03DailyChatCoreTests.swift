import Foundation
import Testing
@testable import MoshiCore

struct W03DailyChatCoreTests {
    @Test func pinDatesTakePrecedenceAndTiesAreDeterministic() {
        func summary(_ id: String, updated: String, pinned: Bool = false, at date: String? = nil) -> DailyChatSummary {
            DailyChatSummary(id: id, title: id, driver: "codex", binding: [:], status: "idle",
                             pinned: pinned, pinnedAt: date, updatedAt: updated, lastReplySeq: 1,
                             readReplySeq: nil, unread: false, hasPendingPrompt: false, permission: nil, promotedTargets: nil)
        }
        let chats = [
            summary("z", updated: "01"), summary("b", updated: "09"),
            summary("pin", updated: "12", pinned: true), summary("a", updated: "09"),
            summary("first", updated: "02", pinned: true, at: "11"),
            summary("second", updated: "08", pinned: true, at: "10")
        ]
        let expected = ["first", "second", "pin", "a", "b", "z"]
        #expect(chats.sorted(by: DailyChatSummary.displayOrder).map(\.id) == expected)
        #expect(chats.reversed().sorted(by: DailyChatSummary.displayOrder).map(\.id) == expected)
    }

    @Test func targetIdentityAndUploadedImageRoundTrip() throws {
        let target = DailyChatTarget(kind: "terminal-session", targetId: "session", hostId: "mac", cwd: "/tmp", label: "shell")
        #expect(target.id == "session")
        let image = DailyChatImage(name: "图片.jpg", mimeType: "image/jpeg", data: "YWJj")
        #expect(image.payload == ["name": "图片.jpg", "mimeType": "image/jpeg", "data": "YWJj"])
        #expect(try JSONDecoder().decode(DailyChatImage.self, from: JSONEncoder().encode(image.payload)) == image)
    }

    @Test func modelAvailabilityAndSelection() {
        for (status, label, selectable) in [
            ("ready", "可用", true), ("candidate", "待验证", true),
            ("unconfigured", "未配置", false), ("offline", "不可用", false)
        ] {
            let option = model(status, binding: [:])
            #expect(option.statusLabel == label)
            #expect(option.isSelectable == selectable)
        }
    }

    @Test func legacyVariantsMatchOnlyTheirProviderAndAccount() throws {
        let raw = #"""
        {
          "id":"[\"antigravity\",\"a\",\"neon\"]", "driver":"antigravity",
          "providerLabel":"Antigravity", "label":"Neon", "status":"ready",
          "binding":{"kind":"cli","provider":"antigravity","accountId":"a","model":"neon"},
          "variants":{"xhigh":"neon-xhigh"},
          "capabilities":{"supportsImages":true,"supportsEffort":true,"supportedEfforts":["xhigh"]}
        }
        """#
        let family = try JSONDecoder().decode(DailyChatModelOption.self, from: Data(raw.utf8))
        let saved: JSONValue = ["kind":"cli", "provider":"antigravity", "accountId":"a", "model":"neon-xhigh"]
        #expect(family.matches(saved))
        #expect(family.variantEffort(for: "neon-xhigh") == "xhigh")
        #expect(!family.matches(["kind":"cli", "provider":"codex", "accountId":"a", "model":"neon-xhigh"]))
        #expect(!family.matches(["kind":"cli", "provider":"antigravity", "accountId":"b", "model":"neon-xhigh"]))
        let options = [model("ready", binding: ["provider": "codex", "model": "neon-xhigh"]), family]
        #expect(DailyChatModelOption.resolve(savedID: #"["antigravity","a","neon-xhigh"]"#, in: options) == family)
        #expect(DailyChatModelOption.resolve(savedID: #"["antigravity","a","removed"]"#, in: options) == family)
    }

    @Test func bindingIdentityIgnoresEffortButIncludesAccountAndEndpoint() {
        let fields: [String: JSONValue] = [
            "kind": "cli", "provider": "codex", "model": "mini", "accountId": "a", "endpointFingerprint": "host"
        ]
        let cli = model("ready", binding: .object(fields))
        let high = cli.binding(effort: "high")
        #expect(high["effort"] == "high")
        #expect(cli.matches(high))
        #expect(cli.binding(effort: "unsupported")["effort"] == "auto")
        #expect(cli.binding == .object(fields))
        for field in fields.keys {
            var changed = fields
            changed[field] = "different"
            #expect(!cli.matches(.object(changed)))
        }
        for binding: JSONValue in [["kind": "api", "effort": "off"], .null] {
            #expect(model("ready", binding: binding).binding(effort: "high") == binding)
        }
    }

    @Test func onlyCurrentCursorAndChatCanExtendTheTimeline() {
        var timeline = DailyChatTimeline()
        #expect(timeline.events.isEmpty)
        let older = page(["a", "a", "b"], cursor: "first")
        #expect(timeline.prepend(older, cursor: "before") == false)
        timeline.update(page(["b", "c"], cursor: "before"))
        timeline.update(page(["wrong"], chat: "other"))
        #expect(timeline.prepend(page(["wrong"], chat: "other"), cursor: "before") == false)
        #expect(timeline.prepend(older, cursor: "stale") == false)
        #expect(timeline.prepend(older, cursor: "before") == true)
        #expect(timeline.prepend(older, cursor: "before") == false)
        #expect(timeline.history.map(\.id) == ["a"])
        #expect(timeline.prepend(page(["a"], cursor: "old"), cursor: "first") == true)
        #expect(timeline.events.map(\.id) == ["a", "b", "c"])
        timeline.update(page(["a", "b", "c", "d"], cursor: "new"))
        #expect(timeline.events.map(\.id) == ["a", "b", "c", "d"])
        #expect(timeline.earlierCursor == "new")
    }

    @Test func attachmentBudgetIncludesHistoryAndKeepsWholeEventsNewestFirst() {
        let part = DailyChatImage(name: "chunk", mimeType: "image/png", data: String(repeating: "A", count: 4_000_000))
        var timeline = DailyChatTimeline()
        timeline.update(page(["b", "c"], cursor: "before", images: ["b": [part], "c": [part, part]]))
        #expect(timeline.cachedImageEventIDs == ["b", "c"])
        #expect(timeline.prepend(page(["a"], images: ["a": [part]]), cursor: "before") == true)
        #expect(timeline.cachedImageEventIDs == ["b", "c"])
        timeline.update(page(["c", "d"], images: ["d": [part, part]]))
        #expect(timeline.cachedImageEventIDs == ["d"])
        #expect(timeline.images["d"] == [part, part])
        timeline.update(page(["d", "e"], images: ["e": [part, part, part, part]]))
        #expect(timeline.images.isEmpty)
    }

    private func model(_ status: String, binding: JSONValue) -> DailyChatModelOption {
        .init(id: "m", driver: "codex", providerLabel: "Codex", label: "Mini", status: status,
              unavailableReason: nil, binding: binding, isDefault: nil,
              capabilities: .init(supportsImages: true, supportsEffort: true, supportedEfforts: ["low", "high"]))
    }

    private func page(_ ids: [String], chat: String = "chat", cursor: String? = nil,
                      images: [String: [DailyChatImage]]? = nil) -> DailyChatPage {
        let events = ids.map { DailyChatEvent(id: $0, kind: "user", text: $0, name: nil, callID: nil,
                                              model: nil, failed: nil, turnActivity: nil) }
        return .init(chatId: chat, snapshotVersion: 1,
                     snapshot: .init(agent: "codex", model: nil, status: "idle", reason: nil, cannotSend: nil,
                                     events: events, prompt: nil),
                     earlierCursor: cursor, recoveryTurnId: nil, activeTurnId: nil, lastReplySeq: nil,
                     workingDirectory: nil, imagesByEvent: images)
    }
}

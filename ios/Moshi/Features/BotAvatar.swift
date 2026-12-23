import SwiftUI
import MoshiCore

/// A Bot's round avatar as the Mac draws it: an emoji, a symbol or initials on
/// one of the Mac's system colours; without a chosen colour the Bot id picks one.
struct BotAvatar: View {
    let bot: JSONValue
    var size: CGFloat = 46
    @State private var custom: UIImage?

    var body: some View {
        let url = BotAvatarResolver.customURL(for: bot)
        let tint = Self.tint(seed: bot["id"].string ?? bot["name"].string ?? "", colorID: bot["avatarColor"].string)
        ZStack {
            if let custom, url != nil {
                Image(uiImage: custom)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(Circle())
            } else if let assetName = BotAvatarResolver.animalAssetName(for: bot) {
                Image(assetName)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(Circle())
            } else {
                Circle().fill(LinearGradient(colors: [tint.from, tint.to], startPoint: .top, endPoint: .bottom))
                content.foregroundStyle(tint.ink)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
        .task(id: url) {
            custom = nil
            guard url != nil else { return }
            let image = await ChatImageDecoder.shared.avatar(bot)
            if !Task.isCancelled { custom = image }
        }
    }

    @ViewBuilder private var content: some View {
        let avatar = bot["avatar"].string.flatMap { $0.hasPrefix("data:") ? nil : $0 } ?? ""
        let name = bot["name"].string ?? ""
        switch bot["avatarKind"].string {
        case "symbol":
            if let symbol = Self.symbol(avatar) {
                Image(systemName: symbol).font(.system(size: size * 0.42, weight: .semibold))
            } else { monogramText(name) }
        case "monogram", "image": monogramText(name)
        default:
            if avatar.isEmpty { monogramText(name) } else { Text(avatar).font(.system(size: size * 0.5)) }
        }
    }

    private func monogramText(_ name: String) -> some View {
        Text(Self.monogram(name)).font(.system(size: size * 0.4, weight: .bold, design: .rounded))
    }

    /// What the lock-screen card draws for this Bot: the same text or symbol and colors as here.
    static func activityFace(_ bot: JSONValue) -> (text: String?, symbol: String?, tint: [UInt32]) {
        let tint = tint(seed: bot["id"].string ?? bot["name"].string ?? "", colorID: bot["avatarColor"].string).hex
        let avatar = bot["avatar"].string.flatMap { $0.hasPrefix("data:") ? nil : $0 } ?? ""
        let name = bot["name"].string ?? ""
        switch bot["avatarKind"].string {
        case "symbol": return symbol(avatar).map { (nil, $0, [tint.from, tint.to, tint.ink]) } ?? (monogram(name), nil, [tint.from, tint.to, tint.ink])
        case "monogram", "image": return (monogram(name), nil, [tint.from, tint.to, tint.ink])
        default: return (avatar.isEmpty ? monogram(name) : avatar, nil, [tint.from, tint.to, tint.ink])
        }
    }

    /// First letters of up to two Latin words, else the first character.
    static func monogram(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = trimmed.first else { return "?" }
        let words = trimmed.split(whereSeparator: \.isWhitespace).filter { $0.first.map { $0.isASCII && ($0.isLetter || $0.isNumber) } ?? false }
        if words.count > 1, let a = words[0].first, let b = words[1].first { return "\(a)\(b)".uppercased() }
        return String(first).uppercased()
    }

    struct Tint {
        let hex: (from: UInt32, to: UInt32, ink: UInt32)
        var from: Color { Color(hex: hex.from) }
        var to: Color { Color(hex: hex.to) }
        var ink: Color { Color(hex: hex.ink) }
    }
    private static let colors: [String: Tint] = [
        "blue": .init(hex: (0x5ea8ff, 0x0a6cf0, 0xffffff)),
        "indigo": .init(hex: (0x8a88ff, 0x4b49d6, 0xffffff)),
        "purple": .init(hex: (0xd48aff, 0x9b3fd6, 0xffffff)),
        "pink": .init(hex: (0xff7a9c, 0xe5305a, 0xffffff)),
        "red": .init(hex: (0xff7b72, 0xe0352b, 0xffffff)),
        "orange": .init(hex: (0xffbd5c, 0xf08400, 0xffffff)),
        "yellow": .init(hex: (0xffe46b, 0xf2c200, 0x4a3800)),
        "green": .init(hex: (0x6fe08d, 0x28a745, 0xffffff)),
        "mint": .init(hex: (0x8ff0ea, 0x2fc4bd, 0x063f3c)),
        "teal": .init(hex: (0x73d6ec, 0x1a9cbf, 0xffffff)),
        "brown": .init(hex: (0xcbb08c, 0x957652, 0xffffff)),
        "graphite": .init(hex: (0xa5a5ab, 0x6c6c72, 0xffffff)),
    ]
    private static let autoTint = ["blue", "green", "orange", "purple", "pink", "teal"]

    /// The Mac hashes the seed's UTF-16 units the same way, so both pick one colour.
    static func tint(seed: String, colorID: String?) -> Tint {
        if let colorID, let tint = colors[colorID] { return tint }
        var hash: UInt32 = 0
        for scalar in seed.unicodeScalars { hash = hash &* 31 &+ UInt32(String(scalar).utf16.first ?? 0) }
        return colors[autoTint[Int(hash % UInt32(autoTint.count))]]!
    }

    /// The Mac's symbol names, drawn with the closest SF Symbol.
    private static let symbols: [String: String] = [
        "terminal": "terminal", "cpu": "cpu", "server": "server.rack", "database": "cylinder.split.1x2",
        "cloud": "cloud", "globe": "globe", "branch": "arrow.triangle.branch", "bug": "ladybug",
        "testtube": "testtube.2", "hammer": "hammer", "wrench": "wrench.adjustable", "gear": "gearshape",
        "shield": "checkmark.shield", "lock": "lock", "key": "key", "chart": "chart.bar",
        "gauge": "gauge.with.dots.needle.33percent", "doc": "doc.text", "folder": "folder", "book": "book",
        "checklist": "checklist", "calendar": "calendar", "bell": "bell", "flag": "flag",
        "paperplane": "paperplane", "bolt": "bolt", "sparkles": "sparkles", "wand": "wand.and.stars",
        "eye": "eye", "cube": "cube", "leaf": "leaf", "heart": "heart",
    ]
    static func symbol(_ name: String) -> String? {
        if let mapped = symbols[name] { return mapped }
        return UIImage(systemName: name) == nil ? nil : name
    }
}

/// "14:05", "昨天", "周三" or "10/28" for a list row.
enum BotListTime {
    nonisolated(unsafe) private static let precise: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter(); formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return formatter
    }()
    nonisolated(unsafe) private static let plain = ISO8601DateFormatter()

    static func date(_ iso: String) -> Date? { precise.date(from: iso) ?? plain.date(from: iso) }

    static func label(_ date: Date, now: Date = .now) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return date.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)) }
        if calendar.isDateInYesterday(date) { return "昨天" }
        if let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day, days < 7 {
            return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][calendar.component(.weekday, from: date) - 1]
        }
        return date.formatted(.dateTime.month(.defaultDigits).day())
    }
}

/// One row of the Bot list: avatar, name, then the status that needs you or
/// is running, else the time; the newest message below.
struct BotListRow<Avatar: View>: View {
    let name: String
    let preview: String
    var status: BotMonitor.Status = .idle
    var time: String = ""
    var pinned = false
    @ViewBuilder let avatar: Avatar
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            avatar
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(name).font(.body.weight(.semibold)).foregroundStyle(palette.ink).lineLimit(1)
                    if pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(palette.faint) }
                    Spacer(minLength: 6)
                    BotStatusLabel(status: status, time: time)
                }
                Text(preview).font(.subheadline).foregroundStyle(palette.secondary).lineLimit(1)
            }
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
    }
}

/// Orange text for what waits on you, a spinner while the Bot works, else the time.
struct BotStatusLabel: View {
    let status: BotMonitor.Status
    var time = ""
    @Environment(\.moshiPalette) private var palette
    var body: some View {
        switch status {
        case .needsYou(let label):
            HStack(spacing: 4) {
                Circle().fill(palette.needDot).frame(width: 6, height: 6)
                Text(label).font(.caption.weight(.semibold)).foregroundStyle(palette.need)
            }.fixedSize().accessibilityElement(children: .combine).accessibilityIdentifier("botStatus.needsYou")
        case .running(let label):
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini).tint(palette.runDot)
                Text(label).font(.caption.weight(.semibold)).foregroundStyle(palette.run)
            }.fixedSize().accessibilityElement(children: .combine).accessibilityIdentifier("botStatus.running")
        case .idle:
            if !time.isEmpty { Text(time).font(.caption).foregroundStyle(palette.faint).fixedSize() }
        }
    }
}

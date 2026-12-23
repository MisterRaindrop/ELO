import Foundation
import MoshiCore

@MainActor
enum FeatureDateFormatter {
    private static let isoWithFraction: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let isoBasic: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static let timeOnly: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter
    }()

    private static let monthDayTime: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd HH:mm"
        return formatter
    }()

    static func format(_ raw: String, lang: ResolvedAppLanguage) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        let parsed: Date?
        if let date = isoWithFraction.date(from: trimmed) ?? isoBasic.date(from: trimmed) {
            parsed = date
        } else if let numeric = Double(trimmed) {
            let seconds = numeric > 10_000_000_000 ? numeric / 1000.0 : numeric
            parsed = Date(timeIntervalSince1970: seconds)
        } else {
            parsed = nil
        }

        guard let date = parsed else { return trimmed }

        if Calendar.current.isDateInToday(date) {
            return lang.t("Today \(timeOnly.string(from: date))", zh: "今天 \(timeOnly.string(from: date))")
        }
        if Calendar.current.isDateInYesterday(date) {
            return lang.t("Yesterday \(timeOnly.string(from: date))", zh: "昨天 \(timeOnly.string(from: date))")
        }
        return monthDayTime.string(from: date)
    }
}

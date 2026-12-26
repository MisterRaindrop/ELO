import Foundation

extension TerminalSurface {
    /// The last nonblank physical row at or below `firstRow` (zero-based)
    /// within the final 33 rows. A keyboard overlay only needs the tail.
    public func lastNonBlankViewportRow(startingAt firstRow: Int) -> Int? {
        guard let grid = size(), grid.columns > 0, firstRow >= 0, firstRow < Int(grid.rows) else { return nil }
        let columns = Int(grid.columns)
        return Self.lastNonBlankRow(in: firstRow ..< Int(grid.rows)) { rows in
            let cells = (rows.lowerBound * columns) ... (rows.upperBound * columns - 1)
            guard let text = readCells(cells, columns: columns, viewport: true)?.text else { return false }
            return text.contains { !$0.isWhitespace }
        }
    }

    /// A filled screen costs a single row read. Skip blank rows in small
    /// blocks, then bisect the first occupied block by physical coordinates.
    /// A soft wrap cannot change the result: no line separators are counted.
    static func lastNonBlankRow(in rows: Range<Int>, hasText: (Range<Int>) -> Bool) -> Int? {
        guard let last = rows.last else { return nil }
        if hasText(last ..< rows.upperBound) { return last }
        // Even for a tall grid the entire probe takes at most eight reads:
        // the final row, four blocks of eight, and three bisections.
        let lowerBound = max(rows.lowerBound, last - 32)
        var end = last
        while end > lowerBound {
            var start = max(lowerBound, end - 8)
            if hasText(start ..< end) {
                while end - start > 1 {
                    let middle = start + (end - start) / 2
                    if hasText(middle ..< end) {
                        start = middle
                    } else {
                        end = middle
                    }
                }
                return start
            }
            end = start
        }
        return nil
    }
}

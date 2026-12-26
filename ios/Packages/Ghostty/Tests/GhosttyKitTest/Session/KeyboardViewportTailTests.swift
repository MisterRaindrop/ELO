@testable import GhosttyTerminal
import Testing

@MainActor
struct KeyboardViewportTailTests {
    @Test
    func `a tall keyboard reveals text above the last 33 rows and below the cursor`() {
        for firstHidden in [40, 46] {
            var probes: [Range<Int>] = []
            let last = TerminalSurface.lastNonBlankRow(in: firstHidden ..< 80) { rows in
                probes.append(rows)
                return rows.contains(10) || rows.contains(44) || rows.contains(firstHidden)
            }
            #expect(last == max(44, firstHidden))
            #expect(probes.allSatisfy { $0.count <= 8 && $0.lowerBound >= firstHidden && $0.upperBound <= 80 })
        }
        #expect(TerminalSurface.lastNonBlankRow(in: 40 ..< 80) { $0.contains(39) } == nil)
    }
}

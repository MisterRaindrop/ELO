import Testing
import MoshiCore

struct SimulatorSessionLifecycleTests {
    @Test func restoringFromPiPWhileInactiveKeepsTheSession() {
        #expect(!shouldStopSimulatorSession(scenePhaseIsBackground: false, isPiPActive: false,
            isPiPStarting: false, isRestoringFromPiP: true, isViewVisible: true))
    }

    @Test func restoreProtectsTheSessionBeforeTheAppAndPreviewReappear() {
        #expect(!shouldStopSimulatorSession(scenePhaseIsBackground: true, isPiPActive: false,
            isPiPStarting: false, isRestoringFromPiP: true, isViewVisible: false))
    }

    @Test func closingPiPInTheBackgroundStopsTheSession() {
        #expect(shouldStopSimulatorSession(scenePhaseIsBackground: true, isPiPActive: false,
            isPiPStarting: false, isRestoringFromPiP: false, isViewVisible: true))
    }

    @Test func anotherTabKeepsActivePiPUntilItCloses() {
        #expect(!shouldStopSimulatorSession(scenePhaseIsBackground: false, isPiPActive: true,
            isPiPStarting: false, isRestoringFromPiP: false, isViewVisible: false))
        #expect(shouldStopSimulatorSession(scenePhaseIsBackground: false, isPiPActive: false,
            isPiPStarting: false, isRestoringFromPiP: false, isViewVisible: false))
    }

    @Test func lockScreenProtectsPiPAndClosesAnInlineOnlySession() {
        #expect(!shouldStopSimulatorSession(scenePhaseIsBackground: true, isPiPActive: true,
            isPiPStarting: false, isRestoringFromPiP: false, isViewVisible: true))
        #expect(shouldStopSimulatorSession(scenePhaseIsBackground: true, isPiPActive: false,
            isPiPStarting: false, isRestoringFromPiP: false, isViewVisible: true))
    }

    @Test func foregroundPiPCloseKeepsTheVisiblePreview() {
        #expect(!shouldStopSimulatorSession(scenePhaseIsBackground: false, isPiPActive: false,
            isPiPStarting: false, isRestoringFromPiP: false, isViewVisible: true))
    }

    @Test func pendingPiPStartKeepsTheSessionThroughNavigationOrBackgrounding() {
        #expect(!shouldStopSimulatorSession(scenePhaseIsBackground: true, isPiPActive: false,
            isPiPStarting: true, isRestoringFromPiP: false, isViewVisible: false))
    }
}

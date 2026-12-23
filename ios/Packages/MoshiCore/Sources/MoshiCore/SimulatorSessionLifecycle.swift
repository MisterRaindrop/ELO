public func shouldStopSimulatorSession(
    scenePhaseIsBackground: Bool,
    isPiPActive: Bool,
    isPiPStarting: Bool,
    isRestoringFromPiP: Bool,
    isViewVisible: Bool
) -> Bool {
    guard !isPiPActive, !isPiPStarting, !isRestoringFromPiP else { return false }
    return scenePhaseIsBackground || !isViewVisible
}

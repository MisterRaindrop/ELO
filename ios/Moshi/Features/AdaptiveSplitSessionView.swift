import MoshiCore
import SwiftUI

/// Adaptive Landscape / iPad Dual-Pane Cockpit (#6).
/// Left pane hosts the 120Hz native chat; right pane switches between Terminal, Git Diff, Web Preview, and Artifacts
/// with a draggable divider and hardware keyboard shortcuts (`⌘J`, `⌘1–4`).
struct AdaptiveSplitSessionView<ChatContent: View, TerminalContent: View>: View {
    let session: TerminalSession?
    let transcriptEntries: [AgentTranscriptEntry]
    let split: Bool
    let chatVisible: Bool
    let terminalVisible: Bool
    @Binding var rightPaneVisible: Bool
    @Binding var selectedPane: SplitWorkspacePane
    @Binding var splitRatio: Double
    let onResizeEnded: () -> Void
    let onUploadPreviewScreenshot: (Data, String) async -> String?
    let onJumpToMessage: (String) -> Void
    @ViewBuilder let chatPane: () -> ChatContent
    @ViewBuilder let terminalPane: () -> TerminalContent

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        // Legacy host and Settings routes can enter through SessionPagerView
        // without passing through the Work navigation shell.
        if let session, session.isStructuredChat {
            RemoteStructuredChatView(sessionID: session.id)
        } else {
            splitWorkspace
        }
    }

    private var splitWorkspace: some View {
        let showDrawer = split && rightPaneVisible
        return SplitSessionLayout(split: split, showDrawer: showDrawer,
                           chatVisible: chatVisible, terminalVisible: terminalVisible,
                           splitRatio: $splitRatio, onResizeEnded: onResizeEnded, chat: chatPane(), terminal: terminalPane()) {
            if showDrawer { paneSelector }
        } tool: {
            if showDrawer, let session { drawerTool(session) }
        }
        .background {
            if split {
                Group {
                    Button("") {
                        withAnimation(.snappy(duration: 0.2)) {
                            rightPaneVisible.toggle()
                            SplitWorkspaceLayoutPrefs.saveRightPaneVisible(rightPaneVisible)
                        }
                    }
                    .keyboardShortcut("j", modifiers: .command)

                    ForEach(SplitWorkspacePane.allCases) { pane in
                        Button("") {
                            withAnimation(.snappy(duration: 0.2)) {
                                selectedPane = pane
                                rightPaneVisible = true
                                SplitWorkspaceLayoutPrefs.saveSelectedPane(pane)
                                SplitWorkspaceLayoutPrefs.saveRightPaneVisible(true)
                            }
                        }
                        .keyboardShortcut(KeyEquivalent(Character(pane.shortcutDigit)), modifiers: .command)
                    }
                }
                .opacity(0)
                .accessibilityHidden(true)
            }
        }
    }

    private var paneSelector: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(SplitWorkspacePane.allCases) { pane in
                    let active = selectedPane == pane
                    Button {
                        MoshiHaptics.play(.selection)
                        selectedPane = pane
                        SplitWorkspaceLayoutPrefs.saveSelectedPane(pane)
                    } label: {
                        Label(pane.title, systemImage: pane.systemImage)
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                            .foregroundStyle(active ? palette.onAccent : palette.secondary)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .background(active ? palette.accent : Color.clear, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
                }
            }
            .padding(.horizontal, 8)
        }
        .scrollIndicators(.hidden)
        .padding(.vertical, 4)
        .background(palette.background)
        .overlay(alignment: .bottom) { Divider().overlay(palette.line) }
    }

    @ViewBuilder
    private func drawerTool(_ session: TerminalSession) -> some View {
        switch selectedPane {
        case .terminal:
            EmptyView()
        case .git:
            NavigationStack {
                RemoteGitView(hostID: session.hostID, initialPath: session.directory)
                    .onAppear {
                        DiffReviewBridge.shared.bindSession(id: session.id, hostID: session.hostID, directory: session.directory)
                    }
            }
        case .preview:
            NavigationStack {
                HostPreviewView(initialHostID: session.hostID, projectPath: session.directory) { pngData, pageURL in
                    await onUploadPreviewScreenshot(pngData, pageURL)
                }
            }
        case .artifacts:
            ArtifactsAndNotesSheet(
                sessionID: session.id,
                hostID: session.hostID,
                projectPath: session.directory,
                transcriptEntries: transcriptEntries,
                embedded: true,
                onJumpToMessage: onJumpToMessage
            )
        }
    }
}

enum SplitDivider {
    static func ratio(start: Double, translation: CGFloat, available: CGFloat) -> Double {
        SplitWorkspaceLayoutPrefs.clampRatio(start + Double(translation / max(available, 1)))
    }
}

/// The pane builders run outside the drag update loop. Both panes remain
/// mounted during resizing and only the final ratio reaches the parent.
private struct SplitSessionLayout<Chat: View, Terminal: View, Selector: View, Tool: View>: View {
    let split: Bool
    let showDrawer: Bool
    let chatVisible: Bool
    let terminalVisible: Bool
    @Binding var splitRatio: Double
    let onResizeEnded: () -> Void
    let chat: Chat
    let terminal: Terminal
    @ViewBuilder let selector: Selector
    @ViewBuilder let tool: Tool
    @Environment(\.moshiPalette) private var palette
    @GestureState private var dragRatio: Double?

    var body: some View {
        GeometryReader { geo in
            let width = geo.size.width
            let dividerWidth: CGFloat = 10
            let available = max(0, width - dividerWidth)
            let ratio = split ? (dragRatio ?? splitRatio) : 0
            let left = min(max(280, available * ratio), max(280, available - 280))

            ZStack(alignment: .topLeading) {
                chat
                    .frame(width: showDrawer ? left : width, height: geo.size.height)
                    .opacity(chatVisible ? 1 : 0)
                    .disabled(!chatVisible)
                    .allowsHitTesting(chatVisible)
                    .accessibilityHidden(!chatVisible)

                VStack(spacing: 0) {
                    selector
                    ZStack {
                        terminal
                            .opacity(terminalVisible ? 1 : 0)
                            .disabled(!terminalVisible)
                            .allowsHitTesting(terminalVisible)
                            .accessibilityHidden(!terminalVisible)

                        tool
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .frame(width: split ? max(0, available - left) : width, height: geo.size.height)
                .offset(x: split ? left + dividerWidth : 0)
                .opacity(split && !showDrawer ? 0 : 1)
                .allowsHitTesting(showDrawer || terminalVisible)
                .accessibilityHidden(!showDrawer && !terminalVisible)

                if showDrawer {
                    splitDivider(totalWidth: available)
                        .offset(x: left)
                }
            }
            .frame(width: width, height: geo.size.height)
            .clipped()
        }
    }

    private func splitDivider(totalWidth: CGFloat) -> some View {
        ZStack {
            Rectangle()
                .fill(palette.line)
                .frame(width: 1)
            Capsule()
                .fill(palette.secondary.opacity(0.55))
                .frame(width: 4, height: 34)
        }
        .frame(width: 10)
        .frame(maxHeight: .infinity)
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 2, coordinateSpace: .global)
                .updating($dragRatio) { value, ratio, _ in
                    ratio = SplitDivider.ratio(start: splitRatio, translation: value.translation.width, available: totalWidth)
                }
                .onEnded { value in
                    let next = SplitDivider.ratio(start: splitRatio, translation: value.translation.width, available: totalWidth)
                    defer { onResizeEnded() }
                    guard next != splitRatio else { return }
                    splitRatio = next
                    SplitWorkspaceLayoutPrefs.saveRatio(next)
                }
        )
    }
}

import SwiftUI
import MoshiCore

struct TerminalScreen: View {
    let sessionID: String
    var switcher: SessionSwitcher? = nil
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @State private var showSettings = false
    @State private var draft = ""
    @State private var commands: [String] = []
    @State private var viewportWidth: CGFloat = 0
    private var session: TerminalSession? { store.session(sessionID) }
    var body: some View {
        ZStack {
            WorkspaceBackground()
            VStack(spacing: 12) {
                PreviewNotice(title: "预览终端 · 输入不会执行到远端")
                    .padding(.top, 6)
                GeometryReader { viewport in
                    ScrollViewReader { reader in
                        ScrollView([.vertical, .horizontal]) {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("ELO / \(session?.kind == .shell ? "shell" : "tmux")").foregroundStyle(palette.accent)
                                    .accessibilityIdentifier("terminalHeading")
                                Text("主机  \(store.host(session?.hostID)?.name ?? "已移除主机")")
                                Text("会话  \(session?.name ?? "未知会话")")
                                Text("目录  \(session?.directory ?? "~")")
                                Text("\n[预览模式] 尚未建立远端连接。").foregroundStyle(palette.secondary)
                                Text("等待接入 Mac 的终端服务。\n").foregroundStyle(palette.secondary)
                                ForEach(Array(commands.enumerated()), id: \.offset) { _, command in
                                    Text("❯ \(command)")
                                    Text("  仅预览输入，未执行").foregroundStyle(palette.secondary)
                                }
                                Text("❯ ▏").foregroundStyle(palette.accent).id("cursor")
                            }.font(store.preferences.terminalFont.font(size: store.preferences.terminalSize)).textSelection(.enabled)
                                .padding(18)
                                .frame(minWidth: viewport.size.width, minHeight: viewport.size.height, alignment: .topLeading)
                        }.onChange(of: commands.count) { _, _ in reader.scrollTo("cursor", anchor: .bottom) }
                    }
                }.accessibilityIdentifier("terminalOutput")
            }.padding(.bottom, 6)
        }.foregroundStyle(palette.ink)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { viewportWidth = $0 }
            .navigationTitle(session?.name ?? "终端").navigationBarTitleDisplayMode(.inline)
            .toolbar(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    let width = viewportWidth > 0 ? viewportWidth : HoldToTalkButton.screenSize.width
                    SessionTitleView(
                        name: session.map { SessionTitleStore.shared.resolvedTitle(for: $0) } ?? "终端",
                        subtitle: switcher?.subtitle ?? (store.host(session?.hostID)?.name ?? "主机"),
                        dot: palette.faint,
                        currentID: sessionID,
                        switcher: switcher,
                        maxWidth: SessionTitleView.maxTitleWidth(containerWidth: width, trailingButtonCount: 1)
                    )
                }
                ToolbarItem(placement: .topBarTrailing) { Button("终端设置", systemImage: "textformat.size") { showSettings = true } }
            }
            .sheet(isPresented: $showSettings) { NavigationStack { SettingsView() }.presentationDragIndicator(.visible) }
            .safeAreaInset(edge: .bottom) {
                HStack(spacing: 8) {
                    TextField("输入命令预览…", text: $draft).font(store.preferences.terminalFont.font(size: store.preferences.terminalSize))
                        .textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.send).onSubmit(submit)
                        .accessibilityIdentifier("terminalInput")
                    Button(action: submit) { Image(systemName: "return").frame(width: 44, height: 44) }.disabled(draft.isEmpty).accessibilityLabel("预览输入")
                }.padding(.leading, 16).background(palette.fill, in: Capsule()).padding(.horizontal, 14).padding(.bottom, 7)
            }
    }
    private func submit() { guard !draft.isEmpty else { return }; commands.append(draft); draft = "" }
}

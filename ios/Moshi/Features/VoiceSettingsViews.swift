import SwiftUI
import UIKit
import MoshiCore

struct AppearanceSettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        List {
            Section(lang.t("Theme", zh: "主题")) {
                ThemePicker().listRowBackground(palette.card)
                TerminalDarkToggle().listRowBackground(palette.card)
            }
            Section(lang.t("Language", zh: "语言")) {
                LanguagePicker().listRowBackground(palette.card)
            }
            Section {
                NavigationLink {
                    SessionModeSettingsView()
                } label: {
                    LabeledContent(lang.t("Chat & Terminal Style", zh: "聊天和终端风格"), value: store.preferences.resolvedSessionStyle.localizedTitle(in: lang))
                }
                .listRowBackground(palette.card)
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(palette.background)
        .navigationTitle(lang.t("Appearance", zh: "外观"))
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// 我的 → 语音输入: which recognizer, and the way into each one's settings.
struct VoiceSettingsView: View {
    @Environment(\.moshiPalette) private var palette
    private var settings: VoiceSettings { .shared }

    var body: some View {
        let p = settings.preferences
        let choice = VoiceInput.choice(p, hasKey: settings.hasKey, online: VoiceNetwork.shared.online)
        Form { Group {
            Section {
                HStack(spacing: 12) {
                    Circle().fill(choice.engine == nil ? palette.bad : choice.engine == .volcano ? palette.okDot : palette.needDot).frame(width: 10, height: 10)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(choice.engine.map { $0 == .volcano ? "现在用在线识别 · 豆包 \(p.model)" : "现在用离线识别 · 苹果设备端" } ?? "现在用不了")
                            .font(.body.weight(.semibold))
                        Text(choice.why ?? (VoiceNetwork.shared.online ? (p.mode == .auto ? "网络正常 · 在线没响应时会自动换离线" : "网络正常") : "没网"))
                            .font(.caption).foregroundStyle(palette.secondary)
                    }
                }.padding(.vertical, 2).accessibilityElement(children: .combine).accessibilityIdentifier("voice.status")
            }
            Section("用哪种识别") {
                modeRow(.auto, "自动（推荐）", "网络好用在线，更准；没网、没填密钥或在线没响应时换离线")
                modeRow(.online, "只用在线", "没网时不能说话")
                modeRow(.offline, "只用离线", "不联网、不花钱，专业词弱一些")
            }
            Section {
                NavigationLink { OnlineVoiceSettingsView() } label: {
                    row("在线识别", settings.hasKey ? "火山引擎 · 豆包 \(p.model)" : "还没填 API Key", warn: !settings.hasKey)
                }.accessibilityIdentifier("voice.online")
                NavigationLink { OfflineVoiceSettingsView() } label: {
                    row("离线识别", AppleRecognizer.supportsOffline ? "苹果设备端 · 已就绪" : "这台手机不支持离线识别中文", warn: !AppleRecognizer.supportsOffline)
                }.accessibilityIdentifier("voice.offline")
                NavigationLink { HotwordSettingsView() } label: {
                    row("热词和专业词", "我的词 \(p.myWords.count) 个" + (p.boostingTableID?.isEmpty == false ? " · 热词表" : ""), warn: false)
                }.accessibilityIdentifier("voice.hotwords")
            }
            Section {
                releaseRow(.draft, "放进输入框", "可以分几段说，看一眼再由你发送或回车")
                releaseRow(.send, "直接发出", "Bot 里直接发送；终端里写进去并按回车")
            } header: { Text("松手以后（Bot 和终端共用）") } footer: {
                Text("按住时手指滑到左边取消；滑到右边「转文字」再松手，不管这里选哪个，都只放进输入框。")
            }
        }.listRowBackground(palette.card) }.scrollContentBackground(.hidden).background(palette.background).navigationTitle("语音输入")
    }

    private func row(_ title: String, _ detail: String, warn: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
            Text(detail).font(.caption).foregroundStyle(warn ? palette.bad : palette.secondary)
        }
    }
    private func modeRow(_ mode: VoiceMode, _ title: String, _ detail: String) -> some View {
        Button { settings.preferences.mode = mode } label: {
            HStack {
                VStack(alignment: .leading, spacing: 3) { Text(title).foregroundStyle(palette.ink); Text(detail).font(.caption).foregroundStyle(palette.secondary) }
                Spacer()
                if settings.preferences.mode == mode { Image(systemName: "checkmark").foregroundStyle(palette.link).fontWeight(.semibold) }
            }.contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityIdentifier("voice.mode.\(mode.rawValue)")
            .accessibilityAddTraits(settings.preferences.mode == mode ? [.isSelected] : [])
    }
    private func releaseRow(_ release: VoiceRelease, _ title: String, _ detail: String) -> some View {
        Button { settings.preferences.afterRelease = release } label: {
            HStack {
                VStack(alignment: .leading, spacing: 3) { Text(title).foregroundStyle(palette.ink); Text(detail).font(.caption).foregroundStyle(palette.secondary) }
                Spacer()
                if settings.preferences.afterRelease == release { Image(systemName: "checkmark").foregroundStyle(palette.link).fontWeight(.semibold) }
            }.contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityIdentifier("voice.release.\(release.rawValue)")
    }
}

/// 语音输入 → 在线识别: the Volcano key, model and switches, and this month's use.
struct OnlineVoiceSettingsView: View {
    @Environment(\.moshiPalette) private var palette
    @State private var key = ""
    @State private var reveal = false
    @State private var testing = false
    @State private var verdict: (ok: Bool, text: String)?
    private var settings: VoiceSettings { .shared }

    var body: some View {
        @Bindable var settings = settings
        Form { Group {
            Section {
                HStack(spacing: 12) {
                    Text("火").font(.system(size: 14, weight: .heavy)).foregroundStyle(.white)
                        .frame(width: 30, height: 30).background(LinearGradient(colors: [Color(hex: 0x3c8cff), Color(hex: 0x1f5fe0)], startPoint: .top, endPoint: .bottom), in: .rect(cornerRadius: 8))
                    VStack(alignment: .leading, spacing: 2) {
                        Text("火山引擎 · 豆包流式识别")
                        Text("按说话时长收费，约 1 元/小时").font(.caption).foregroundStyle(palette.secondary)
                    }
                }
            } header: { Text("服务") }
            Section {
                HStack {
                    Group {
                        if reveal { TextField("在火山控制台「API Key 管理」里复制", text: $key) }
                        else { SecureField("在火山控制台「API Key 管理」里复制", text: $key) }
                    }.font(.system(.callout, design: .monospaced)).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .onSubmit { save() }.accessibilityIdentifier("voice.key")
                    Button(reveal ? "隐藏" : "显示") { reveal.toggle() }.buttonStyle(.borderless)
                    Button("粘贴") { if let text = UIPasteboard.general.string { key = text; save() } }.buttonStyle(.borderless)
                }
                HStack {
                    if testing { ProgressView().controlSize(.small); Text("正在连接…").foregroundStyle(palette.secondary) }
                    else if let verdict { Text(verdict.text).foregroundStyle(verdict.ok ? palette.ok : palette.bad) }
                    else { Text(settings.hasKey ? "已保存，还没测试" : "还没填 API Key").foregroundStyle(palette.secondary) }
                    Spacer()
                    Button("测试连接") { Task { await test() } }.buttonStyle(.bordered).disabled(testing || key.trimmingCharacters(in: .whitespaces).isEmpty)
                        .accessibilityIdentifier("voice.test")
                }.font(.callout)
                if settings.hasKey {
                    Button("删除密钥", role: .destructive) { key = ""; settings.setKey(nil); verdict = nil }
                }
            } header: { Text("API Key") } footer: { Text("只存在这台手机的钥匙串里，不会传给 Mac，也不会出现在日志里。") }
            Section("模型") {
                modelRow("2.0", "流式识别 2.0（推荐）", "volc.seedasr.sauc.duration · 按时长计费")
                modelRow("1.0", "流式识别 1.0", "volc.bigasr.sauc.duration · 旧版，2.0 额度用完时备用")
            }
            Section("识别效果") {
                Toggle(isOn: $settings.preferences.twoPass) { labeled("二遍识别", "松手后整段再认一遍，更准，多等约半秒") }
                Toggle(isOn: $settings.preferences.punctuation) { Text("自动加标点") }
                Toggle(isOn: $settings.preferences.arabicNumbers) { labeled("数字写成阿拉伯数字", "「三点五」→ 3.5，「百分之二十」→ 20%") }
            }.tint(.green)
            Section {
                let seconds = settings.onlineSecondsThisMonth
                HStack(alignment: .firstTextBaseline) {
                    Text("\(Int((seconds / 60).rounded())) 分钟").font(.title2.weight(.bold))
                    Text("本月 · 约 ¥\(String(format: "%.2f", seconds / 3600))").foregroundStyle(palette.secondary)
                }
            } header: { Text("用量") } footer: { Text("只算在线识别发出的录音时长，按 1 元/小时估算；离线识别不花钱。免费额度和账单以火山控制台为准。") }
        }.listRowBackground(palette.card) }.scrollContentBackground(.hidden).background(palette.background)
        .navigationTitle("在线识别")
        .onAppear { key = VoiceKey.load() ?? "" }
        .onDisappear { save() }
    }

    private func save() {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed != (VoiceKey.load() ?? "") { settings.setKey(trimmed); verdict = nil }
    }
    private func test() async {
        save()
        testing = true; defer { testing = false }
        switch await VolcanoRecognizer.test(key: key.trimmingCharacters(in: .whitespacesAndNewlines), preferences: settings.preferences) {
        case .success(let time):
            let ms = time.components.seconds * 1000 + time.components.attoseconds / 1_000_000_000_000_000
            verdict = (true, "✓ 连接成功 · \(String(format: "%.1f", Double(ms) / 1000)) 秒")
        case .failure(let error):
            verdict = (false, "✗ " + Self.explain(error))
        }
    }
    static func explain(_ error: Error) -> String {
        if let failure = error as? VoiceFailure, case .unavailable = failure { return "火山没有回应，检查网络后再试" }
        let text = error.localizedDescription
        if text.contains("401") || text.lowercased().contains("unauthor") || text.contains("bad response from the server") { return "密钥不对或服务没开通，请在火山控制台确认" }
        return text
    }
    private func labeled(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) { Text(title); Text(detail).font(.caption).foregroundStyle(palette.secondary) }
    }
    private func modelRow(_ id: String, _ title: String, _ detail: String) -> some View {
        Button { settings.preferences.model = id } label: {
            HStack {
                labeled(title, detail).foregroundStyle(palette.ink)
                Spacer()
                if settings.preferences.model == id { Image(systemName: "checkmark").foregroundStyle(palette.link).fontWeight(.semibold) }
            }.contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

/// 语音输入 → 离线识别: what runs on the phone without a network.
struct OfflineVoiceSettingsView: View {
    @Environment(\.moshiPalette) private var palette
    private var settings: VoiceSettings { .shared }
    var body: some View {
        @Bindable var settings = settings
        Form { Group {
            Section {
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("苹果设备端识别")
                        Text("iOS 自带，不用下载；中英夹杂和专业词容易错").font(.caption).foregroundStyle(palette.secondary)
                        Text(AppleRecognizer.supportsOffline ? "已就绪" : "这台手机不支持离线识别中文").font(.caption)
                            .foregroundStyle(AppleRecognizer.supportsOffline ? palette.ok : palette.bad)
                    }
                    Spacer()
                    if AppleRecognizer.supportsOffline { Image(systemName: "checkmark").foregroundStyle(palette.link).fontWeight(.semibold) }
                }
                HStack {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("SenseVoice 小模型")
                        Text("阿里开源，中文和中英混说更好；约 230 MB").font(.caption).foregroundStyle(palette.secondary)
                        Text("下一版支持").font(.caption).foregroundStyle(palette.faint)
                    }
                    Spacer()
                }.opacity(0.6)
            } header: { Text("离线模型") } footer: {
                Text("在手机上直接识别，不联网、不花钱。「自动」模式下没网、没填密钥或在线没响应时用它。")
            }
            Section {
                Toggle(isOn: $settings.preferences.quickSwitch) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("在线卡住时马上换离线")
                        Text("开始说话后 1.5 秒火山还没回应，就改用离线，录好的音不丢").font(.caption).foregroundStyle(palette.secondary)
                    }
                }.tint(.green)
            } footer: { Text("离线识别也会用「我的词」和自动带上的词做提示，但效果不如火山的热词。") }
        }.listRowBackground(palette.card) }.scrollContentBackground(.hidden).background(palette.background).navigationTitle("离线识别")
    }
}

/// 语音输入 → 热词: the words each press hands to the recognizer, in the order they are cut.
struct HotwordSettingsView: View {
    @Environment(\.moshiPalette) private var palette
    @State private var newWord = ""
    @State private var table = ""
    private var settings: VoiceSettings { .shared }

    var body: some View {
        @Bindable var settings = settings
        let example = VoiceContext(names: ["个人助手", "datafusion"], recentText: "", agentLine: settings.preferences.agentContext ? "Agent 最后一句话" : nil)
        let plan = HotwordPlan(preferences: settings.preferences, context: example)
        Form { Group {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("每次说话会带上").font(.subheadline.weight(.semibold))
                        Spacer()
                        Text("约 \(plan.used) / \(HotwordPlan.budget)").font(.caption).foregroundStyle(plan.overflowed ? palette.need : palette.secondary)
                    }
                    ProgressView(value: Double(min(plan.used, HotwordPlan.budget)), total: Double(HotwordPlan.budget)).tint(plan.overflowed ? palette.needDot : palette.runDot)
                    FlowLayout(spacing: 5) {
                        if plan.context != nil { chip("上下文：Agent 最后一句话", style: .context) }
                        ForEach(Array(plan.words.enumerated()), id: \.offset) { _, word in
                            chip(word.text, style: !word.fits ? .cut : word.source == .mine ? .mine : .auto)
                        }
                    }
                }.padding(.vertical, 4)
            } footer: { Text("火山每次最多收约 100 个词元的热词和上下文，多出来的从后面丢掉，所以按顺序取：我的词 → 当前会话 → 最近出现的词 → 常用命令。最近出现的词要到说话时才知道，这里只是示意。") }

            Section {
                ForEach(settings.preferences.myWords, id: \.self) { word in
                    Text(word).font(.system(.body, design: .monospaced))
                }
                .onDelete { settings.preferences.myWords.remove(atOffsets: $0) }
                .onMove { settings.preferences.myWords.move(fromOffsets: $0, toOffset: $1) }
                HStack {
                    TextField("加一个词，比如 Datafusion", text: $newWord).font(.system(.body, design: .monospaced))
                        .textInputAutocapitalization(.never).autocorrectionDisabled().onSubmit(add)
                        .accessibilityIdentifier("voice.newWord")
                    Button("添加", action: add).buttonStyle(.borderless).disabled(newWord.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            } header: { Text("我的词（总是最先带上）") } footer: { Text("识别错一次就加一个。左滑删除，长按拖动调整先后。") }

            Section("自动带上") {
                Toggle(isOn: $settings.preferences.autoNames) { labeled("当前 Bot 和会话的名字", "比如 个人助手、datafusion") }
                Toggle(isOn: $settings.preferences.autoRecent) { labeled("最近消息和终端里出现的词", "文件名、命令、带下划线或点的英文词") }
                Toggle(isOn: $settings.preferences.autoCommands) { labeled("常用命令", HotwordPlan.commands.joined(separator: " ")) }
                Toggle(isOn: $settings.preferences.agentContext) { labeled("把 Agent 最后一句话当上下文", "它刚提到的词，你接着说时更容易认对") }
            }.tint(.green)

            Section {
                TextField("没有就留空", text: $table).font(.system(.body, design: .monospaced))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .onSubmit { settings.preferences.boostingTableID = table.trimmingCharacters(in: .whitespaces) }
            } header: { Text("火山控制台热词表 ID（可选）") } footer: {
                Text("几百上千个词放不进每次的 100 个词元，就在火山控制台建一张热词表，把 ID 填在这里，在线识别每次都会用上它。")
            }
        }.listRowBackground(palette.card) }.scrollContentBackground(.hidden).background(palette.background)
        .navigationTitle("热词")
        .toolbar { EditButton() }
        .onAppear { table = settings.preferences.boostingTableID ?? "" }
        .onDisappear { settings.preferences.boostingTableID = table.trimmingCharacters(in: .whitespaces) }
    }

    private func add() {
        let word = newWord.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !word.isEmpty, !settings.preferences.myWords.contains(where: { $0.lowercased() == word.lowercased() }) else { newWord = ""; return }
        settings.preferences.myWords.append(word); newWord = ""
    }
    private enum ChipStyle { case mine, auto, cut, context }
    private func chip(_ text: String, style: ChipStyle) -> some View {
        Text(text).font(.system(size: 12, design: .monospaced))
            .strikethrough(style == .cut)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .foregroundStyle(style == .mine ? palette.onAccent : style == .cut ? palette.faint : style == .context ? palette.link : palette.ink)
            .background(style == .mine ? palette.accent : style == .context ? palette.runBackground : style == .cut ? Color.clear : palette.fill, in: Capsule())
            .overlay { if style == .cut { Capsule().strokeBorder(palette.line, style: StrokeStyle(lineWidth: 1, dash: [3])) } }
    }
    private func labeled(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) { Text(title); Text(detail).font(.caption).foregroundStyle(palette.secondary) }
    }
}

/// Lays chips out in rows, wrapping when a row is full.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        rows(proposal.width ?? .infinity, subviews).size
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (index, origin) in rows(bounds.width, subviews).origins.enumerated() {
            subviews[index].place(at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y), proposal: .unspecified)
        }
    }
    private func rows(_ width: CGFloat, _ subviews: Subviews) -> (size: CGSize, origins: [CGPoint]) {
        var origins: [CGPoint] = [], x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { x = 0; y += rowHeight + spacing; rowHeight = 0 }
            origins.append(CGPoint(x: x, y: y))
            x += size.width + spacing; rowHeight = max(rowHeight, size.height); widest = max(widest, x - spacing)
        }
        return (CGSize(width: widest, height: y + rowHeight), origins)
    }
}

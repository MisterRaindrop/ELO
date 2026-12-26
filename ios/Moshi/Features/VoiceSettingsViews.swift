import SwiftUI
import UIKit
import MoshiCore

struct AppearanceSettingsView: View {
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette
    @Environment(\.eloLanguage) private var lang

    var body: some View {
        List {
            Section {
                themeSegments
                Toggle(isOn: Binding(
                    get: { store.preferences.terminalAlwaysDark == true },
                    set: { store.preferences.terminalAlwaysDark = $0 }
                )) {
                    SettingsTitleSubtitle(
                        title: lang.t("Always Use Dark Terminal", zh: "终端始终使用深色"),
                        subtitle: lang.t("Keep the terminal dark in Light Mode, matching the desktop.",
                                         zh: "浅色模式下终端仍保持深底，与桌面端一致")
                    )
                    .padding(.vertical, 2)
                }
                .tint(palette.switchOn)
                .accessibilityIdentifier("theme.terminalAlwaysDark")
            } header: {
                EloSettingsSectionHeader(lang.t("Theme", zh: "主题"))
            }
            .listRowBackground(palette.settingsCard)

            Section {
                SessionStylePicker()
            } header: {
                EloSettingsSectionHeader(lang.t("Chat & Terminal Style", zh: "聊天与终端风格"))
            } footer: {
                EloSettingsSectionFooter(SessionStylePicker.explanation(in: lang))
            }
            .listRowBackground(palette.settingsCard)

            Section {
                fontGrid
                Stepper(value: Binding(
                    get: { store.preferences.terminalSize },
                    set: { _ = store.setTerminalSize(String($0)) }
                ), in: 10...24) {
                    LabeledContent {
                        Text("\(store.preferences.terminalSize) pt")
                            .font(EloTypography.settingsValue.monospacedDigit())
                            .foregroundStyle(palette.secondary)
                    } label: {
                        SettingsTitleSubtitle(
                            title: lang.t("Terminal Font Size", zh: "终端字号"),
                            subtitle: lang.t("10–24 pt, terminal only", zh: "范围 10–24 pt，仅作用于终端")
                        )
                    }
                }
                .accessibilityIdentifier("settings.terminalSize")
                terminalPreview
            } header: {
                EloSettingsSectionHeader(lang.t("Terminal Font & Size", zh: "终端字体与字号"))
            }
            .listRowBackground(palette.settingsCard)
        }
        .eloSettingsListChrome()
        .navigationTitle(lang.t("Appearance", zh: "外观"))
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Light · Dark · System on the settings type scale. The shared `ThemePicker` draws the
    /// same choice at 15 pt for the terminal sheet, which is too heavy next to 14 pt rows.
    private var themeSegments: some View {
        HStack(spacing: 3) {
            ForEach(ColorTheme.allCases) { theme in
                let selected = store.preferences.resolvedTheme == theme
                let shape = RoundedRectangle(cornerRadius: 8.5, style: .continuous)
                Button {
                    store.preferences.theme = theme
                } label: {
                    Text(theme.localizedTitle(in: lang))
                        .font(EloTypography.settingsValue.weight(selected ? .semibold : .medium))
                        .foregroundStyle(selected ? palette.ink : palette.secondary)
                        .frame(maxWidth: .infinity, minHeight: 32)
                        .background(selected ? palette.settingsCard : .clear, in: shape)
                        .overlay(shape.strokeBorder(selected ? palette.subtleLine : .clear, lineWidth: 0.5))
                        .shadow(color: selected ? palette.shadow : .clear, radius: 2, y: 1)
                        .contentShape(shape)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("theme.\(theme.rawValue)")
                .accessibilityAddTraits(selected ? [.isSelected] : [])
            }
        }
        .padding(3)
        .background(palette.fill, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    }

    private var fontGrid: some View {
        let columnCount = min(4, max(1, TerminalFont.allCases.count))
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: columnCount), spacing: 8) {
            ForEach(TerminalFont.allCases) { font in
                let selected = store.preferences.terminalFont == font
                let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
                Button {
                    store.preferences.terminalFont = font
                } label: {
                    VStack(spacing: 4) {
                        Text("Ag").font(font.font(size: 18)).foregroundStyle(palette.ink)
                        Text(font.title)
                            .font(EloTypography.settingsBadge)
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 10)
                    .background(selected ? palette.settingsCard : palette.fill, in: shape)
                    .overlay(shape.strokeBorder(selected ? palette.ink : .clear, lineWidth: 1.5))
                    .contentShape(shape)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(font.title)
                .accessibilityIdentifier("settings.terminalFont.\(font.rawValue)")
                .accessibilityAddTraits(selected ? [.isSelected] : [])
            }
        }
    }

    private var terminalPreview: some View {
        let dark = store.preferences.terminalAlwaysDark == true || palette.dark
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return VStack(alignment: .leading, spacing: 6) {
            Text("❯ tmux attach -t elo-core").opacity(0.65)
            Text("ELO · \(store.preferences.terminalFont.title) · \(store.preferences.terminalSize) pt")
        }
        .font(store.preferences.terminalFont.font(size: store.preferences.terminalSize))
        .foregroundStyle(dark ? Color(hex: 0xE4E4E7) : palette.ink)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(dark ? Color(hex: 0x0E0E11) : palette.bgSoft, in: shape)
        .overlay(shape.strokeBorder(dark ? Color.white.opacity(0.08) : palette.subtleLine, lineWidth: 0.5))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("settings.terminalPreview")
    }
}

/// 我的 → 语音输入: which recognizer, and the way into each one's settings.
struct VoiceSettingsView: View {
    @Environment(\.moshiPalette) private var palette
    private var settings: VoiceSettings { .shared }

    var body: some View {
        @Bindable var settings = settings
        let p = settings.preferences
        let choice = VoiceInput.choice(p, hasKey: settings.hasKey, online: VoiceNetwork.shared.online)
        List { Group {
            Section {
                HStack(spacing: 10) {
                    Circle().fill(choice.engine == nil ? palette.bad : choice.engine == .volcano ? palette.dotOk : palette.dotWait)
                        .frame(width: 7.5, height: 7.5)
                    SettingsTitleSubtitle(
                        title: choice.engine.map { $0 == .volcano ? "现在用在线识别 · 豆包 \(p.model)" : "现在用离线识别 · 苹果设备端" } ?? "现在用不了",
                        subtitle: choice.why ?? (VoiceNetwork.shared.online ? (p.mode == .auto ? "网络正常 · 在线没响应时会自动换离线" : "网络正常") : "没网")
                    )
                }.padding(.vertical, 2).accessibilityElement(children: .combine).accessibilityIdentifier("voice.status")
            }
            Section {
                triggerRow(.hold, "按住说话（微信式）", "按住语音键直接录，松手结束；支持左滑取消、右滑转文字，轻点切全宽大栏")
                triggerRow(.tap, "点击说话（听写式）", "点一下开始识别，再点一下结束；适合边想边说长需求")
            } header: { EloSettingsSectionHeader("说话方式") }
            Section {
                Toggle(isOn: $settings.preferences.talkBar) {
                    SettingsTitleSubtitle(
                        title: "默认显示「按住 说话」大栏",
                        subtitle: "打开聊天直接显示微信全宽语音条，可随时点左侧键盘切回文字输入"
                    )
                    .padding(.vertical, 2)
                }
                .tint(palette.switchOn)
                .accessibilityIdentifier("voice.defaultTalkBar")
            } header: { EloSettingsSectionHeader("默认输入形态") }
            Section {
                releaseRow(.draft, "放进输入框", "可以分几段说，看一眼再由你发送或回车")
                releaseRow(.send, "直接发出", "Bot 里直接发送；终端里写进去并按回车")
            } header: { EloSettingsSectionHeader("松手以后（Bot 和终端共用）") } footer: {
                EloSettingsSectionFooter("按住时手指滑到左边取消；滑到右边「转文字」再松手，不管这里选哪个，都只放进输入框。")
            }
            Section {
                modeRow(.auto, "自动（推荐）", "网络好用在线，更准；没网、没填密钥或在线没响应时换离线")
                modeRow(.online, "只用在线", "没网时不能说话")
                modeRow(.offline, "只用离线", "不联网、不花钱，专业词弱一些")
            } header: { EloSettingsSectionHeader("用哪种识别") }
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
        }.listRowBackground(palette.settingsCard) }
        .eloSettingsListChrome()
        .navigationTitle("语音输入").navigationBarTitleDisplayMode(.inline)
    }

    private func row(_ title: String, _ detail: String, warn: Bool) -> some View {
        SettingsTitleSubtitle(title: title, subtitle: detail, subtitleColor: warn ? palette.bad : nil)
            .padding(.vertical, 2)
    }
    private func modeRow(_ mode: VoiceMode, _ title: String, _ detail: String) -> some View {
        SettingsChoiceRow(title: title, subtitle: detail, selected: settings.preferences.mode == mode) {
            settings.preferences.mode = mode
        }.accessibilityIdentifier("voice.mode.\(mode.rawValue)")
            .accessibilityAddTraits(settings.preferences.mode == mode ? [.isSelected] : [])
    }
    private func triggerRow(_ style: VoiceTriggerStyle, _ title: String, _ detail: String) -> some View {
        SettingsChoiceRow(title: title, subtitle: detail, selected: settings.preferences.triggerStyle == style) {
            settings.preferences.triggerStyle = style
        }.accessibilityIdentifier("voice.trigger.\(style.rawValue)")
            .accessibilityAddTraits(settings.preferences.triggerStyle == style ? [.isSelected] : [])
    }
    private func releaseRow(_ release: VoiceRelease, _ title: String, _ detail: String) -> some View {
        SettingsChoiceRow(title: title, subtitle: detail, selected: settings.preferences.afterRelease == release) {
            settings.preferences.afterRelease = release
        }.accessibilityIdentifier("voice.release.\(release.rawValue)")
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
        List { Group {
            Section {
                HStack(spacing: 12) {
                    Text("火").font(.system(size: 13, weight: .semibold)).foregroundStyle(palette.ink)
                        .frame(width: 28, height: 28).background(palette.fill, in: Circle())
                    SettingsTitleSubtitle(title: "火山引擎 · 豆包流式识别", subtitle: "按说话时长收费，约 1 元/小时")
                }.padding(.vertical, 2)
            } header: { EloSettingsSectionHeader("服务") }
            Section {
                HStack(spacing: 10) {
                    Group {
                        if reveal { TextField("在火山控制台「API Key 管理」里复制", text: $key) }
                        else { SecureField("在火山控制台「API Key 管理」里复制", text: $key) }
                    }.font(EloTypography.settingsBody.monospaced()).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .onSubmit { save() }.accessibilityIdentifier("voice.key")
                    inlineAction(reveal ? "隐藏" : "显示") { reveal.toggle() }
                    inlineAction("粘贴") { if let text = UIPasteboard.general.string { key = text; save() } }
                }
                HStack(spacing: 8) {
                    Group {
                        if testing { ProgressView().controlSize(.small); Text("正在连接…").foregroundStyle(palette.secondary) }
                        else if let verdict { Text(verdict.text).foregroundStyle(verdict.ok ? palette.ok : palette.bad) }
                        else { Text(settings.hasKey ? "已保存，还没测试" : "还没填 API Key").foregroundStyle(palette.secondary) }
                    }.font(EloTypography.settingsValue)
                    Spacer(minLength: 8)
                    Button { Task { await test() } } label: {
                        Text("测试连接").font(EloTypography.settingsValue.weight(.medium))
                    }.buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small)
                        .disabled(testing || key.trimmingCharacters(in: .whitespaces).isEmpty)
                        .accessibilityIdentifier("voice.test")
                }
                if settings.hasKey {
                    Button(role: .destructive) { key = ""; settings.setKey(nil); verdict = nil } label: {
                        Text("删除密钥").font(EloTypography.settingsButton).foregroundStyle(palette.bad)
                    }
                }
            } header: { EloSettingsSectionHeader("API Key") } footer: {
                EloSettingsSectionFooter("只存在这台手机的钥匙串里，不会传给 Mac，也不会出现在日志里。")
            }
            Section {
                modelRow("2.0", "流式识别 2.0（推荐）", "volc.seedasr.sauc.duration · 按时长计费")
                modelRow("1.0", "流式识别 1.0", "volc.bigasr.sauc.duration · 旧版，2.0 额度用完时备用")
            } header: { EloSettingsSectionHeader("模型") }
            Section {
                Toggle(isOn: $settings.preferences.twoPass) { labeled("二遍识别", "松手后整段再认一遍，更准，多等约半秒") }
                Toggle(isOn: $settings.preferences.punctuation) { labeled("自动加标点") }
                Toggle(isOn: $settings.preferences.arabicNumbers) { labeled("数字写成阿拉伯数字", "「三点五」→ 3.5，「百分之二十」→ 20%") }
            } header: { EloSettingsSectionHeader("识别效果") }
            .tint(palette.switchOn)
            Section {
                let seconds = settings.onlineSecondsThisMonth
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("\(Int((seconds / 60).rounded())) 分钟").font(EloTypography.settingsMetric).foregroundStyle(palette.ink)
                    Text("本月 · 约 ¥\(String(format: "%.2f", seconds / 3600))")
                        .font(EloTypography.settingsValue.monospacedDigit()).foregroundStyle(palette.secondary)
                }.padding(.vertical, 2)
            } header: { EloSettingsSectionHeader("用量") } footer: {
                EloSettingsSectionFooter("只算在线识别发出的录音时长，按 1 元/小时估算；离线识别不花钱。免费额度和账单以火山控制台为准。")
            }
        }.listRowBackground(palette.settingsCard) }
        .eloSettingsListChrome()
        .navigationTitle("在线识别").navigationBarTitleDisplayMode(.inline)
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
    private func labeled(_ title: String, _ detail: String? = nil) -> some View {
        SettingsTitleSubtitle(title: title, subtitle: detail).padding(.vertical, 2)
    }
    /// A text button that sits beside the key field, on the settings scale.
    private func inlineAction(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { Text(title).font(EloTypography.settingsValue.weight(.medium)) }
            .buttonStyle(.borderless)
    }
    private func modelRow(_ id: String, _ title: String, _ detail: String) -> some View {
        SettingsChoiceRow(title: title, subtitle: detail, monoSubtitle: true, selected: settings.preferences.model == id) {
            settings.preferences.model = id
        }
    }
}

/// 语音输入 → 离线识别: what runs on the phone without a network.
struct OfflineVoiceSettingsView: View {
    @Environment(\.moshiPalette) private var palette
    private var settings: VoiceSettings { .shared }
    var body: some View {
        @Bindable var settings = settings
        List { Group {
            Section {
                HStack(spacing: 12) {
                    engine("苹果设备端识别", "iOS 自带，不用下载；中英夹杂和专业词容易错",
                           status: AppleRecognizer.supportsOffline ? "已就绪" : "这台手机不支持离线识别中文",
                           statusColor: AppleRecognizer.supportsOffline ? palette.ok : palette.bad)
                    Spacer(minLength: 8)
                    if AppleRecognizer.supportsOffline {
                        Image(systemName: "checkmark").font(.system(size: 13.5, weight: .semibold)).foregroundStyle(palette.ink)
                    }
                }
                HStack(spacing: 12) {
                    engine("SenseVoice 小模型", "阿里开源，中文和中英混说更好；约 230 MB",
                           status: "下一版支持", statusColor: palette.secondary)
                    Spacer(minLength: 8)
                }.opacity(0.6)
            } header: { EloSettingsSectionHeader("离线模型") } footer: {
                EloSettingsSectionFooter("在手机上直接识别，不联网、不花钱。「自动」模式下没网、没填密钥或在线没响应时用它。")
            }
            Section {
                Toggle(isOn: $settings.preferences.quickSwitch) {
                    SettingsTitleSubtitle(title: "在线卡住时马上换离线", subtitle: "开始说话后 1.5 秒火山还没回应，就改用离线，录好的音不丢")
                        .padding(.vertical, 2)
                }.tint(palette.switchOn)
            } footer: { EloSettingsSectionFooter("离线识别也会用「我的词」和自动带上的词做提示，但效果不如火山的热词。") }
        }.listRowBackground(palette.settingsCard) }
        .eloSettingsListChrome()
        .navigationTitle("离线识别").navigationBarTitleDisplayMode(.inline)
    }

    /// An engine's name and what it is, with its readiness on a third line.
    private func engine(_ title: String, _ detail: String, status: String, statusColor: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            SettingsTitleSubtitle(title: title, subtitle: detail)
            Text(status).font(EloTypography.settingsSubtitle).foregroundStyle(statusColor)
        }.padding(.vertical, 2)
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
        List { Group {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .firstTextBaseline) {
                        Text("每次说话会带上").font(EloTypography.settingsRow).tracking(EloTypography.settingsRowTracking)
                            .foregroundStyle(palette.ink)
                        Spacer(minLength: 8)
                        Text("约 \(plan.used) / \(HotwordPlan.budget)").font(EloTypography.settingsValue.monospacedDigit())
                            .foregroundStyle(plan.overflowed ? palette.need : palette.secondary)
                    }
                    ProgressView(value: Double(min(plan.used, HotwordPlan.budget)), total: Double(HotwordPlan.budget)).tint(plan.overflowed ? palette.needDot : palette.runDot)
                    FlowLayout(spacing: 5) {
                        if plan.context != nil { chip("上下文：Agent 最后一句话", style: .context) }
                        ForEach(Array(plan.words.enumerated()), id: \.offset) { _, word in
                            chip(word.text, style: !word.fits ? .cut : word.source == .mine ? .mine : .auto)
                        }
                    }
                }.padding(.vertical, 4)
            } footer: {
                EloSettingsSectionFooter("火山每次最多收约 100 个词元的热词和上下文，多出来的从后面丢掉，所以按顺序取：我的词 → 当前会话 → 最近出现的词 → 常用命令。最近出现的词要到说话时才知道，这里只是示意。")
            }

            Section {
                ForEach(settings.preferences.myWords, id: \.self) { word in
                    Text(word).font(EloTypography.settingsBody.monospaced()).foregroundStyle(palette.ink)
                }
                .onDelete { settings.preferences.myWords.remove(atOffsets: $0) }
                .onMove { settings.preferences.myWords.move(fromOffsets: $0, toOffset: $1) }
                HStack(spacing: 10) {
                    TextField("加一个词，比如 Datafusion", text: $newWord).font(EloTypography.settingsBody.monospaced())
                        .textInputAutocapitalization(.never).autocorrectionDisabled().onSubmit(add)
                        .accessibilityIdentifier("voice.newWord")
                    Button(action: add) { Text("添加").font(EloTypography.settingsValue.weight(.medium)) }
                        .buttonStyle(.borderless).disabled(newWord.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            } header: { EloSettingsSectionHeader("我的词（总是最先带上）") } footer: {
                EloSettingsSectionFooter("识别错一次就加一个。左滑删除，长按拖动调整先后。")
            }

            Section {
                Toggle(isOn: $settings.preferences.autoNames) { labeled("当前 Bot 和会话的名字", "比如 个人助手、datafusion") }
                Toggle(isOn: $settings.preferences.autoRecent) { labeled("最近消息和终端里出现的词", "文件名、命令、带下划线或点的英文词") }
                Toggle(isOn: $settings.preferences.autoCommands) { labeled("常用命令", HotwordPlan.commands.joined(separator: " "), mono: true) }
                Toggle(isOn: $settings.preferences.agentContext) { labeled("把 Agent 最后一句话当上下文", "它刚提到的词，你接着说时更容易认对") }
            } header: { EloSettingsSectionHeader("自动带上") }
            .tint(palette.switchOn)

            Section {
                TextField("没有就留空", text: $table).font(EloTypography.settingsBody.monospaced())
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .onSubmit { settings.preferences.boostingTableID = table.trimmingCharacters(in: .whitespaces) }
            } header: { EloSettingsSectionHeader("火山控制台热词表 ID（可选）") } footer: {
                EloSettingsSectionFooter("几百上千个词放不进每次的 100 个词元，就在火山控制台建一张热词表，把 ID 填在这里，在线识别每次都会用上它。")
            }
        }.listRowBackground(palette.settingsCard) }
        .eloSettingsListChrome()
        .navigationTitle("热词").navigationBarTitleDisplayMode(.inline)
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
        Text(text).font(EloTypography.settingsMono)
            .strikethrough(style == .cut)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .foregroundStyle(style == .mine ? palette.onAccent : style == .cut ? palette.faint : style == .context ? palette.link : palette.ink)
            .background(style == .mine ? palette.accent : style == .context ? palette.runBackground : style == .cut ? Color.clear : palette.fill, in: Capsule())
            .overlay { if style == .cut { Capsule().strokeBorder(palette.line, style: StrokeStyle(lineWidth: 1, dash: [3])) } }
    }
    private func labeled(_ title: String, _ detail: String, mono: Bool = false) -> some View {
        SettingsTitleSubtitle(title: title, subtitle: detail, monoSubtitle: mono).padding(.vertical, 2)
    }
}

/// A row's title over an optional description, on the settings type scale.
private struct SettingsTitleSubtitle: View {
    let title: String
    var subtitle: String? = nil
    /// The description's colour; the secondary ink when nil.
    var subtitleColor: Color? = nil
    /// Sets the description in the settings mono face, for identifiers and commands.
    var monoSubtitle = false
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(EloTypography.settingsRow)
                .tracking(EloTypography.settingsRowTracking)
                .foregroundStyle(palette.ink)
            if let subtitle {
                Text(subtitle)
                    .font(monoSubtitle ? EloTypography.settingsMono : EloTypography.settingsSubtitle)
                    .foregroundStyle(subtitleColor ?? palette.secondary)
                    .lineSpacing(1.5)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// A row you choose by tapping it: title and description, with a checkmark on the chosen one.
private struct SettingsChoiceRow: View {
    let title: String
    let subtitle: String
    var monoSubtitle = false
    let selected: Bool
    let action: () -> Void
    @Environment(\.moshiPalette) private var palette

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                SettingsTitleSubtitle(title: title, subtitle: subtitle, monoSubtitle: monoSubtitle)
                Spacer(minLength: 8)
                if selected {
                    Image(systemName: "checkmark").font(.system(size: 13.5, weight: .semibold)).foregroundStyle(palette.ink)
                }
            }.padding(.vertical, 2).contentShape(Rectangle())
        }.buttonStyle(.plain)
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

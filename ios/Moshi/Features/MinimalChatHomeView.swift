import ImageIO
import MoshiCore
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Reusable Strictly Passive Chat Top Header

/// Strictly passive centered header for Chat Home and Chat Sessions.
/// Enforces HANDOVER-SPEC §2.8 & §5 redlines:
/// - Shared Dynamic Type title and subtitle styles.
/// - ZERO chevron, ZERO button chrome, NOT tappable (`allowsHitTesting(false)`).
struct MinimalPassiveChatNavHeader: View {
    let title: String
    let modelSubtitle: String
    var compactTitle: Bool = false

    @Environment(\.moshiPalette) private var palette

    init(title: String, modelSubtitle: String, compactTitle: Bool = false) {
        self.title = title
        self.modelSubtitle = modelSubtitle
        self.compactTitle = compactTitle
    }

    @Environment(\.dynamicTypeSize) private var typeSize

    private var trimmedSubtitle: String {
        modelSubtitle.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        VStack(spacing: 1) {
            Text(title)
                .font(compactTitle ? .subheadline.weight(.semibold) : EloTypography.navTitle)
                .tracking(EloTypography.navTitleTracking)
                .foregroundStyle(palette.ink)
                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                .truncationMode(.tail)

            if !trimmedSubtitle.isEmpty {
                Text(trimmedSubtitle)
                    .font(EloTypography.navSubtitle)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .truncationMode(.tail)
            }
        }
        .multilineTextAlignment(.center)
        .allowsHitTesting(false)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

// MARK: - Minimalist Chat World Home Screen

/// Airy, strictly isolated Chat World home screen matching `elo-ios-dual-world-minimal.html`
/// (`renderChatHome`) and `HANDOVER-SPEC.md` §1.2, §1.3, §2.2, §2.8, §5.
/// Contains ZERO hosts, ZERO Worktrees, ZERO Bots, and ZERO terminal controls.
struct MinimalChatHomeView: View {
    let coordinator: NavigationCoordinator
    let dailyChats: DailyChatStore
    var onVoice: (() -> Void)? = nil
    var onReferenceKnowledge: (() -> Void)? = nil

    @Environment(WorkspaceStore.self) private var store
    @Environment(\.moshiPalette) private var palette

    private let preferences = MinimalComposerPreferences.shared

    @State private var draftText = ""
    @State private var draftRevision = 0
    @State private var retryMessage: DailyChatSubmission?
    @State private var pendingMessage: DailyPendingMessage?
    @State private var boundScope: ConversationScope?
    private var draftScope: ConversationScope { store.dailyScope(nil) }
    private var draftKey: DraftKey { .scoped(.daily, draftScope) }

    @State private var rawModels: [DailyChatModelOption] = []
    @State private var isLoadingModels = false
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    @State private var pendingImages: [DailyChatImage] = []
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var isImportingImages = false
    @State private var showPhotoPicker = false
    @State private var showCameraPicker = false
    @State private var showFileImporter = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var showVoiceSheet = false

    private let imageAttachmentLimit = 8

    init(
        coordinator: NavigationCoordinator,
        dailyChats: DailyChatStore,
        onVoice: (() -> Void)? = nil,
        onReferenceKnowledge: (() -> Void)? = nil
    ) {
        self.coordinator = coordinator
        self.dailyChats = dailyChats
        self.onVoice = onVoice
        self.onReferenceKnowledge = onReferenceKnowledge
    }

    // MARK: Derived Model & Capability State

    private var isChatSupported: Bool {
        DailyChatStore.supported(store)
    }

    private var modelLoadKey: ModelLoadKey {
        ModelLoadKey(
            clientID: store.macClient.map(ObjectIdentifier.init),
            instanceID: store.remoteInstanceID,
            supported: isChatSupported
        )
    }

    private var selectableRawModels: [DailyChatModelOption] {
        let selectable = rawModels.filter(\.isSelectable)
        return selectable.isEmpty ? rawModels : selectable
    }

    private var catalogOptions: [MinimalAgentOption] {
        MinimalComposerModelCatalog.options(from: selectableRawModels)
    }

    private var activeAgent: MinimalAgentOption {
        preferences.resolvedOption(in: catalogOptions)
    }

    private var selectedRawModel: DailyChatModelOption? {
        if let dailyID = activeAgent.dailyChatModelID,
           let exact = rawModels.first(where: { $0.id == dailyID }) {
            return exact
        }
        return rawModels.first(where: { $0.isDefault == true && $0.isSelectable })
            ?? rawModels.first(where: \.isSelectable)
    }

    private var activeModelSupportsImages: Bool {
        guard let model = selectedRawModel else { return true }
        return model.capabilities.supportsImages
    }

    private var remainingImageSlots: Int {
        max(0, imageAttachmentLimit - pendingImages.count)
    }

    private var canSubmit: Bool {
        isChatSupported && boundScope == draftScope
            && !isLoadingModels
            && !isSubmitting
            && !isImportingImages
            && (pendingImages.isEmpty || activeModelSupportsImages)
    }

    private var selectedModelBinding: Binding<String> {
        Binding(
            get: { activeAgent.id },
            set: { nextID in
                preferences.selectedAgentID = nextID
                if errorMessage != nil {
                    errorMessage = nil
                }
            }
        )
    }

    private var effortBinding: Binding<MinimalEffortLevel> {
        Binding(
            get: { preferences.effort },
            set: { nextEffort in
                preferences.effort = nextEffort
            }
        )
    }

    private var composerCallbacks: MinimalCapsuleComposerCallbacks {
        let camera: (() -> Void)? = UIImagePickerController.isSourceTypeAvailable(.camera) ? { handleCameraAction() } : nil
        return MinimalCapsuleComposerCallbacks(
            onCamera: camera,
            onPhotos: handlePhotosAction,
            onFiles: handleFilesAction,
            onVoice: handleVoiceAction,
            onReferenceKnowledge: handleReferenceKnowledgeAction
        )
    }

    private var voiceContext: VoiceContext {
        VoiceContext(
            names: ["Chat", activeAgent.displayName],
            recentText: draftText,
            agentLine: nil
        )
    }

    // MARK: Body

    var body: some View {
        VStack(spacing: 0) {
            topNavBar
            airyBody
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .task(id: draftScope) {
            await restoreSavedDraftIfNeeded()
            if !Task.isCancelled { consumeComposerIntent() }
        }
        .onChange(of: coordinator.composerRequestID) { _, _ in consumeComposerIntent() }
        .task(id: modelLoadKey) {
            await loadModels()
        }
        .onChange(of: draftText) { persistEdit() }
        .onChange(of: pendingImages) { persistEdit() }
        .onChange(of: pickedPhotos) { _, items in
            guard !items.isEmpty else { return }
            isImportingImages = true
            Task { await importPhotoPickerItems(items) }
        }
        .photosPicker(
            isPresented: $showPhotoPicker,
            selection: $pickedPhotos,
            maxSelectionCount: max(1, remainingImageSlots),
            matching: .images
        )
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.plainText, .sourceCode, .json, .image]
        ) { result in
            handleFileImport(result)
        }
        .fullScreenCover(isPresented: $showCameraPicker) {
            MinimalChatCameraPicker { image in
                showCameraPicker = false
                if let image {
                    importCapturedImage(image)
                }
            }
            .ignoresSafeArea()
        }
        .sheet(isPresented: $showVoiceSheet) {
            voiceCaptureSheet
                .environment(\.moshiPalette, palette)
                .preferredColorScheme(palette.dark ? .dark : .light)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chatHome.screen")
    }

    // MARK: Passive Top Bar (§2.8 & §5 Redline)

    private var topNavBar: some View {
        EloTopNavBar(showBorder: false) {
            EloNavIconButton(
                icon: .menu,
                size: 19,
                lineWidth: 1.9,
                accessibilityLabel: "打开侧边栏",
                accessibilityIdentifier: "chatHome.menu"
            ) {
                Haptics.tap()
                dismissKeyboard()
                coordinator.openDrawer()
            }
        } center: {
            MinimalPassiveChatNavHeader(
                title: "Chat",
                modelSubtitle: activeAgent.displayName
            )
            .accessibilityIdentifier("chatHome.passiveHeader")
        } trailing: {
            EloNavIconButton(
                icon: .edit,
                size: 17,
                lineWidth: 1.85,
                accessibilityLabel: "新对话",
                accessibilityIdentifier: "chatHome.newChat"
            ) {
                startFreshChat()
            }
        }
    }

    // MARK: Airy Center & Bottom Composer Dock

    private var airyBody: some View {
        VStack(spacing: 0) {
            airyCenter
            bottomDock
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    private var airyCenter: some View {
        VStack(spacing: 10) {
            Text("有什么想聊的？")
                .font(EloTypography.greeting)
                .tracking(EloTypography.greetingTracking)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("chatHome.greeting")

            if !isChatSupported {
                Text(
                    store.macClient == nil
                        ? "连接 Mac 后即可开始对话"
                        : "更新 Mac 上的 ELO 后即可开始对话"
                )
                .font(EloTypography.navSubtitle)
                .foregroundStyle(palette.muted)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("chatHome.unavailableNote")
            }
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
        .onTapGesture {
            dismissKeyboard()
        }
    }

    private var bottomDock: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let pendingMessage, pendingMessage.matches(scope: draftScope, connection: store.connectionGeneration,
                                                         instance: store.remoteInstanceID) {
                DailyPendingBubble(message: pendingMessage).id(pendingMessage.id)
            }
            if let errorMessage, !errorMessage.isEmpty {
                errorLine(errorMessage)
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            if !pendingImages.isEmpty && !activeModelSupportsImages {
                Text("当前模型暂不支持图片，请切换模型或移除图片后再发送。")
                    .font(EloTypography.navSubtitle)
                    .foregroundStyle(palette.secondary)
                    .padding(.horizontal, 6)
                    .transition(.opacity)
            }

            if !pendingImages.isEmpty || isImportingImages {
                pendingImagesStrip
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            LegacyDraftRecovery(keys: [.dailyChat(chatID: "new")], destination: draftKey, text: $draftText, images: pendingImages)
            MinimalCapsuleComposer(
                text: $draftText,
                placeholder: "询问 ELO",
                context: .chat,
                models: catalogOptions,
                selectedModelID: selectedModelBinding,
                effort: effortBinding,
                hasAttachments: !pendingImages.isEmpty,
                canSend: canSubmit,
                isSendingOrRunning: isSubmitting,
                voice: MinimalCapsuleVoiceConfig(
                    canEdit: true,
                    releaseTitle: { VoiceSettings.shared.preferences.afterRelease.title(terminal: false) },
                    context: { voiceContext },
                    onFinished: handleVoiceFinished,
                    onSwitchToTalkBar: handleVoiceAction
                ),
                callbacks: composerCallbacks,
                onSend: {
                    Task { await submitChat() }
                }
            )
        }
        .animation(.easeOut(duration: 0.16), value: errorMessage)
        .animation(.easeOut(duration: 0.16), value: pendingImages.count)
        .animation(.easeOut(duration: 0.16), value: isImportingImages)
    }

    private func errorLine(_ message: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(message)
                .font(.system(.caption, weight: .regular))
                .foregroundStyle(palette.bad)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel("错误：\(message)")

            Spacer(minLength: 4)

            Button {
                Haptics.tap()
                errorMessage = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.system(.caption2, weight: .semibold))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭错误提示")
        }
        .padding(.horizontal, 6)
        .accessibilityIdentifier("chatHome.error")
    }

    private var pendingImagesStrip: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(Array(pendingImages.enumerated()), id: \.offset) { index, image in
                    MinimalChatPendingThumbnail(image: image) {
                        Haptics.tap()
                        if pendingImages.indices.contains(index) {
                            pendingImages.remove(at: index)
                        }
                    }
                }

                if isImportingImages {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(palette.fill)
                        .frame(width: 52, height: 52)
                        .overlay {
                            ProgressView()
                                .controlSize(.small)
                                .tint(palette.secondary)
                        }
                        .accessibilityLabel("正在处理图片")
                }
            }
            .padding(.horizontal, 4)
            .padding(.top, 4)
        }
        .scrollIndicators(.hidden)
        .accessibilityIdentifier("chatHome.pendingImages")
    }

    // MARK: Built-In Voice Sheet (Fallback when `onVoice == nil`)

    private var voiceCaptureSheet: some View {
        VStack(spacing: 16) {
            HStack {
                Text("语音输入")
                    .font(EloTypography.navTitle)
                    .tracking(EloTypography.navTitleTracking)
                    .foregroundStyle(palette.ink)

                Spacer(minLength: 8)

                Button {
                    Haptics.tap()
                    showVoiceSheet = false
                } label: {
                    EloLineIcon(kind: .close, size: 16, lineWidth: 2)
                        .foregroundStyle(palette.secondary)
                        .frame(width: 30, height: 30)
                        .controlHitTarget()
                }
                .buttonStyle(.plain)
                .accessibilityLabel("关闭语音输入")
            }

            if !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(draftText)
                    .font(EloTypography.bodyInput)
                    .foregroundStyle(palette.secondary)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(palette.bgSoft)
                    )
            }

            HoldToTalkButton(
                background: palette.fill,
                foreground: palette.ink,
                height: 46,
                title: draftText.isEmpty ? "按住 说话" : "按住 接着说",
                canEdit: true,
                releaseTitle: VoiceSettings.shared.preferences.afterRelease.title(terminal: false),
                context: { voiceContext },
                finished: handleVoiceFinished
            )

            Text("按住说话，向左滑动取消，向右滑动仅转文字")
                .font(EloTypography.navSubtitle)
                .foregroundStyle(palette.muted)
        }
        .padding(.horizontal, 20)
        .padding(.top, 18)
        .padding(.bottom, 16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(palette.background)
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.height(280), .large])
        .presentationDragIndicator(.visible)
    }

    // MARK: Actions & Daily Chat Commands

    private func startFreshChat() {
        Haptics.tap()
        dismissKeyboard()
        draftText = ""
        pendingImages = []
        pickedPhotos = []
        errorMessage = nil
        retryMessage = nil
        pendingMessage = nil
        draftRevision &+= 1
        DraftPersistenceHelper.shared.clear(for: draftKey)
    }

    private func persistEdit() {
        guard boundScope == draftScope else { return }
        draftRevision &+= 1
        DraftPersistenceHelper.shared.save(draftText, for: draftKey, images: pendingImages)
    }

    private func restoreSavedDraftIfNeeded() async {
        let target = draftScope
        if let saved = await DraftPersistenceHelper.shared.loadRecord(for: draftKey),
           !Task.isCancelled, target == draftScope, draftText.isEmpty, pendingImages.isEmpty {
            draftText = saved.text
            pendingImages = saved.images ?? []
        }
        guard !Task.isCancelled, target == draftScope else { return }
        boundScope = target
    }

    private func loadModels(refresh: Bool = false) async {
        guard isChatSupported else {
            rawModels = []
            return
        }
        guard !isLoadingModels else { return }
        isLoadingModels = true
        defer { isLoadingModels = false }

        do {
            let result = try await store.command(
                "daily-chat:models",
                input: ["refresh": .bool(refresh)],
                as: ModelsPayload.self
            )
            guard !Task.isCancelled else { return }
            rawModels = result.models
        } catch {
            // Keep offline defaults quietly on home screen if background model fetch fails.
        }
    }

    private var submissionPayload: [String: JSONValue] {
        var input: [String: JSONValue] = ["text": .string(draftText)]
        if !pendingImages.isEmpty { input["images"] = .array(pendingImages.map(\.payload)) }
        if let model = selectedRawModel {
            input["binding"] = model.binding(effort: preferences.effort.rawValue)
            if ["codex", "claude"].contains(model.driver) { input["permission"] = .string("read-only") }
        }
        return input
    }

    private func submitChat() async {
        guard canSubmit, !pendingImages.isEmpty || draftText.contains(where: { !$0.isWhitespace }) else { return }
        let connection = store.connectionGeneration
        let submission = DailyChatSubmission(scope: draftScope, revision: draftRevision,
                                             payload: submissionPayload, retry: retryMessage)
        let drafts = DraftPersistenceHelper.shared
        drafts.beginSubmission(submission)
        defer { drafts.endSubmission(submission) }
        retryMessage = submission
        let pending = DailyPendingMessage(submission, connection: connection, instance: store.remoteInstanceID)
        pendingMessage = pending
        defer { if pendingMessage?.id == pending.id { pendingMessage = nil } }
        var dispatched = false
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let request = submission.request
            let size = try await Task.detached { try JSONEncoder().encode(request).count }.value
            guard size < 980_000 else { throw MacError.server("消息与图片合计过大，请减少附件或缩短内容。") }
            guard !Task.isCancelled, retryMessage == submission,
                  pending.matches(scope: draftScope, connection: store.connectionGeneration,
                                  instance: store.remoteInstanceID) else { return }
            dispatched = true
            let result = try await store.command("daily-chat:create-and-send", input: request,
                                                 as: DailyChatStore.MutationPayload.self)
            guard pending.matches(scope: draftScope, connection: store.connectionGeneration,
                                  instance: store.remoteInstanceID) else { return }
            guard let returnedChat = result.chat,
                  pending.accepts(chatID: returnedChat.id, echo: result.clientMessageId)
            else { throw MacError.invalidResponse }
            if pendingMessage?.id == pending.id { pendingMessage = nil }
            dailyChats.apply(result, store: store)
            guard retryMessage == submission else { return }
            retryMessage = nil
            guard submission.canClear(scope: draftScope, revision: draftRevision, payload: submissionPayload,
                                      echoedMessageID: result.clientMessageId),
                  drafts.clearSubmittedDraft(submission) else {
                errorMessage = "上一条消息已发送，已保留当前编辑的草稿。"
                return
            }
            draftText = ""
            pendingImages = []
            dismissKeyboard()
            coordinator.openDailyChat(returnedChat.id)
        } catch {
            guard retryMessage == submission,
                  pending.matches(scope: draftScope, connection: store.connectionGeneration,
                                  instance: store.remoteInstanceID) else { return }
            errorMessage = DailyPendingMessage.failureMessage(error, dispatched: dispatched)
        }
    }

    // MARK: Attachment & Plus Menu Handlers

    private func handleCameraAction() {
        guard remainingImageSlots > 0 else {
            errorMessage = "最多可同时附带 \(imageAttachmentLimit) 张图片。"
            return
        }
        guard activeModelSupportsImages else {
            errorMessage = "当前模型暂不支持图片，请先切换支持图片的模型。"
            return
        }
        errorMessage = nil
        if UIImagePickerController.isSourceTypeAvailable(.camera) {
            showCameraPicker = true
        } else {
            showPhotoPicker = true
        }
    }

    private func handlePhotosAction() {
        guard remainingImageSlots > 0 else {
            errorMessage = "最多可同时附带 \(imageAttachmentLimit) 张图片。"
            return
        }
        guard activeModelSupportsImages else {
            errorMessage = "当前模型暂不支持图片，请先切换支持图片的模型。"
            return
        }
        errorMessage = nil
        showPhotoPicker = true
    }

    private func handleFilesAction() {
        errorMessage = nil
        showFileImporter = true
    }

    private func consumeComposerIntent() {
        guard boundScope == draftScope, let intent = coordinator.takeComposerIntent(for: draftScope, store: store) else { return }
        switch intent {
        case .beginVoice: handleVoiceAction()
        case .text: draftText = intent.appending(to: draftText)
        }
    }

    private func handleVoiceAction() {
        errorMessage = nil
        dismissKeyboard()
        if let onVoice {
            onVoice()
        } else {
            showVoiceSheet = true
        }
    }

    private func handleReferenceKnowledgeAction() {
        errorMessage = nil
        if let onReferenceKnowledge {
            onReferenceKnowledge()
            return
        }
        let prefix = "结合知识库回答："
        if !draftText.contains(prefix) {
            let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
            draftText = trimmed.isEmpty ? prefix : "\(prefix)\n\(draftText)"
        }
    }

    private func handleVoiceFinished(_ spoken: String, _ zone: VoiceZone) {
        draftText = SegmentedTranscript.join(draftText, spoken)
        showVoiceSheet = false
        guard zone == .send,
              VoiceSettings.shared.preferences.afterRelease == .send,
              canSubmit else { return }
        Task { await submitChat() }
    }

    private func importPhotoPickerItems(_ items: [PhotosPickerItem]) async {
        defer {
            pickedPhotos = []
            isImportingImages = false
        }
        errorMessage = nil

        for item in items.prefix(remainingImageSlots) {
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else {
                    throw MacError.invalidResponse
                }
                let encoded = await Task.detached(priority: .userInitiated) {
                    MinimalChatPhotoCompressor.jpegBase64(from: data)
                }.value
                guard let encoded else {
                    throw MacError.invalidResponse
                }
                pendingImages.append(
                    DailyChatImage(
                        name: "image-\(pendingImages.count + 1).jpg",
                        mimeType: "image/jpeg",
                        data: encoded
                    )
                )
            } catch {
                errorMessage = "有图片无法读取或压缩，请重新选择。"
            }
        }
    }

    private func importCapturedImage(_ image: UIImage) {
        guard remainingImageSlots > 0 else { return }
        guard let rawData = image.jpegData(compressionQuality: 0.9) else {
            errorMessage = "无法处理拍摄的照片，请重试。"
            return
        }
        isImportingImages = true
        Task {
            defer { isImportingImages = false }
            let encoded = await Task.detached(priority: .userInitiated) {
                MinimalChatPhotoCompressor.jpegBase64(from: rawData)
            }.value
            guard let encoded else {
                errorMessage = "无法压缩拍摄的照片，请重试。"
                return
            }
            pendingImages.append(
                DailyChatImage(
                    name: "camera-\(pendingImages.count + 1).jpg",
                    mimeType: "image/jpeg",
                    data: encoded
                )
            )
        }
    }

    private func handleFileImport(_ result: Result<URL, any Error>) {
        switch result {
        case .failure(let error):
            errorMessage = error.localizedDescription
        case .success(let url):
            let scoped = url.startAccessingSecurityScopedResource()
            defer {
                if scoped { url.stopAccessingSecurityScopedResource() }
            }

            let fileName = url.lastPathComponent
            let ext = url.pathExtension.lowercased()
            let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "heic", "heif", "webp", "gif"]

            if imageExtensions.contains(ext) {
                guard remainingImageSlots > 0 else {
                    errorMessage = "最多可同时附带 \(imageAttachmentLimit) 张图片。"
                    return
                }
                guard let data = try? Data(contentsOf: url) else {
                    errorMessage = "无法读取所选图片文件。"
                    return
                }
                isImportingImages = true
                Task {
                    defer { isImportingImages = false }
                    let encoded = await Task.detached(priority: .userInitiated) {
                        MinimalChatPhotoCompressor.jpegBase64(from: data)
                    }.value
                    guard let encoded else {
                        errorMessage = "图片压缩失败，请重新选择。"
                        return
                    }
                    pendingImages.append(
                        DailyChatImage(name: fileName, mimeType: "image/jpeg", data: encoded)
                    )
                }
                return
            }

            do {
                let data = try Data(contentsOf: url)
                guard data.count <= 64_000 else {
                    errorMessage = "文本文件过大（上限 64 KB），请精简后再附带。"
                    return
                }
                guard let content = String(data: data, encoding: .utf8) else {
                    errorMessage = "仅支持 UTF-8 文本或图片文件。"
                    return
                }
                let snippet = "[\(fileName)]\n```\n\(content)\n```"
                let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
                draftText = trimmed.isEmpty ? snippet : "\(draftText)\n\n\(snippet)"
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(
            #selector(UIResponder.resignFirstResponder),
            to: nil,
            from: nil,
            for: nil
        )
    }

    // MARK: Private Types

    private struct ModelLoadKey: Equatable {
        let clientID: ObjectIdentifier?
        let instanceID: String?
        let supported: Bool
    }

    private struct ModelsPayload: Decodable, Sendable {
        let models: [DailyChatModelOption]
    }
}

// MARK: - Private Pending Image Thumbnail

private struct MinimalChatPendingThumbnail: View {
    let image: DailyChatImage
    let onRemove: () -> Void

    @Environment(\.moshiPalette) private var palette

    var body: some View {
        DailyChatImagePreviewThumbnail(image: image, side: 52, cornerRadius: 12)
            .overlay(alignment: .topTrailing) {
                Button(action: onRemove) {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(.callout, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .background(palette.card, in: Circle())
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .offset(x: 4, y: -4)
                .accessibilityLabel("移除图片")
                .accessibilityValue(Text(verbatim: image.name))
            }
    }
}

// MARK: - Private Camera Picker Wrapper

private struct MinimalChatCameraPicker: UIViewControllerRepresentable {
    let onComplete: (UIImage?) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onComplete: onComplete)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onComplete: (UIImage?) -> Void

        init(onComplete: @escaping (UIImage?) -> Void) {
            self.onComplete = onComplete
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            onComplete(info[.originalImage] as? UIImage)
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onComplete(nil)
        }
    }
}

// MARK: - Private JPEG Compressor

enum MinimalChatPhotoCompressor {
    nonisolated static func jpegBase64(from data: Data) -> String? {
        jpegData(from: data)?.base64EncodedString()
    }

    nonisolated static func jpegData(from data: Data) -> Data? {
        // The share inbox also accepts text and other file types. ImageIO can
        // create an untyped source for those, but it cannot make a thumbnail.
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) != nil, CGImageSourceGetCount(source) > 0 else { return nil }
        for size in [1600, 1100, 800, 500, 320] {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: size,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
                continue
            }
            for quality in [0.82, 0.64, 0.46] {
                let bytes = NSMutableData()
                guard let output = CGImageDestinationCreateWithData(
                    bytes,
                    "public.jpeg" as CFString,
                    1,
                    nil
                ) else {
                    return nil
                }
                CGImageDestinationAddImage(
                    output,
                    image,
                    [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary
                )
                if CGImageDestinationFinalize(output), bytes.length <= 84_000 {
                    return bytes as Data
                }
            }
        }
        return nil
    }
}

// MARK: - Previews

#if DEBUG
private struct MinimalChatHomePreviewShell: View {
    let dark: Bool
    @State private var store = WorkspaceStore()
    @State private var coordinator = NavigationCoordinator()
    @State private var dailyChats = DailyChatStore()

    var body: some View {
        let palette = Palette(dark: dark)
        MinimalChatHomeView(coordinator: coordinator, dailyChats: dailyChats)
            .environment(store)
            .environment(\.moshiPalette, palette)
            .preferredColorScheme(dark ? .dark : .light)
    }
}

#Preview("Light · Chat Home") {
    MinimalChatHomePreviewShell(dark: false)
}

#Preview("Dark · Chat Home") {
    MinimalChatHomePreviewShell(dark: true)
}
#endif

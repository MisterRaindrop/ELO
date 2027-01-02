import SwiftUI
import UIKit
import ImageIO
import PDFKit
import MoshiCore
import WebKit

struct RemoteFilesView: View {
    let hostID: String
    var initialPath: String = ""
    var onOpenThread: ((String, String?) -> Void)?
    @Environment(WorkspaceStore.self) private var store
    @State private var path = ""
    @State private var listing: JSONValue = [:]
    @State private var error: String?
    @State private var loading = false
    @State private var openedFile: RemoteFilePreview.Request?
    @State private var searchQuery = ""
    @State private var searchHits: [RemoteFileSearchHit] = []
    @State private var searching = false

    init(hostID: String, initialPath: String = "", onOpenThread: ((String, String?) -> Void)? = nil) {
        self.hostID = hostID
        self.initialPath = initialPath
        self.onOpenThread = onOpenThread
        _path = State(initialValue: initialPath)
    }

    var body: some View {
        List {
            Section {
                HStack {
                    TextField("目录（留空为用户目录）", text: $path)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.go)
                        .onSubmit { Task { await load(path) } }
                        .accessibilityIdentifier("filesPath")
                    if !path.isEmpty {
                        Button { path = "" } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary).frame(width: 32, height: 44)
                        }.accessibilityLabel("清空目录").accessibilityIdentifier("filesClear")
                    }
                    Button { Task { await load(path) } } label: {
                        Image(systemName: "arrow.right.circle.fill").frame(width: 32, height: 44)
                    }.accessibilityLabel("打开目录").accessibilityIdentifier("filesLoad")
                }.buttonStyle(.borderless).disabled(loading)
                if let parent = listing["parentPath"].string {
                    Button("上一级", systemImage: "arrow.up") { Task { await load(parent) } }
                        .disabled(loading).accessibilityIdentifier("filesParent")
                }
            }
            if loading || searching { ProgressView() }
            if let error { ErrorText(text: error) }
            if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Section("搜索结果 (\(searchHits.count))") {
                    if searchHits.isEmpty && !searching {
                        Text("没有匹配的文件").foregroundStyle(.secondary)
                    } else {
                        ForEach(searchHits) { hit in
                            Button {
                                openedFile = .init(hostID: hostID, path: hit.path)
                            } label: {
                                HStack(spacing: 12) {
                                    MoshiFileTypeIcon(path: hit.name, isDirectory: false, size: 24)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(hit.name).foregroundStyle(.primary).lineLimit(1)
                                        Text(hit.relativePath).font(.caption2.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
            } else {
            Section {
                ForEach(Array(listing["entries"].array.enumerated()), id: \.offset) { _, entry in
                    let directory = entry["kind"].string == "directory"
                    let name = entry["name"].string ?? "文件"
                    Button {
                        guard let path = entry["path"].string else { return }
                        if directory { Task { await load(path) } }
                        else { openedFile = .init(hostID: hostID, path: path) }
                    } label: {
                        HStack(spacing: 12) {
                            MoshiFileTypeIcon(path: name, isDirectory: directory, size: 26)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(name).foregroundStyle(.primary)
                                if directory { Text("文件夹").font(.caption2).foregroundStyle(.secondary) }
                                else if let size = entry["size"].number {
                                    Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
                                        .font(.caption2).foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                        }
                    }.disabled(loading).accessibilityIdentifier("file.\(name)")
                }
                if listing["truncated"].bool {
                    Text("文件较多，当前仅显示部分。可输入具体目录继续浏览。")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            }
        }
        .navigationTitle("文件浏览").navigationBarTitleDisplayMode(.inline)
        .searchable(text: $searchQuery, prompt: "快速搜索项目文件…")
        .task(id: searchQuery) {
            await performSearch()
        }
        .toolbar {
            NavigationLink {
                RemoteGitView(hostID: hostID, initialPath: listing["path"].string ?? path, onOpenThread: onOpenThread)
            } label: {
                Label("查看 Git", systemImage: "arrow.triangle.branch")
            }.disabled(loading || (listing["path"].string ?? path).isEmpty).accessibilityIdentifier("filesGit")
        }
        .task { if listing["path"].string == nil { await load(initialPath) } }
        .refreshable { await load(path) }
        .sheet(item: $openedFile) { RemoteFilePreview(file: $0) }
    }

    private func load(_ directory: String) async {
        guard !loading else { return }
        loading = true; error = nil; defer { loading = false }
        do {
            var directory = directory
            if directory == "~" { directory = "" }
            else if directory.hasPrefix("~/") {
                let home = try await store.remoteHomeDirectory(hostID: hostID)
                directory = home + String(directory.dropFirst())
            }
            var input: [String: JSONValue] = ["hostId": .string(hostID)]
            if !directory.isEmpty { input["path"] = .string(directory) }
            let result = try await store.command("remote-directory:list", input: .object(input))
            try Task.checkCancellation()
            listing = result
            path = listing["path"].string ?? directory
        } catch { if !Task.isCancelled { listing = [:]; self.error = error.localizedDescription } }
    }

    private func performSearch() async {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            searchHits = []
            searching = false
            return
        }
        try? await Task.sleep(for: .milliseconds(180))
        guard !Task.isCancelled else { return }
        let baseDir = listing["path"].string ?? path
        if RemoteGitActionsClient.canSearchFiles(store: store, hostID: hostID), !baseDir.isEmpty {
            searching = true
            defer { searching = false }
            if let hits = try? await RemoteGitActionsClient.searchFiles(store: store, hostID: hostID, directory: baseDir, query: trimmed) {
                searchHits = hits
                return
            }
        }
        searchHits = listing["entries"].array.compactMap { entry -> RemoteFileSearchHit? in
            guard entry["kind"].string != "directory",
                  let name = entry["name"].string,
                  let fullPath = entry["path"].string,
                  name.localizedCaseInsensitiveContains(trimmed) else { return nil }
            return RemoteFileSearchHit(path: fullPath, relativePath: name, name: name)
        }
    }
}

struct RemoteDocument: Identifiable {
    let id = UUID()
    let title: String
    let content: String
    var path: String = ""
    var truncated = false
    var highlightLine: Int? = nil
    var sha256: String? = nil
}

struct RemoteDocumentView: View {
    @State private var document: RemoteDocument
    var hostID: String? = nil
    var onReload: (() async throws -> RemoteDocument)? = nil
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.moshiPalette) private var palette
    @State private var showSource = false
    @State private var currentContent: String
    @State private var baselineSha256: String
    @State private var editing = false
    @State private var draftContent = ""
    @State private var saving = false
    @State private var saveError: String?
    @State private var saveConflict = false
    @State private var savedBanner = false

    init(document: RemoteDocument, hostID: String? = nil, onReload: (() async throws -> RemoteDocument)? = nil) {
        _document = State(initialValue: document)
        self.hostID = hostID
        self.onReload = onReload
        let defaultSource = document.highlightLine != nil
            && (!document.path.isEmpty || !document.content.hasPrefix("diff --git "))
            && TerminalFilePathDetector.isHTML(document.path.isEmpty ? document.title : document.path)
        _showSource = State(initialValue: defaultSource)
        _currentContent = State(initialValue: document.content)
        _baselineSha256 = State(initialValue: document.sha256 ?? InlineDiffReviewHelper.sha256Hex(ofUTF8: document.content))
    }

    private var isMarkdown: Bool {
        // The Git browser passes unified diffs with the changed file's name as their title.
        if document.path.isEmpty && currentContent.hasPrefix("diff --git ") { return false }
        return TerminalFilePathDetector.isMarkdown(document.path.isEmpty ? document.title : document.path)
    }

    private var isHTML: Bool {
        (!document.path.isEmpty || !currentContent.hasPrefix("diff --git "))
            && TerminalFilePathDetector.isHTML(document.path.isEmpty ? document.title : document.path)
    }

    private var canEdit: Bool {
        hostID != nil
            && !document.path.isEmpty
            && !document.truncated
            && currentContent.utf8.count <= 512 * 1024
            && RemoteFileEditorClient.canEdit(store)
    }

    private var hasUnsavedChanges: Bool {
        !draftContent.utf8.elementsEqual(currentContent.utf8)
    }

    var body: some View {
        VStack(spacing: 8) {
            if savedBanner {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(palette.ok)
                    Text("已保存到主机")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(palette.card, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(palette.ok.opacity(0.4), lineWidth: 0.75))
                .padding(.horizontal, 16)
                .padding(.top, 4)
            }
            if let saveError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(palette.bad)
                        .font(.caption)
                    Text(saveError)
                        .font(.caption)
                        .foregroundStyle(palette.bad)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if saveConflict, let onReload {
                        Button("重新加载") {
                            Task { await reloadAfterConflict(onReload) }
                        }
                        .disabled(saving)
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(palette.bad.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                .padding(.horizontal, 16)
            }
            if editing {
                TextEditor(text: $draftContent)
                    .font(.system(.footnote, design: .monospaced))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled(true)
                    .scrollContentBackground(.hidden)
                    .padding(10)
                    .background(palette.card, in: .rect(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line, lineWidth: 0.75))
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
                    .disabled(saving)
                    .accessibilityIdentifier("remoteDocumentEditor")
            } else {
                if isMarkdown || isHTML {
                    Picker("显示方式", selection: $showSource) {
                        Text(isHTML ? "网页预览" : "渲染预览").tag(false)
                        Text("源码").tag(true)
                    }.pickerStyle(.segmented).padding(.horizontal, 16).padding(.top, 8)
                }
                if document.truncated {
                    Text("内容较长，当前只显示部分。请在 Mac 查看完整内容。")
                        .font(.caption).foregroundStyle(palette.secondary).padding(.horizontal, 16)
                }
                if isMarkdown && !showSource {
                    ScrollView {
                        ChatMarkdownView(source: currentContent)
                            .padding(16)
                            .background(palette.card, in: .rect(cornerRadius: 16))
                            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(palette.line, lineWidth: 0.5))
                            .padding(16)
                            .accessibilityIdentifier("remoteDocumentContent")
                    }
                } else if isHTML && !showSource {
                    RemoteHTMLPreview(content: currentContent, path: document.path)
                        .chatLinkPreviews(hostID: hostID)
                        .accessibilityIdentifier("remoteDocumentContent")
                } else {
                    RemoteDocumentSource(content: currentContent, filePath: document.path, highlightLine: document.highlightLine)
                        .padding(.horizontal, 12).padding(.vertical, 8)
                }
            }
        }
        .foregroundStyle(palette.ink).background(palette.background)
        .navigationTitle(editing ? "编辑 \(document.title)" : document.title)
        .navigationBarTitleDisplayMode(.inline)
        .interactiveDismissDisabled(editing)
        .toolbar {
            if editing {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        editing = false
                        saveError = nil
                        saveConflict = false
                    }
                    .disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await saveEdits() }
                    } label: {
                        if saving {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("保存").fontWeight(.semibold)
                        }
                    }
                    .disabled(saving || saveConflict || !hasUnsavedChanges)
                    .accessibilityIdentifier("remoteDocumentSave")
                }
            } else {
                ToolbarItemGroup(placement: .topBarLeading) {
                    Button("复制内容", systemImage: "doc.on.doc") { UIPasteboard.general.string = currentContent }
                    ShareLink(item: currentContent).accessibilityLabel("分享内容")
                }
                ToolbarItemGroup(placement: .confirmationAction) {
                    if canEdit {
                        Button("编辑") {
                            draftContent = currentContent
                            saveError = nil
                            saveConflict = false
                            savedBanner = false
                            editing = true
                        }
                        .accessibilityIdentifier("remoteDocumentEdit")
                    }
                    Button("完成") { dismiss() }.accessibilityIdentifier("remoteDocumentDone")
                }
            }
        }
    }

    private func saveEdits() async {
        guard let hostID, !saving, !saveConflict else { return }
        let content = draftContent
        saving = true
        saveError = nil
        saveConflict = false
        defer { saving = false }
        do {
            let response = try await RemoteFileEditorClient.save(
                store: store,
                hostID: hostID,
                path: document.path,
                content: content,
                expectedSha256: baselineSha256
            )
            guard response.ok else { throw MacError.invalidResponse }
            currentContent = content
            baselineSha256 = response.sha256
            editing = false
            savedBanner = true
            MoshiHaptics.play(.send)
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(2.2))
                savedBanner = false
            }
        } catch {
            saveError = error.localizedDescription
            saveConflict = RemoteFileEditorClient.isConflict(error)
            MoshiHaptics.play(.errorOrAbort)
        }
    }

    private func reloadAfterConflict(_ reload: () async throws -> RemoteDocument) async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let updated = try await reload()
            document = updated
            currentContent = updated.content
            baselineSha256 = updated.sha256 ?? InlineDiffReviewHelper.sha256Hex(ofUTF8: updated.content)
            draftContent = updated.content
            editing = false
            saveError = nil
            saveConflict = false
        } catch {
            saveError = error.localizedDescription
        }
    }
}

struct RemoteHTMLPreview: UIViewRepresentable {
    let content: String
    let path: String
    @Environment(\.openURL) private var openURL

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.allowsInlineMediaPlayback = true
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.scrollView.pinchGestureRecognizer?.isEnabled = true
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        let coordinator = context.coordinator
        coordinator.openURL = openURL
        guard content != coordinator.content || path != coordinator.path else { return }
        coordinator.content = content
        coordinator.path = path

        // Keep preview resources offline. Relative hrefs can still be routed to the remote file reader.
        var prefix = """
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' data:; img-src data:; media-src data:; font-src data:; base-uri https://moshi-document.invalid; form-action 'none'">
        """
        if path.hasPrefix("/") {
            var base = URLComponents()
            base.scheme = "https"
            base.host = "moshi-document.invalid"
            base.path = path
            if let url = base.url?.absoluteString {
                prefix += "<base href=\"\(url.replacingOccurrences(of: "&", with: "&amp;"))\">"
            }
        }
        var html = content
        let start = html.firstMatch(of: /(?i)^\s*<!doctype[^>]*>/)?.range.upperBound ?? html.startIndex
        html.insert(contentsOf: prefix, at: start)
        view.loadHTMLString(html, baseURL: nil)
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate {
        var openURL: OpenURLAction?
        var content: String?
        var path: String?

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
            guard let url = action.request.url else { decisionHandler(.cancel); return }
            if url.scheme == "about", url.path == "blank" { decisionHandler(.allow); return }
            decisionHandler(.cancel)
            guard action.navigationType == .linkActivated else { return }
            if url.host == "moshi-document.invalid", path?.hasPrefix("/") == true {
                if url.path == path, let anchor = url.fragment(percentEncoded: false) {
                    webView.callAsyncJavaScript("document.getElementById(anchor)?.scrollIntoView()", arguments: ["anchor": anchor],
                                                in: nil, in: .defaultClient, completionHandler: nil)
                } else if let link = ChatLink.fileURL(url.path) {
                    openURL?(link)
                }
            } else if ChatLink(url: url) != nil || url.scheme == "mailto" {
                openURL?(url)
            }
        }
    }
}

private struct RemoteDocumentSource: View {
    @Environment(\.moshiPalette) private var palette
    private let tokenizedLines: [[CodeToken]]
    private let highlightLine: Int?

    init(content: String, filePath: String = "", highlightLine: Int? = nil) {
        let ext = (filePath as NSString).pathExtension
        tokenizedLines = CodeHighlighter.tokenizeAll(content, language: ext)
        self.highlightLine = highlightLine
    }

    var body: some View {
        GeometryReader { viewport in
            ScrollViewReader { proxy in
                ScrollView([.horizontal, .vertical]) {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(tokenizedLines.indices, id: \.self) { index in
                            let lineNumber = index + 1
                            let isHighlighted = highlightLine == lineNumber
                            HStack(spacing: 0) {
                                Text("\(lineNumber)")
                                    .foregroundStyle(isHighlighted ? palette.ink : palette.secondary)
                                    .fontWeight(isHighlighted ? .bold : .regular)
                                    .frame(minWidth: 42, alignment: .trailing)
                                    .padding(.trailing, 8)
                                    .accessibilityHidden(true)
                                Text(attributedLine(tokenizedLines[index]))
                                    .fixedSize(horizontal: true, vertical: false)
                                    .textSelection(.enabled)
                                    .padding(.horizontal, 10)
                                Spacer(minLength: 0)
                            }
                            .padding(.vertical, 2)
                            .background(isHighlighted ? palette.need.opacity(0.18) : Color.clear)
                            .id(lineNumber)
                        }
                    }.font(.caption.monospaced()).padding(.vertical, 8)
                        .frame(minWidth: viewport.size.width, alignment: .leading)
                }
                .accessibilityIdentifier("remoteDocumentContent")
                .onAppear {
                    if let target = highlightLine, target > 0, target <= tokenizedLines.count {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                            withAnimation(.easeOut(duration: 0.2)) {
                                proxy.scrollTo(target, anchor: .center)
                            }
                        }
                    }
                }
            }
        }
        .background(palette.card, in: .rect(cornerRadius: 12))
        .clipShape(.rect(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line, lineWidth: 0.5).allowsHitTesting(false))
    }

    private func attributedLine(_ tokens: [CodeToken]) -> AttributedString {
        guard !tokens.isEmpty else { return AttributedString(" ") }
        var line = AttributedString()
        for token in tokens {
            var part = AttributedString(token.text)
            part.foregroundColor = color(for: token.kind)
            if token.kind == .keyword || token.kind == .diffHeader {
                part.font = .caption.monospaced().weight(.semibold)
            }
            line.append(part)
        }
        return line.characters.isEmpty ? AttributedString(" ") : line
    }

    private func color(for kind: CodeTokenKind) -> Color {
        switch kind {
        case .plain: palette.ink
        case .keyword: palette.dark ? Color(hex: 0xff7b72) : Color(hex: 0xcf222e)
        case .string: palette.dark ? Color(hex: 0xa5d6ff) : Color(hex: 0x0a3069)
        case .comment: palette.secondary
        case .number: palette.dark ? Color(hex: 0x79c0ff) : Color(hex: 0x0550ae)
        case .type: palette.dark ? Color(hex: 0xffa657) : Color(hex: 0x953800)
        case .function: palette.dark ? Color(hex: 0xd2a8ff) : Color(hex: 0x8250df)
        case .property: palette.dark ? Color(hex: 0x7ee787) : Color(hex: 0x116329)
        case .diffAdded: palette.ok
        case .diffRemoved: palette.bad
        case .diffHeader: palette.need
        }
    }
}

/// A single read-only preview entry point used by the browser, terminal and chat.
struct RemoteFilePreview: View {
    struct Request: Hashable, Identifiable, Sendable {
        let hostID: String
        let path: String
        var workingDirectory: String? = nil
        var highlightLine: Int? = nil
        var attachment: ParsedUserAttachment? = nil
        var id: Self { self }
    }

    let file: Request
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var document: RemoteDocument?
    @State private var image: UIImage?
    @State private var pdf: Data?
    @State private var error: String?
    @State private var retry = 0

    private var title: String { file.attachment?.fileName ?? (file.path as NSString).lastPathComponent }

    private var isImagePath: Bool {
        if file.attachment?.isImage == true { return true }
        let ext = (file.path as NSString).pathExtension.lowercased()
        return ["png", "jpg", "jpeg", "webp", "heic", "heif", "gif"].contains(ext)
    }

    var body: some View {
        NavigationStack {
            if let image {
                ZoomableImageViewer(image: image)
                    .ignoresSafeArea(edges: .bottom)
                    .accessibilityLabel(title)
                    .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItemGroup(placement: .topBarLeading) {
                            Button("复制图片", systemImage: "doc.on.doc") {
                                UIPasteboard.general.image = image
                                MoshiHaptics.play(.selection)
                            }
                            ShareLink(
                                item: Image(uiImage: image),
                                preview: SharePreview(title, image: Image(uiImage: image))
                            )
                            .accessibilityLabel("分享或保存图片")
                        }
                        ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
                    }
            } else if let pdf {
                PDFKitRepresentable(url: nil, data: pdf)
                    .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            } else if let document {
                RemoteDocumentView(document: document, hostID: file.hostID, onReload: { try await readDocument(path: document.path) })
                    .chatLinkPreviews(hostID: file.hostID, workingDirectory: (document.path as NSString).deletingLastPathComponent)
            } else {
                Group {
                    if let error {
                        ContentUnavailableView {
                            Label("无法预览文件", systemImage: "doc.text.magnifyingglass")
                        } description: {
                            Text(error)
                        } actions: {
                            Button("重试") { retry += 1 }.buttonStyle(.bordered)
                        }
                    } else {
                        ProgressView("正在读取文件…").frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
                .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
            }
        }
        .task(id: retry) { await read() }
    }

    private func read() async {
        error = nil
        do {
            let path = try await resolvedPath()
            try Task.checkCancellation()
            let isPDF = (path as NSString).pathExtension.lowercased() == "pdf"
            if isImagePath || isPDF {
                guard let client = store.client(forHostID: file.hostID) else { throw MacError.disconnected }
                let localFile = try await client.downloadFile(hostID: store.wireHostID(file.hostID), path: path)
                defer { try? FileManager.default.removeItem(at: localFile.deletingLastPathComponent()) }
                try Task.checkCancellation()
                if isPDF {
                    let data = try Data(contentsOf: localFile, options: .mappedIfSafe)
                    guard PDFDocument(data: data) != nil else {
                        throw MacError.server("无法读取这份 PDF 文件")
                    }
                    pdf = data
                    return
                }
                let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                               kCGImageSourceCreateThumbnailWithTransform: true,
                               kCGImageSourceThumbnailMaxPixelSize: 2_048] as CFDictionary
                guard let source = CGImageSourceCreateWithURL(localFile as CFURL, nil),
                      let preview = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else {
                    throw MacError.server("无法读取这张图片")
                }
                image = UIImage(cgImage: preview)
                return
            }
            document = try await readDocument(path: path)
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private func readDocument(path: String) async throws -> RemoteDocument {
        let result = try await store.command("remote-file:read", input: ["hostId": .string(file.hostID), "path": .string(path)])
        try Task.checkCancellation()
        switch result["kind"].string {
        case "binary": throw MacError.server("这是二进制文件，无法作为文本预览。")
        case "too-large", "tooLarge": throw MacError.server("文件超过文本预览大小限制，请在 Mac 上查看。")
        default: break
        }
        guard let content = result["content"].string else { throw MacError.invalidResponse }
        return RemoteDocument(title: file.attachment?.fileName ?? (path as NSString).lastPathComponent, content: content,
                              path: path, truncated: result["truncated"].bool, highlightLine: file.highlightLine,
                              sha256: result["sha256"].string)
    }

    private func resolvedPath() async throws -> String {
        // Directory listings already supply the literal path, including any colon suffix in the name.
        guard var directory = file.workingDirectory else { return file.path }
        let raw = file.path.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.hasPrefix("~/") {
            // NSString would expand ~ to the iPhone's own home directory.
            let home = try await store.remoteHomeDirectory(hostID: file.hostID)
            return TerminalFilePathDetector.resolvePath(String(raw.dropFirst(2)), workingDirectory: home)
        }
        if !raw.hasPrefix("/"), directory == "~" || directory.hasPrefix("~/") {
            let home = try await store.remoteHomeDirectory(hostID: file.hostID)
            directory = home + String(directory.dropFirst())
        }
        return TerminalFilePathDetector.resolvePath(raw, workingDirectory: directory)
    }
}

private extension WorkspaceStore {
    func remoteHomeDirectory(hostID: String) async throws -> String {
        let result = try await command("remote-directory:list", input: ["hostId": .string(hostID)])
        guard let path = result["path"].string, path.hasPrefix("/") else { throw MacError.invalidResponse }
        return path
    }
}

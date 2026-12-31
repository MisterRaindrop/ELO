import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import MoshiCore

struct TerminalAttachmentView: View {
    let sessionID: String
    var insertsPathInTerminal = false
    let scope: ConversationScope?
    let isCurrent: @MainActor (ConversationScope) -> Bool
    enum Picker { case photos, files }
    var initialPicker: Picker? = nil
    var attached: (SessionPendingAttachment) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var filePicker = false
    @State private var photo: PhotosPickerItem?
    @State private var photoPicker = false
    @State private var startedPicker = false
    @State private var transfer: Task<Void, Never>?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                Text(store.host(store.session(sessionID)?.hostID ?? "")?.name ?? "当前会话主机")
                Text(insertsPathInTerminal
                     ? "上传到此主机的 ELO 附件目录，然后把文件路径加入输入框。发送前可以继续编辑。"
                     : "上传到此主机的 ELO 附件目录，并作为附件附加到当前消息。")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section {
                Button("选择文件", systemImage: "doc") { filePicker = true }.disabled(busy)
                Button("选择照片", systemImage: "photo") { photoPicker = true }.disabled(busy)
                if busy { ProgressView("正在上传…") }
                if let error { ErrorText(text: error) }
            }
        }.navigationTitle(insertsPathInTerminal ? "终端附件" : "会话附件").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("取消") { transfer?.cancel(); dismiss() } }
            .onDisappear { transfer?.cancel() }
            .task {
                guard !startedPicker, let initialPicker else { return }
                startedPicker = true
                if initialPicker == .files { filePicker = true }
                else { photoPicker = true }
            }
            .photosPicker(isPresented: $photoPicker, selection: $photo, matching: .images)
            .onChange(of: photoPicker) { _, showing in
                if !showing, initialPicker == .photos, photo == nil, !busy { dismiss() }
            }
            .fileImporter(isPresented: $filePicker, allowedContentTypes: [.item], allowsMultipleSelection: false) { result in
                do {
                    guard let file = try result.get().first else { return }
                    let name = file.lastPathComponent
                    begin {
                        let path = try await upload(file)
                        return SessionPendingAttachment(fileName: name, quotedPath: path, isImage: SessionAttachmentParser.isImageFile(name))
                    }
                } catch { self.error = error.localizedDescription }
            } onCancellation: {
                if initialPicker == .files { dismiss() }
            }
            .onChange(of: photo) { _, item in
                guard let item else { return }
                begin {
                    guard let data = try await item.loadTransferable(type: Data.self), data.count <= 64 * 1024 * 1024 else { throw MacError.server("请选择 64 MB 以内的图片") }
                    let ext = item.supportedContentTypes.first(where: { $0.conforms(to: .image) })?.preferredFilenameExtension ?? "jpg"
                    let file = try await TerminalAttachmentIO.shared.photo(data, ext: ext)
                    defer { Task { await TerminalAttachmentIO.shared.remove(file) } }
                    let path = try await upload(file)
                    let thumb = insertsPathInTerminal ? nil : await TerminalAttachmentIO.shared.thumbnail(file, pixels: 156)
                    return SessionPendingAttachment(thumbnail: thumb, fileName: "照片.\(ext.lowercased())", quotedPath: path, isImage: true)
                }
            }
    }
    private func begin(_ work: @escaping @MainActor () async throws -> SessionPendingAttachment) {
        guard !busy, let scope, isCurrent(scope) else { return }
        busy = true; error = nil
        transfer = Task { @MainActor in
            defer { busy = false }
            do {
                let attachment = try await work()
                try Task.checkCancellation()
                guard isCurrent(scope) else { throw MacError.disconnected }
                attached(attachment)
            } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
    }
    private func upload(_ file: URL) async throws -> String {
        guard let scope else { throw MacError.disconnected }
        return try await store.uploadToSessionHost(file, scope: scope) { isCurrent(scope) }
    }
}

actor TerminalAttachmentIO {
    static let shared = TerminalAttachmentIO()

    func photo(_ data: Data, ext: String) throws -> URL {
        let file = URL.temporaryDirectory.appending(path: "moshi-photo-\(UUID()).\(ext)")
        try data.write(to: file, options: .atomic)
        return file
    }

    func thumbnail(_ file: URL, pixels: Int) -> UIImage? {
        guard let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize,
              size <= AttachmentFiles.fileLimit, let data = try? Data(contentsOf: file, options: .mappedIfSafe)
        else { return nil }
        return ChatImageDecoder.decode(data, pixels: pixels)
    }

    func remove(_ file: URL) { try? FileManager.default.removeItem(at: file) }

    func validate(_ file: URL) throws {
        let info = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
        guard info.isRegularFile == true, info.isSymbolicLink != true,
              let size = info.fileSize, size <= AttachmentFiles.fileLimit else { throw MacError.server("请选择 64 MB 以内的文件") }
    }
}

extension WorkspaceStore {
    /// Uploads into the host's Moshi attachment folder and returns the quoted
    /// remote path, ready to type into the terminal.
    func uploadToSessionHost(_ file: URL, scope: ConversationScope, isCurrent: @MainActor () -> Bool) async throws -> String {
        try await uploadAttachment(file, remoteName: "\(UUID())-\(file.lastPathComponent)", scope: scope, isCurrent: isCurrent)
    }

    func uploadQueuedFile(_ file: URL, item: QueuedAttachmentItem, scope: ConversationScope,
                          isCurrent: @MainActor () -> Bool) async throws -> String {
        guard item.scope == scope, item.sessionID == scope.sessionID, file.lastPathComponent == item.id.uuidString
        else { throw MacError.disconnected }
        return try await uploadAttachment(file, remoteName: item.remoteFileName, scope: scope, isCurrent: isCurrent)
    }

    private func uploadAttachment(_ file: URL, remoteName: String, scope: ConversationScope,
                                  isCurrent: @MainActor () -> Bool) async throws -> String {
        let sessionID = scope.sessionID
        let generation = connectionGeneration
        func validate() throws {
            try Task.checkCancellation()
            guard generation == connectionGeneration, conversationScope(sessionID) == scope.session, isCurrent()
            else { throw MacError.disconnected }
        }
        try validate()
        guard let client = client(forSessionID: sessionID), let target = session(sessionID) else { throw MacError.disconnected }
        let scoped = file.startAccessingSecurityScopedResource()
        defer { if scoped { file.stopAccessingSecurityScopedResource() } }
        try await TerminalAttachmentIO.shared.validate(file)
        try validate()
        let directory = try await command("mobile:session-upload-directory", input: ["hostId": .string(scope.hostID), "sessionId": .string(sessionID)])
        try validate()
        guard let destination = directory["path"].string else { throw MacError.invalidResponse }
        let quoted = try TerminalShortcut.quotedPath(destination + "/" + remoteName)
        try await client.uploadFile(file, hostID: wireSession(target).hostID, directory: destination, remoteName: remoteName)
        try validate()
        return quoted
    }
}

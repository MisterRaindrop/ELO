import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import MoshiCore

struct TerminalAttachmentView: View {
    let sessionID: String
    var insertsPathInTerminal = false
    var attached: (SessionPendingAttachment) -> Void
    @Environment(WorkspaceStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var filePicker = false
    @State private var photo: PhotosPickerItem?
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
                PhotosPicker(selection: $photo, matching: .images) { Label("选择照片", systemImage: "photo") }.disabled(busy)
                if busy { ProgressView("正在上传…") }
                if let error { ErrorText(text: error) }
            }
        }.navigationTitle(insertsPathInTerminal ? "终端附件" : "会话附件").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("取消") { transfer?.cancel(); dismiss() } }
            .onDisappear { transfer?.cancel() }
            .fileImporter(isPresented: $filePicker, allowedContentTypes: [.item]) { result in
                do {
                    let file = try result.get()
                    let name = file.lastPathComponent
                    begin {
                        let path = try await upload(file)
                        return SessionPendingAttachment(fileName: name, quotedPath: path, isImage: SessionAttachmentParser.isImageFile(name))
                    }
                } catch { self.error = error.localizedDescription }
            }
            .onChange(of: photo) { _, item in
                guard let item else { return }
                begin {
                    guard let data = try await item.loadTransferable(type: Data.self), data.count <= 64 * 1024 * 1024 else { throw MacError.server("请选择 64 MB 以内的图片") }
                    let ext = item.supportedContentTypes.first(where: { $0.conforms(to: .image) })?.preferredFilenameExtension ?? "jpg"
                    let file = FileManager.default.temporaryDirectory.appending(path: "moshi-photo-\(UUID().uuidString).\(ext)")
                    try data.write(to: file); defer { try? FileManager.default.removeItem(at: file) }
                    let path = try await upload(file)
                    let thumb = insertsPathInTerminal ? nil : UIImage(data: data)?.preparingThumbnail(of: CGSize(width: 156, height: 156))
                    return SessionPendingAttachment(thumbnail: thumb, fileName: "照片.\(ext.lowercased())", quotedPath: path, isImage: true)
                }
            }
    }
    private func begin(_ work: @escaping @MainActor () async throws -> SessionPendingAttachment) {
        guard !busy else { return }
        busy = true; error = nil
        transfer = Task { @MainActor in
            defer { busy = false }
            do {
                let attachment = try await work()
                try Task.checkCancellation()
                attached(attachment)
            } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
    }
    private func upload(_ file: URL) async throws -> String { try await store.uploadToSessionHost(file, sessionID: sessionID) }
}

extension WorkspaceStore {
    /// Uploads into the host's Moshi attachment folder and returns the quoted
    /// remote path, ready to type into the terminal.
    func uploadToSessionHost(_ file: URL, sessionID: String) async throws -> String {
        guard let session = session(sessionID), let client = macClient else { throw MacError.disconnected }
        let scoped = file.startAccessingSecurityScopedResource()
        defer { if scoped { file.stopAccessingSecurityScopedResource() } }
        let attributes = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard attributes.isRegularFile == true, let size = attributes.fileSize, size <= 64 * 1024 * 1024 else { throw MacError.server("请选择 64 MB 以内的文件") }
        let directory = try await command("mobile:session-upload-directory", input: ["hostId": .string(session.hostID), "sessionId": .string(sessionID)])
        guard let destination = directory["path"].string else { throw MacError.invalidResponse }
        let temporary = FileManager.default.temporaryDirectory.appending(path: "attachment-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: temporary) }
        let copy = temporary.appending(path: "\(UUID().uuidString)-\(file.lastPathComponent)")
        try FileManager.default.copyItem(at: file, to: copy)
        let quoted = try TerminalShortcut.quotedPath(destination + "/" + copy.lastPathComponent)
        try await client.uploadFile(copy, hostID: session.hostID, directory: destination)
        try Task.checkCancellation()
        return quoted
    }
}
